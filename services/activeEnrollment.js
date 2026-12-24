import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Student from "../models/Student.js";
import getRedis from "../db/redis.js";

// The student is the counting unit. A second academic or course slot
// can never create a second person. Incomplete academic rows still qualify.
export function enrollmentStages(yearId, includeCourses = false) {
  const projection = includeCourses
    ? { _id: 0, courses: ["$courseId1", "$courseId2", "$courseId3", "$courseId4", "$courseId5"] }
    : { _id: 1 };
  return [
    { $match: { active: "Active" } },
    { $lookup: {
      from: "academics", localField: "_id", foreignField: "studentId",
      pipeline: [{ $match: { acYear: yearId } }, { $project: projection },
        ...(includeCourses ? [] : [{ $limit: 1 }])],
      as: "enrollment",
    } },
    { $match: { "enrollment.0": { $exists: true } } },
  ];
}

export async function optionalRedis(fn) {
  let timer;
  try {
    return await Promise.race([
      getRedis().then(client => client.isReady === false ? null : fn(client)),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 400); }),
    ]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

// Persist the generation in Mongo, including while Redis is down.
// A slow reader can only populate its original generation for 60 seconds.
const revisions = () => mongoose.connection.db.collection("unis_enrollment_state");
export async function invalidateStrength(session = null) {
  await revisions().updateOne({ _id: "strength" }, { $inc: { version: 1 } }, { upsert: true, session });
}

export async function countEnrolled(year, ids, scope) {
  if (!ids.length) return 0;
  const db = mongoose.connection.name;
  const version = (await revisions().findOne({ _id: "strength" }))?.version || 0;
  const key = "enrollment:v1:" + createHash("sha256").update(JSON.stringify([
    db, year._id, version, scope, ids.map(String).sort(),
  ])).digest("hex");
  const cached = await optionalRedis(r => r.get(key));
  if (typeof cached === "string" && /^\d+$/.test(cached)) return Number(cached);
  const [row] = await Student.aggregate([
    { $match: { schoolId: { $in: ids } } },
    ...enrollmentStages(year._id), { $count: "count" },
  ]);
  const count = row?.count ?? 0;
  await optionalRedis(r => r.set(key, String(count), { EX: 60 }));
  return count;
}

export const schoolEnrollmentStages = (year) => [
    {
      $lookup: {
        from: "students",
        localField: "_id", foreignField: "schoolId",
        pipeline: [
          ...enrollmentStages(year._id, true),
          { $project: { courseIds: { $reduce: {
            input: "$enrollment", initialValue: [],
            in: { $setUnion: ["$$value", "$$this.courses"] },
          } } } },
          { $facet: {
            people: [{ $count: "value" }],
            courses: [
              { $unwind: "$courseIds" },
              { $match: { courseIds: { $ne: null } } },
              { $group: { _id: "$courseIds", count: { $sum: 1 } } },
              { $lookup: { from: "courses", localField: "_id", foreignField: "_id", as: "course" } },
              { $project: { _id: 0, courseId: "$_id", count: 1,
                courseName: { $first: "$course.name" } } },
              { $sort: { courseName: 1 } },
            ],
          } },
          { $project: { people: { $first: "$people.value" }, courses: 1 } },
        ],
        as: "activeStudentsTmp",
      },
    },
    { $set: {
      studentCount: { $ifNull: [{ $first: "$activeStudentsTmp.people" }, 0] },
      studentCountsByCourse: { $ifNull: [{ $first: "$activeStudentsTmp.courses" }, []] },
      ...(year.acYear ? { studentAcademicYear: { $literal: year.acYear } } : {}),
    } },
    { $set: { studentCourseCount: { $sum: "$studentCountsByCourse.count" } } },
    { $unset: "activeStudentsTmp" },
];
