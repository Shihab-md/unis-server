import { optionalRedis, schoolEnrollmentStages } from "../services/activeEnrollment.js";
import multer from "multer";
import { put } from "@vercel/blob";
import { getBlobReadWriteToken } from "../utils/runtimeEnvironment.js";
import Supervisor from "../models/Supervisor.js";
import User from "../models/User.js";
import School from "../models/School.js";
import { ORGANIZATION_TYPES, getNiswanSchoolFilter } from "../config/organizationPolicy.js";
import bcrypt from "bcrypt";
import getRedis from "../db/redis.js"
import { normalizePersonalName, normalizeProfileText, toCamelCase } from "./commonController.js";
import mongoose from "mongoose";
import { getActiveAcademicYearIdFromCache } from "./academicYearController.js";
import { validateActualDate, validateActualDateOrder } from "../utils/dateRules.js";

const upload = multer({ storage: multer.memoryStorage() });

const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s])\S{8,64}$/;

const addSupervisor = async (req, res) => {

  let savedUser;
  let savedSupervisor;
  try {
    const {
      name: rawName,
      email,
      supervisorId,
      address,
      contactNumber,
      routeName,
      qualification,
      fatherGuardianName,
      dob,
      gender,
      maritalStatus,
      doj,
      salary,

      otherDesignation,
      activitiesCarriedOut,
      bankAccountDetails,
      password,
      jobType,
      remarks
    } = req.body;
    const name = normalizePersonalName(rawName);
    if (!name) return res.status(400).json({ success: false, error: "Name is required." });

    const dobValidation = validateActualDate(dob, "Date of Birth");
    if (!dobValidation.ok) {
      return res.status(400).json({ success: false, error: dobValidation.error });
    }
    const dojValidation = validateActualDate(doj, "Date of Joining");
    if (!dojValidation.ok) {
      return res.status(400).json({ success: false, error: dojValidation.error });
    }
    const dateOrderValidation = validateActualDateOrder({
      earlierValue: dob,
      earlierLabel: "Date of Birth",
      laterValue: doj,
      laterLabel: "Date of Joining",
    });
    if (!dateOrderValidation.ok) {
      return res.status(400).json({ success: false, error: dateOrderValidation.error });
    }


    console.log("user started");


    if (!PASSWORD_REGEX.test(String(password || ""))) {
      return res.status(400).json({ success: false, error: "Password must be 8–64 characters with uppercase, lowercase, number and special character, with no spaces." });
    }

    const user = await User.findOne({ email: email });
    if (user) {
      return res
        .status(400)
        .json({ success: false, error: "User already registered." });
    }

    const duplicateSupervisorId = await Supervisor.findOne({ supervisorId: String(supervisorId || "").trim() }).select("_id").lean();
    if (duplicateSupervisorId?._id) {
      return res.status(400).json({ success: false, error: "Muavin ID already exists." });
    }

    const hashPassword = await bcrypt.hash(password, 10);

    const newUser = new User({
      name,
      email,
      password: hashPassword,
      role: "supervisor",
      profileImage: "-",
      //profileImage: req.file ? req.file.buffer.toString('base64') : "",
    });
    savedUser = await newUser.save();

    const newSupervisor = new Supervisor({
      userId: savedUser._id,
      supervisorId,
      address: toCamelCase(address),
      contactNumber,
      routeName: toCamelCase(routeName),
      qualification: normalizeProfileText(qualification),
      fatherGuardianName: fatherGuardianName ? normalizePersonalName(fatherGuardianName) : "",
      dob,
      gender,
      maritalStatus,
      doj,
      salary,
      
      otherDesignation: String(otherDesignation || "").trim(),
      activitiesCarriedOut: String(activitiesCarriedOut || "").trim(),
      bankAccountDetails: String(bankAccountDetails || "").trim(),
      jobType,
      remarks
    });

    savedSupervisor = await newSupervisor.save();

    const redis = await getRedis();
    await redis.set('totalSupervisors', String(await Supervisor.countDocuments({ active: "Active" })), { EX: 60 });

    if (req.file) {
      const fileBuffer = req.file.buffer;
      const blob = await put("profiles/" + savedUser._id + ".png", fileBuffer, {
        access: 'public',
        contentType: req.file?.mimetype || 'image/png',
        token: getBlobReadWriteToken(),
        allowOverwrite: true,
      });

      await User.findByIdAndUpdate({ _id: savedUser._id }, { profileImage: blob.downloadUrl });
    }

    const totalSupervisorsList = await Supervisor.find()
      .sort({ supervisorId: 1 })
      .select("_id supervisorId userId active")
      .populate({ path: "userId", select: "name" })
      .lean();
    redis.set("supervisors", JSON.stringify(totalSupervisorsList), { EX: 60 * 30 });

    return res.status(200).json({ success: true, message: "Supervisor Created Successfully.", resourceId: savedSupervisor._id });
  } catch (error) {
    console.log(error);

    if (savedUser != null) {
      await User.findByIdAndDelete({ _id: savedUser._id });
    }
    if (savedSupervisor != null) {
      await Supervisor.findByIdAndDelete({ _id: savedSupervisor._id });
    }

    return res
      .status(500)
      .json({ success: false, error: "Server error in adding supervisor" });
  }
};

// const getSupervisorSchoolCountMap = async (schoolMatch) => {
//   const schoolCounts = await School.aggregate([
//     { $match: schoolMatch },
//     { $group: { _id: "$supervisorId", count: { $sum: 1 } } },
//   ]);

//   return new Map(schoolCounts.map((c) => [String(c._id), c.count]));
// };
const getSupervisorSchoolCountMap = async (schoolMatch) => {
  const schoolCounts = await School.aggregate([
    { $match: schoolMatch },

    {
      $group: {
        _id: "$supervisorId",

        schoolActiveCount: {
          $sum: {
            $cond: [{ $eq: ["$active", "Active"] }, 1, 0],
          },
        },

        schoolInactiveCount: {
          $sum: {
            $cond: [{ $eq: ["$active", "In-Active"] }, 1, 0],
          },
        },

        schoolCount: { $sum: 1 },
      },
    },
  ]);

  return new Map(schoolCounts.map((c) => [String(c._id), c]));
};

const getSupervisorEmployeeCountMap = async (schoolMatch) => {
  const employeeCounts = await School.aggregate([
    { $match: schoolMatch },

    {
      $lookup: {
        from: "employees",
        let: { schId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$schoolId", "$$schId"] },
              organizationType: ORGANIZATION_TYPES.NISWAN,
              active: "Active",
            },
          },
          {
            $lookup: {
              from: "users",
              localField: "userId",
              foreignField: "_id",
              as: "user",
            },
          },
          { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              role: "$user.role",
            },
          },
        ],
        as: "employeesTmp",
      },
    },

    { $unwind: { path: "$employeesTmp", preserveNullAndEmptyArrays: false } },

    {
      $group: {
        _id: {
          supervisorId: "$supervisorId",
          role: "$employeesTmp.role",
        },
        count: { $sum: 1 },
      },
    },

    {
      $group: {
        _id: "$_id.supervisorId",
        employeeCountsByRole: {
          $push: {
            role: "$_id.role",
            count: "$count",
          },
        },
        employeeCount: { $sum: "$count" },
      },
    },

    {
      $addFields: {
        employeeCountsByRole: {
          $sortArray: {
            input: "$employeeCountsByRole",
            sortBy: { role: 1 },
          },
        },
      },
    },
  ]);

  return new Map(
    employeeCounts.map((x) => [
      String(x._id),
      {
        ...x,
        employeeCountsByRole: Array.isArray(x.employeeCountsByRole)
          ? x.employeeCountsByRole.map((item) => ({
            ...item,
            role: item?.role ? toCamelCase(item.role) : "",
          }))
          : [],
      },
    ])
  );
};

const getActiveAcYearObjectIdForPipeline = async () => {
  const activeAcYearId = await getActiveAcademicYearIdFromCache();

  if (!activeAcYearId) return null;

  return typeof activeAcYearId === "string" &&
    mongoose.Types.ObjectId.isValid(activeAcYearId)
    ? new mongoose.Types.ObjectId(activeAcYearId)
    : activeAcYearId;
};

// const getSupervisorStudentCountMap = async (schoolMatch) => {
//   const studentCounts = await School.aggregate([
//     { $match: schoolMatch },

//     {
//       $lookup: {
//         from: "students",
//         let: { schId: "$_id" },
//         pipeline: [
//           {
//             $match: {
//               $expr: { $eq: ["$schoolId", "$$schId"] },
//               active: "Active",
//             },
//           },
//           { $addFields: { courseId: { $arrayElemAt: ["$courses", 0] } } },
//           { $match: { courseId: { $ne: null } } },
//           { $project: { courseId: 1 } },
//         ],
//         as: "studentsTmp",
//       },
//     },

//     { $unwind: { path: "$studentsTmp", preserveNullAndEmptyArrays: false } },

//     {
//       $group: {
//         _id: {
//           supervisorId: "$supervisorId",
//           courseId: "$studentsTmp.courseId",
//         },
//         count: { $sum: 1 },
//       },
//     },

//     {
//       $lookup: {
//         from: "courses",
//         localField: "_id.courseId",
//         foreignField: "_id",
//         as: "course",
//       },
//     },
//     { $unwind: { path: "$course", preserveNullAndEmptyArrays: true } },

//     {
//       $group: {
//         _id: "$_id.supervisorId",
//         studentCountsByCourse: {
//           $push: {
//             courseId: "$_id.courseId",
//             courseName: "$course.name",
//             count: "$count",
//           },
//         },
//         studentCount: { $sum: "$count" },
//       },
//     },

//     {
//       $addFields: {
//         studentCountsByCourse: {
//           $sortArray: {
//             input: "$studentCountsByCourse",
//             sortBy: { courseName: 1 },
//           },
//         },
//       },
//     },
//   ]);

//   return new Map(studentCounts.map((x) => [String(x._id), x]));
// };
const getSupervisorStudentCountMap = async (match, owners) => {
  const year = { _id: await getActiveAcYearObjectIdForPipeline() };
  const schools = await School.aggregate([
    { $match: match },
    ...schoolEnrollmentStages(year),
    { $project: { supervisorId: 1, studentCount: 1, studentCountsByCourse: 1, studentCourseCount: 1 } },
  ]);
  const totals = new Map();
  for (const school of schools) {
    const key = owners.get(String(school.supervisorId));
    if (!key) continue;
    if (!totals.has(key)) totals.set(key, { studentCount: 0, studentCourseCount: 0, studentCountsByCourse: [] });
    const group = totals.get(key);
    group.studentCount += school.studentCount;
    group.studentCourseCount += school.studentCourseCount;
    for (const entry of school.studentCountsByCourse) {
      const course = group.studentCountsByCourse.find(item => String(item.courseId) === String(entry.courseId));
      if (course) course.count += entry.count;
      else group.studentCountsByCourse.push(entry);
    }
  }
  for (const group of totals.values()) {
    group.studentCountsByCourse.sort((a, b) => String(a.courseName || "").localeCompare(b.courseName || ""));
  }
  return totals;
};

const getSupervisorStatsMaps = async (supervisors) => {
  const supervisorIds = supervisors.map(row => row._id);
  const schoolMatch = { supervisorId: { $in: supervisorIds }, ...getNiswanSchoolFilter() };
  // Legacy school records use a user id instead of a supervisor record id.
  const owners = new Map();
  const refs = [];
  for (const supervisor of supervisors) {
    for (const ref of [supervisor._id, supervisor.userId?._id].filter(Boolean)) {
      owners.set(String(ref), String(supervisor._id));
      refs.push(ref);
    }
  }
  const [schoolCountMap, employeeCountMap, studentCountMap] = await Promise.all([
    getSupervisorSchoolCountMap(schoolMatch),
    getSupervisorEmployeeCountMap(schoolMatch),
    getSupervisorStudentCountMap({ ...schoolMatch, supervisorId: { $in: refs } }, owners),
  ]);
  return { schoolCountMap, employeeCountMap, studentCountMap };
};

// const attachSupervisorStats = (
//   supervisors,
//   schoolCountMap,
//   employeeCountMap,
//   studentCountMap
// ) => {
//   return supervisors.map((s) => {
//     const sid = String(s._id);
//     const st = studentCountMap.get(sid);
//     const emp = employeeCountMap.get(sid);

//     return {
//       ...s,
//       _schoolsCount: schoolCountMap.get(sid) || 0,

//       employeeCount: emp?.employeeCount || 0,
//       employeeCountsByRole: emp?.employeeCountsByRole || [],

//       studentCount: st?.studentCount || 0,
//       studentCountsByCourse: st?.studentCountsByCourse || [],
//     };
//   });
// };
// const attachSupervisorStats = (
//   supervisors,
//   schoolCountMap,
//   employeeCountMap,
//   studentCountMap
// ) => {
//   return supervisors.map((s) => {
//     const sid = String(s._id);
//     const sch = schoolCountMap.get(sid);
//     const st = studentCountMap.get(sid);
//     const emp = employeeCountMap.get(sid);

//     return {
//       ...s,

//       _schoolsCount: sch?.schoolCount || 0,
//       schoolCount: sch?.schoolCount || 0,
//       schoolActiveCount: sch?.schoolActiveCount || 0,
//       schoolInactiveCount: sch?.schoolInactiveCount || 0,

//       employeeCount: emp?.employeeCount || 0,
//       employeeCountsByRole: emp?.employeeCountsByRole || [],

//       studentCount: st?.studentCount || 0,
//       studentCountsByCourse: st?.studentCountsByCourse || [],
//     };
//   });
// };
const attachSupervisorStats = (
  supervisors,
  schoolCountMap,
  employeeCountMap,
  studentCountMap
) => {
  return supervisors.map((s) => {
    const sid = String(s._id);
    const sch = schoolCountMap.get(sid);
    const st = studentCountMap.get(sid);
    const emp = employeeCountMap.get(sid);

    return {
      ...s,

      _schoolsCount: sch?.schoolCount || 0,
      schoolCount: sch?.schoolCount || 0,
      schoolActiveCount: sch?.schoolActiveCount || 0,
      schoolInactiveCount: sch?.schoolInactiveCount || 0,

      employeeCount: emp?.employeeCount || 0,
      employeeCountsByRole: emp?.employeeCountsByRole || [],

      // ✅ unique active students
      studentCount: st?.studentCount || 0,

      // ✅ all course enrollments
      studentCourseCount: st?.studentCourseCount || 0,

      // ✅ active academic-year all course-wise count
      studentCountsByCourse: st?.studentCountsByCourse || [],
    };
  });
};

const getSupervisors = async (req, res) => {
  try {
    // 1) Fetch supervisors
    const supervisors = await Supervisor.find({ active: "Active" })
      .sort({ supervisorId: 1 })
      .select("supervisorId contactNumber active userId routeName jobType remarks dob doj")
      .populate({ path: "userId", select: "name email role" })
      .lean();

    const { schoolCountMap, employeeCountMap, studentCountMap } =
      await getSupervisorStatsMaps(supervisors);

    const result = attachSupervisorStats(
      supervisors,
      schoolCountMap,
      employeeCountMap,
      studentCountMap
    );

    return res.status(200).json({ success: true, supervisors: result });
  } catch (error) {
    console.log(error);
    return res.status(500).json({ success: false, error: "get supervisors server error" });
  }
};

const getBySupFilter = async (req, res) => {
  const { supSchoolId, supStatus, supType } = req.params;

  const isValidParam = (v) =>
    v !== undefined &&
    v !== null &&
    v !== "" &&
    v !== "null" &&
    v !== "undefined";

  try {
    const query = {};

    // If school is selected, resolve its supervisorId
    if (isValidParam(supSchoolId)) {
      const school = await School.findOne({ _id: supSchoolId, ...getNiswanSchoolFilter() })
        .select("supervisorId")
        .lean();

      // No school or no supervisor mapped -> return empty
      if (!school?.supervisorId) {
        return res.status(200).json({ success: true, supervisors: [] });
      }

      query.$or = [{ _id: school.supervisorId }, { userId: school.supervisorId }];
    }

    if (isValidParam(supStatus)) {
      query.active = supStatus;
    }

    if (isValidParam(supType)) {
      query.jobType = supType;
    }

    const finalQuery = { ...(query || {}) };

    // 1) Fetch supervisors
    const supervisors = await Supervisor.find(finalQuery)
      .sort({ supervisorId: 1 })
      .select("supervisorId contactNumber active jobType userId routeName remarks dob doj")
      .populate({ path: "userId", select: "name email role" })
      .lean();

    if (supervisors.length === 0) {
      return res.status(200).json({ success: true, supervisors: [] });
    }



    const { schoolCountMap, employeeCountMap, studentCountMap } =
      await getSupervisorStatsMaps(supervisors);

    const result = attachSupervisorStats(
      supervisors,
      schoolCountMap,
      employeeCountMap,
      studentCountMap
    );

    return res.status(200).json({ success: true, supervisors: result });
  } catch (error) {
    console.log(error);
    return res
      .status(500)
      .json({ success: false, error: "get Supervisors by FILTER server error" });
  }
};

const getSupervisorsFromCache = async (req, res) => {
  try {
    // The lookup expires independently of the dashboard counts. Use the same
    // limited fields as loadCache, including inactive supervisors for filtering.
    let supervisors = await optionalRedis(async redis => JSON.parse(await redis.get("supervisors")));
    if (!Array.isArray(supervisors) || !supervisors.length ||
        supervisors.some(row => !row?._id || !row.supervisorId || (row.userId && !row.userId._id))) {
      supervisors = await Supervisor.find()
        .sort({ supervisorId: 1 })
        .select("_id supervisorId userId active")
        .populate({ path: "userId", select: "name" })
        .lean();
      await optionalRedis(redis => redis.set("supervisors", JSON.stringify(supervisors), { EX: 60 * 30 }));
    }
    return res.status(200).json({ success: true, supervisors });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get supervisors server error" });
  }
};

const getSupervisor = async (req, res) => {
  const { id } = req.params;
  try {
    let supervisor;
    supervisor = await Supervisor.findById({ _id: id })
      .populate("userId", { password: 0, });

    if (!supervisor) {
      return res
        .status(400)
        .json({ success: false, error: "Supervisor data not found." });
    }

    return res.status(200).json({ success: true, supervisor });

  } catch (error) {
    console.log(error);
    return res
      .status(500)
      .json({ success: false, error: "get supervisor server error" });
  }
};

const updateSupervisor = async (req, res) => {
  try {
    const { id } = req.params;
    const { name: rawName, email, supervisorId, contactNumber, address, routeName, gender,
      qualification, fatherGuardianName, dob, maritalStatus, doj, jobType, salary,
      otherDesignation, activitiesCarriedOut, bankAccountDetails,
      remarks, active } = req.body;
    const name = normalizePersonalName(rawName);
    if (!name) return res.status(400).json({ success: false, error: "Name is required." });

    const dobValidation = validateActualDate(dob, "Date of Birth");
    if (!dobValidation.ok) {
      return res.status(400).json({ success: false, error: dobValidation.error });
    }
    const dojValidation = validateActualDate(doj, "Date of Joining");
    if (!dojValidation.ok) {
      return res.status(400).json({ success: false, error: dojValidation.error });
    }
    const dateOrderValidation = validateActualDateOrder({
      earlierValue: dob,
      earlierLabel: "Date of Birth",
      laterValue: doj,
      laterLabel: "Date of Joining",
    });
    if (!dateOrderValidation.ok) {
      return res.status(400).json({ success: false, error: dateOrderValidation.error });
    }


    const supervisor = await Supervisor.findById({ _id: id });
    if (!supervisor) {
      return res
        .status(404)
        .json({ success: false, error: "Supervisor not found." });
    }
    const user = await User.findById({ _id: supervisor.userId })

    if (!user) {
      return res
        .status(404)
        .json({ success: false, error: "User not found." });
    }


    const normalizedSupervisorId = String(supervisorId || "").trim();
    const duplicateSupervisorId = await Supervisor.findOne({ supervisorId: normalizedSupervisorId, _id: { $ne: supervisor._id } }).select("_id").lean();
    if (duplicateSupervisorId?._id) {
      return res.status(400).json({ success: false, error: "Muavin ID already exists." });
    }
    if (email && String(email).trim().toLowerCase() !== String(user.email || "").trim().toLowerCase()) {
      const duplicateEmail = await User.findOne({ email: String(email).trim(), _id: { $ne: user._id } }).select("_id").lean();
      if (duplicateEmail?._id) {
        return res.status(400).json({ success: false, error: "Email is already registered to another UNIS user." });
      }
    }

    let updateUser;
    if (req.file) {
      const fileBuffer = req.file.buffer;
      const blob = await put("profiles/" + user._id + ".png", fileBuffer, {
        access: 'public',
        contentType: req.file?.mimetype || 'image/png',
        token: getBlobReadWriteToken(),
        allowOverwrite: true,
      });

      updateUser = await User.findByIdAndUpdate({ _id: supervisor.userId }, {
        name,
        ...(email ? { email: String(email).trim() } : {}),
        profileImage: blob.downloadUrl,
      })
    } else {
      updateUser = await User.findByIdAndUpdate({ _id: supervisor.userId }, {
        name,
        ...(email ? { email: String(email).trim() } : {}),
      })
    }

    const updateSupervisor = await Supervisor.findByIdAndUpdate({ _id: id }, {
      supervisorId, contactNumber,
      address: toCamelCase(address),
      routeName: toCamelCase(routeName),
      gender,
      qualification: normalizeProfileText(qualification),
      fatherGuardianName: fatherGuardianName ? normalizePersonalName(fatherGuardianName) : "",
      dob, maritalStatus, jobType,
      doj, salary, 
      otherDesignation: String(otherDesignation || "").trim(),
      activitiesCarriedOut: String(activitiesCarriedOut || "").trim(),
      bankAccountDetails: String(bankAccountDetails || "").trim(),
      remarks, active
    })

    if (!updateSupervisor || !updateUser) {
      return res
        .status(400)
        .json({ success: false, error: "Update Failed..." });
    }

    try {
      const redis = await getRedis();
      const totalSupervisorsList = await Supervisor.find()
        .sort({ supervisorId: 1 })
        .select("_id supervisorId userId active")
        .populate({ path: "userId", select: "name" })
        .lean();
      await redis.set("supervisors", JSON.stringify(totalSupervisorsList), { EX: 60 * 30 });
    } catch (cacheError) {
      console.log("[updateSupervisor] cache refresh skipped:", cacheError?.message || cacheError);
    }

    return res.status(200).json({ success: true, message: "Supervisor details updated Successfully.", resourceId: id })

  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "update supervisors server error" });
  }
};

const deleteSupervisor = async (req, res) => {
  try {
    const { id } = req.params;
    //const deleteSupervisor = await Supervisor.findById({ _id: id })
    //await User.findByIdAndDelete({ _id: deleteSupervisor.userId._id })
    //await deleteSupervisor.deleteOne()

    const updateSupervisor = await Supervisor.findByIdAndUpdate({ _id: id }, {
      active: "In-Active",
      remarks: "Deleted",
    })

    const redis = await getRedis();
    await redis.set('totalSupervisors', String(await Supervisor.countDocuments({ active: "Active" })), { EX: 60 });

    return res.status(200).json({ success: true, updateSupervisor })
  } catch (error) {
    return res.status(500).json({ success: false, error: "delete Supervisor server error" })
  }
}

export { addSupervisor, upload, getSupervisors, getSupervisor, updateSupervisor, deleteSupervisor, getSupervisorsFromCache, getBySupFilter };
