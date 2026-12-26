import { countEnrolled, optionalRedis } from "../services/activeEnrollment.js";
import { resolveAcademicYearSelection } from "../utils/academicYearSelection.js";
import Employee from "../models/Employee.js";
import School from "../models/School.js";
import Supervisor from "../models/Supervisor.js";
import Certificate from "../models/Certificate.js";
import Institute from "../models/Institute.js";
import Course from "../models/Course.js";
import AcademicYear from "../models/AcademicYear.js";
import Template from "../models/Template.js";
import DistrictState from "../models/DistrictState.js";
import Grade from "../models/Grade.js";
import { getRolePermissions } from "../services/permissionService.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";
import { getAccessContext } from "../middleware/authorizationMiddleware.js";
import { ORGANIZATION_TYPES, getNiswanSchoolFilter } from "../config/organizationPolicy.js";

const SCHOOL_LINKED_ROLES = new Set([
  "admin",
  "employee",
  "teacher",
  "usthadh",
  "warden",
  "staff",
]);

const toCountString = (value) => String(Number(value || 0));

const buildEmptySummary = () => ({
  totalEmployees: "0",
  totalSupervisors: "0",
  totalSchools: "0",
  totalStudents: "0",
  totalCertificates: "0",
});

const readCards = async (queries) => {
  const keys = Object.keys(queries);
  const cached = await optionalRedis(r => r.mGet(keys));
  const values = await Promise.all(keys.map(async (key, i) => {
    if (cached?.[i] != null) return cached[i];
    const value = String(await queries[key]());
    await optionalRedis(r => r.set(key, value, { EX: 60 }));
    return value;
  }));
  return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
};

const getGlobalSummary = async (year) => {
  const cards = await readCards({
    totalEmployees: () => Employee.countDocuments({ active: "Active" }),
    totalSupervisors: () => Supervisor.countDocuments({ active: "Active" }),
    totalSchools: () => School.countDocuments(getNiswanSchoolFilter()),
    totalCertificates: () => Certificate.countDocuments(),
  });
  const ids = year ? await School.distinct("_id", getNiswanSchoolFilter()) : [];
  return { ...cards, totalStudents: year ? String(await countEnrolled(year, ids, "hq")) : "0" };
};

const getSupervisorSummary = async (userId, year) => {
  const supervisor = await Supervisor.findOne({
    userId,
    active: "Active",
  })
    .select("_id")
    .lean();

  if (!supervisor?._id) {
    return buildEmptySummary();
  }

  const schools = await School.find({
    // Keep Dashboard and Employee List on the same assigned-Niswan compatibility scope.
    supervisorId: { $in: [supervisor._id, userId] },
    ...getNiswanSchoolFilter(),
  })
    .select("_id")
    .lean();

  const schoolIds = schools.map((school) => school._id);

  if (schoolIds.length === 0) {
    return {
      ...buildEmptySummary(),
      totalSupervisors: "1",
    };
  }

  const [totalEmployees, totalStudents] = await Promise.all([
    Employee.countDocuments({
      organizationType: ORGANIZATION_TYPES.NISWAN,
      schoolId: { $in: schoolIds },
      active: "Active",
    }),

    year ? countEnrolled(year, schoolIds, "supervisor:" + userId) : 0,
  ]);

  return {
    totalEmployees: toCountString(totalEmployees),
    totalSupervisors: "1",
    totalSchools: toCountString(schoolIds.length),
    totalStudents: toCountString(totalStudents),
    totalCertificates: "0",
  };
};

const getSchoolLinkedRoleSummary = async (userId, year) => {
  const employee = await Employee.findOne({
    userId,
    active: "Active",
  })
    .select("organizationType schoolId")
    .lean();

  if (employee?.organizationType !== ORGANIZATION_TYPES.NISWAN || !employee?.schoolId) {
    return buildEmptySummary();
  }

  const [totalEmployees, totalStudents] = await Promise.all([
    Employee.countDocuments({
      organizationType: ORGANIZATION_TYPES.NISWAN,
      schoolId: employee.schoolId,
      active: "Active",
    }),

    year && await School.exists({ _id: employee.schoolId, ...getNiswanSchoolFilter() })
      ? countEnrolled(year, [employee.schoolId], "niswan") : 0,
  ]);

  return {
    totalEmployees: toCountString(totalEmployees),
    totalSupervisors: "0",
    totalSchools: "1",
    totalStudents: toCountString(totalStudents),
    totalCertificates: "0",
  };
};

const getSummary = async (req, res) => {
  try {
    const role = String(req.user?.role || "").toLowerCase();
    const userId = req.user?._id;

    const permissionSet = new Set(await getRolePermissions(role));
    let year = null;
    let studentCountError = null;
    if (role !== "guest" && permissionSet.has(PERMISSIONS.STUDENT_VIEW)) {
      try { year = (await resolveAcademicYearSelection()).active; }
      catch (error) {
        if (error.status !== 409) throw error;
        studentCountError = error.code;
      }
    }
    res.setHeader("Cache-Control", "private, no-store");
    let summary;

    if (["superadmin", "hqadmin", "accountant", "hquser"].includes(role)) {
      if (role === "superadmin") {
        summary = await getGlobalSummary(year);
      } else {
        const access = await getAccessContext(req.user);
        summary = access?.isHQ && access?.isActive ? await getGlobalSummary(year) : buildEmptySummary();
      }
    } else if (role === "supervisor") {
      summary = await getSupervisorSummary(userId, year);
    } else if (SCHOOL_LINKED_ROLES.has(role)) {
      summary = await getSchoolLinkedRoleSummary(userId, year);
    } else {
      summary = buildEmptySummary();
    }

    // Phase 2.1: keep the dashboard endpoint shared by all authenticated roles,
    // but do not return core-module counts after that module's view permission
    // has been removed. Scope is still calculated exactly as before above.

    const visibleSummary = { ...summary };

    if (!permissionSet.has(PERMISSIONS.EMPLOYEE_VIEW)) visibleSummary.totalEmployees = "0";
    if (!permissionSet.has(PERMISSIONS.SUPERVISOR_LIST)) visibleSummary.totalSupervisors = "0";
    if (!permissionSet.has(PERMISSIONS.NISWAN_VIEW)) visibleSummary.totalSchools = "0";
    if (!permissionSet.has(PERMISSIONS.STUDENT_VIEW)) visibleSummary.totalStudents = "0";
    if (!permissionSet.has(PERMISSIONS.CERTIFICATE_VIEW)) visibleSummary.totalCertificates = "0";

    return res.status(200).json({
      success: true,
      ...visibleSummary,
      ...(studentCountError ? { totalStudents: null, studentCountError } : {}),
      ...(year ? { studentAcademicYear: { _id: String(year._id), label: year.acYear } } : {}),
    });
  } catch (e) {
    console.log("[getSummary] error:", e?.message || e);
    return res.status(500).json({
      success: false,
      error: "Dashboard summary error",
    });
  }
};

const getMasterSummary = async (req, res) => {
  try {
    const { totalInstitutes, totalCourses, totalTemplates, totalDistrictStates, totalGrades } = await readCards({
      totalInstitutes: () => Institute.countDocuments(),
      totalCourses: () => Course.countDocuments(),
      totalTemplates: () => Template.countDocuments(),
      totalDistrictStates: () => DistrictState.countDocuments(),
      totalGrades: () => Grade.countDocuments(),
    });
    const totalAcademicYears = String(await AcademicYear.countDocuments());

    const permissions = await getRolePermissions(req.user?.role);
    const visible = (permission, value) => permissions.includes(permission) ? value : "0";

    return res.status(200).json({
      success: true,
      totalInstitutes: visible(PERMISSIONS.MASTER_INSTITUTE_VIEW, totalInstitutes),
      totalCourses: visible(PERMISSIONS.MASTER_COURSE_VIEW, totalCourses),
      totalAcademicYears: visible(PERMISSIONS.MASTER_ACADEMIC_YEAR_VIEW, totalAcademicYears),
      totalTemplates: visible(PERMISSIONS.MASTER_TEMPLATE_VIEW, totalTemplates),
      totalDistrictStates: visible(PERMISSIONS.MASTER_DISTRICT_STATE_VIEW, totalDistrictStates),
      totalGrades: visible(PERMISSIONS.MASTER_GRADE_VIEW, totalGrades),
    });
  } catch (error) {
    console.log(error.message);
    return res.status(500).json({
      success: false,
      error: "MASTER summary error",
    });
  }
};

export { getSummary, getMasterSummary };