import { resolveAcademicYearSelection, assertAcademicYearSelectionUnchanged } from "../utils/academicYearSelection.js";
import { confirmedLaterYearAdmissions } from "./yearEndAdmissionScope.js";
import mongoose from "mongoose";
import School from "../models/School.js";
import Supervisor from "../models/Supervisor.js";
import Student from "../models/Student.js";
import Course from "../models/Course.js";
import AcademicYear from "../models/AcademicYear.js";
import Academic from "../models/Academic.js";
import FeeInvoice from "../models/FeeInvoice.js";
import { getNiswanSchoolFilter } from "../config/organizationPolicy.js";
import { buildYearEndData, filterYearEndData, textId } from "../utils/studentYearEndPolicy.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const academicFields = "studentId acYear createdAt lateralEntry progressionExit pathwayPriorStatus " + Array.from({ length: 5 }, (_, i) => `instituteId${i + 1} courseId${i + 1} year${i + 1} status${i + 1}`).join(" ");
const allowedKeys = new Set(["acYear", "schoolId", "supervisorId", "courseId", "status", "decision", "page", "limit"]);
const optionalId = (value, label) => {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !/^[a-fA-F0-9]{24}$/.test(value)) throw fail(400, "INVALID_FILTER", `Invalid ${label}`);
  return new mongoose.Types.ObjectId(value).toString();
};
export function parseYearEndFilters(query = {}) {
  for (const key of Object.keys(query)) if (!allowedKeys.has(key))
    throw fail(400, "INVALID_FILTER", "Unsupported report filter.");
  const status = query.status || "", decision = query.decision || "";
  if (typeof status !== "string" || !["", "DONE", "PENDING", "NEEDS_REVIEW", "NO_STUDENTS"].includes(status)) throw fail(400, "INVALID_FILTER", "Invalid report status");
  if (typeof decision !== "string" || !["", "LATERAL_ENTRY", "PROMOTED", "NOT_PROMOTED", "COMPLETED", "PENDING", "NEEDS_REVIEW", "UNRESOLVED"].includes(decision)) throw fail(400, "INVALID_FILTER", "Invalid decision filter");
  const integer = (value, fallback, max) => {
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || Number(value) > max) throw fail(400, "INVALID_FILTER", "Invalid page or limit");
    return Number(value);
  };
  return { acYear: optionalId(query.acYear, "academic year"), schoolId: optionalId(query.schoolId, "Niswan"), supervisorId: optionalId(query.supervisorId, "Supervisor"),
    courseId: optionalId(query.courseId, "Course"), status, decision, page: integer(query.page, 1, 1000000), limit: integer(query.limit, 50, 200) };
}

export async function getStudentYearEndReport(query = {}) {
  const filters = parseYearEndFilters(query);
  const yearContext = await resolveAcademicYearSelection(filters.acYear, { pastOnly: true });
  const current = yearContext.selected;
  const targetLabel = `${yearContext.selectedStart + 1}-${yearContext.selectedStart + 2}`;
  if (yearContext.years.filter((year) => year.acYear === targetLabel).length > 1)
    throw fail(409, "ACADEMIC_YEAR_CONFIGURATION", "Academic-year configuration is ambiguous. Please review it.");
  const [target, schools, courses, sourceAcademics] = await Promise.all([
    AcademicYear.findOne({ acYear: targetLabel }).select("_id acYear active").lean(),
    School.find(getNiswanSchoolFilter()).select("code nameEnglish active supervisorId incharge1Number contactNumber")
      .populate({ path: "supervisorId", select: "supervisorId userId", populate: { path: "userId", select: "name" } }).sort({ code: 1 }).lean(),
    Course.find({}).select("name type years promotionOrder muallama").sort({ type: 1, name: 1 }).lean(),
    Academic.find({ acYear: current._id }).select(academicFields).lean(),
  ]);
  const schoolIds = schools.map((school) => school._id);
  const sourceIds = [...new Set(sourceAcademics.map((doc) => textId(doc.studentId)).filter(Boolean))];
  const [students, targetAcademics] = await Promise.all([
    Student.find({ $or: [{ _id: { $in: sourceIds } }, { schoolId: { $in: schoolIds }, active: "Active" }] })
      .select("userId schoolId rollNumber feesPaid active createdAt").populate({ path: "userId", select: "name" }).lean(),
    target ? Academic.find({ acYear: target._id }).select(academicFields).lean() : [],
  ]);
  const confirmedAdmissions = await confirmedLaterYearAdmissions({ students, schools, sourceAcademics,
    selectedStart: yearContext.selectedStart, years: yearContext.years, academicFields });
  const studentIds = students.map((student) => student._id);
  const pendingIds = studentIds.length ? await FeeInvoice.distinct("studentId", {
    studentId: { $in: studentIds }, status: { $in: ["ISSUED", "PARTIAL"] },
  }) : [];
  // An explicitly excluded HQ organization is not an unassigned Niswan student.
  const knownNiswanIds = new Set(schoolIds.map(textId));
  const outOfScopeStudentIds = new Set(students.filter((student) => !knownNiswanIds.has(textId(student.schoolId))).map((student) => textId(student._id)));
  // Distinguish deliberately excluded HQ records from broken school references.
  const excludedSchools = outOfScopeStudentIds.size ? await School.find({ recordType: "LEGACY_HQ" }).select("_id").lean() : [];
  const excludedSchoolIds = new Set(excludedSchools.map((school) => textId(school._id)));
  const excludedStudentIds = new Set(students.filter((student) => excludedSchoolIds.has(textId(student.schoolId))).map((student) => textId(student._id)));
  // Apply the duration in force in the year under review.
  for (const course of courses) if (course.muallama?.destination && yearContext.selectedStart < course.muallama.effectiveStart) {
    course.years = 3;
    delete course.muallama;
  }
  const data = buildYearEndData({ schools, courses, students,
    sourceAcademics: sourceAcademics.filter((doc) => !excludedStudentIds.has(textId(doc.studentId))), targetAcademics,
    pendingFeeStudentIds: new Set(pendingIds.map(textId)), targetYearExists: Boolean(target),
    confirmedNextYearAdmissionIds: new Set(confirmedAdmissions.map((admission) => admission.studentId)) });
  const global = filterYearEndData(data);
  const filtered = filterYearEndData(data, filters);
  await assertAcademicYearSelectionUnchanged(yearContext);
  const exclusionCounts = (entries) => ({ statusExcludedStudents: new Set(entries.map((entry) => entry.studentId)).size, statusExcludedEntries: entries.length });
  const excludedByStatus = data.excludedByStatus.filter((entry) =>
    (!filters.schoolId || entry.schoolId === filters.schoolId) && (!filters.supervisorId || entry.supervisorId === filters.supervisorId) &&
    (!filters.courseId || entry.courseId === filters.courseId));
  const globalSummary = { ...global.summary, ...exclusionCounts(data.excludedByStatus), unassignedStudentCount: data.unassignedStudentCount, nextYearAdmissionsExcluded: confirmedAdmissions.filter((row) => row.admissionAcademicYearId === textId(target?._id)).length, laterYearAdmissionsExcluded: confirmedAdmissions.length,
    ready: Boolean(target) && global.summary.totalStudents > 0 && data.unassignedStudentCount === 0 && global.summary.pendingStudents === 0 };
  const optionSchoolIds = new Set([...data.schoolRows.map((row) => row.schoolId), ...data.excludedByStatus.map((entry) => entry.schoolId), ...confirmedAdmissions.map((admission) => admission.schoolId)]);
  const optionSchools = schools.map((school) => ({ schoolId: textId(school._id), code: school.code || "", name: school.nameEnglish || "",
    supervisorId: textId(school.supervisorId), supervisorName: school.supervisorId?.userId?.name || "", supervisorCode: school.supervisorId?.supervisorId || "" }))
    .filter((school) => optionSchoolIds.has(school.schoolId));
  const supervisorOptions = [...new Map(optionSchools.filter((row) => row.supervisorId)
    .map((row) => [row.supervisorId, { _id: row.supervisorId, name: row.supervisorName, code: row.supervisorCode }])).values()];
  const excludedLaterYearAdmissions = confirmedAdmissions.filter((admission) =>
    (!filters.schoolId || admission.schoolId === filters.schoolId) && (!filters.supervisorId || admission.supervisorId === filters.supervisorId) &&
    (!filters.courseId || admission.courseIds.includes(filters.courseId)));
  const excludedNextYearAdmissions = excludedLaterYearAdmissions.filter((row) => row.admissionAcademicYearId === textId(target?._id));
  return { version: 1, generatedAt: new Date().toISOString(), academicYear: { _id: textId(current._id), label: current.acYear },
    activeAcademicYear: { _id: textId(yearContext.active._id), label: yearContext.active.acYear }, isHistorical: textId(current._id) !== textId(yearContext.active._id),
    nextAcademicYear: { _id: target ? textId(target._id) : "", label: targetLabel, configured: Boolean(target) },
    filters: { ...filters, acYear: textId(current._id) }, globalSummary, summary: { ...filtered.summary, ...exclusionCounts(excludedByStatus), nextYearAdmissionsExcluded: excludedNextYearAdmissions.length, laterYearAdmissionsExcluded: excludedLaterYearAdmissions.length },
    rows: filtered.rows, entries: filtered.entries, excludedNextYearAdmissions, excludedLaterYearAdmissions, excludedByStatus,
    unassignedRecords: data.unassignedRecords,
    warnings: [...(global.summary.totalStudents === 0 ? ["NO_REPORT_STUDENTS"] : []), ...(!target ? ["NEXT_YEAR_MISSING"] : []), ...(data.unassignedStudentCount ? ["UNASSIGNED_STUDENTS"] : [])],
    meta: { academicYears: yearContext.availableYears.map((year) => ({ _id: textId(year._id), label: year.acYear, isActive: textId(year._id) === textId(yearContext.active._id) })), schools: optionSchools.map((row) => ({ _id: row.schoolId, code: row.code, name: row.name })),
      supervisors: supervisorOptions, courses: courses.map((course) => ({ _id: textId(course._id), name: course.name, type: course.type })) } };
}

export function yearEndStudentDetails(report) {
  const decision = report.filters.decision;
  const entries = report.entries.filter((entry) => !decision || (decision === "UNRESOLVED"
    ? ["PENDING", "NEEDS_REVIEW"].includes(entry.decision) : entry.decision === decision));
  // Explicit ordering keeps pagination/export stable when MongoDB changes read order.
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  entries.sort((left, right) => {
    for (const field of ["schoolCode", "rollNumber", "studentName", "studentId", "courseId"]) {
      const result = collator.compare(String(left[field] || ""), String(right[field] || ""));
      if (result) return result;
    }
    return 0;
  });
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.courseId || "MISSING";
    if (!groups.has(key)) groups.set(key, { courseId: entry.courseId, courseName: entry.courseName, entries: 0,
      lateralEntry: 0, promoted: 0, notPromoted: 0, completed: 0, pending: 0, needsReview: 0 });
    const group = groups.get(key); group.entries++;
    group[{ LATERAL_ENTRY: "lateralEntry", PROMOTED: "promoted", NOT_PROMOTED: "notPromoted", COMPLETED: "completed", PENDING: "pending", NEEDS_REVIEW: "needsReview" }[entry.decision]]++;
  }
  return { entries, courses: [...groups.values()] };
}
