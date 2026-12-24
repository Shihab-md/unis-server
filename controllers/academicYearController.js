import mongoose from "mongoose";
import AcademicYear from "../models/AcademicYear.js";
import Academic from "../models/Academic.js";
import Account from "../models/Account.js";
import FeeStructure from "../models/FeeStructure.js";
import FeeInvoice from "../models/FeeInvoice.js";
import InvoicePayment from "../models/InvoicePayment.js";
import PaymentBatch from "../models/PaymentBatch.js";
import PaymentBatchItem from "../models/PaymentBatchItem.js";
import StudentAttendance from "../models/StudentAttendance.js";
import ExamQuestionPaper from "../models/ExamQuestionPaper.js";
import MarksheetExam from "../models/MarksheetExam.js";
import MarksheetStudent from "../models/MarksheetStudent.js";
import StudentCourseChange from "../models/StudentCourseChange.js";
import { toCamelCase } from "./commonController.js";
import { academicYearStart, resolveAcademicYearSelection } from "../utils/academicYearSelection.js";
import { optionalRedis, invalidateStrength } from "../services/activeEnrollment.js";
import { getStudentYearEndReport } from "../services/studentYearEndReportService.js";
import { getRolePermissions } from "../services/permissionService.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const changed = () => fail(409, "ACTIVE_YEAR_CHANGED", "Academic year changed. Refresh and review before saving.");
const list = () => AcademicYear.find().sort({ acYear: 1 }).select("_id acYear active").lean();
const handler = fn => async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    return res.json({ success: true, ...await fn(req) });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ success: false, error: "Academic year already exists. Refresh and review." });
    if (e.status && typeof e.code === "string") return res.status(e.status).json({ success: false, code: e.code, error: e.message });
    console.error("[academic-year]", e.name, e.code);
    return res.status(500).json({ success: false, error: "Academic year operation failed. Refresh before retrying." });
  }
};

const findTarget = async (id, session = null) => {
  const year = mongoose.isObjectIdOrHexString(id) && await AcademicYear.findById(id).session(session);
  if (!year) throw fail(404, "YEAR_NOT_FOUND", "Academic year not found.");
  return year;
};
const label = value => {
  const text = String(value ?? "").trim();
  if (academicYearStart(text) === null) throw fail(400, "ACADEMIC_YEAR_FORMAT", "Enter consecutive years, e.g. 2026-2027.");
  return text;
};

const refresh = async () => {
  // Compatibility mirror only: readers deciding which year to use always query Mongo.
  const rows = await list();
  await optionalRedis(r => Promise.all([
    r.set("academicYears", JSON.stringify(rows), { EX: 1800 }),
    r.set("totalAcademicYears", String(rows.length), { EX: 60 }),
  ]));
};
const mutate = fn => handler(async req => {
  const result = await mongoose.connection.transaction(async session => {
    // Write the same document before reading. Concurrent switches (including
    // first activation) must retry against the committed configuration.
    await invalidateStrength(session);
    return fn(req, session);
  });
  await refresh().catch(e => console.warn("[year-cache]", e.name));
  return result;
});
export const getAcademicYears = handler(async () => ({ academicYears: await AcademicYear.find().sort({ acYear: 1 }) }));
export const getAcademicYear = handler(async req => ({ academicYear: await findTarget(req.params.id) }));
export const getAcademicYearsFromCache = handler(async () => {
  const academicYears = await list();
  return { academicYears, activeYearConfigured: academicYears.filter(y => y.active === "Active").length === 1 };
});
export const getActiveAcademicYearIdFromCache = async () => String((await resolveAcademicYearSelection()).active._id);

export const addAcademicYear = mutate(async ({ body }, session) => {
  const year = new AcademicYear({ acYear: label(body.acYear), desc: toCamelCase(body.desc), active: "In-Active" });
  await year.save({ session });
  return { resourceId: year._id, message: "Academic year created: " + year.acYear };
});

const currentYear = async session => {
  const rows = await AcademicYear.find({ active: "Active" }).session(session).limit(2).lean();
  if (rows.length > 1) throw fail(409, "ACTIVE_YEAR_CONFIGURATION", "Multiple Active years. Resolve the configuration before continuing.");
  return rows[0];
};
const stamp = y => y ? [y._id, y.acYear, y.active, y.$isDefault?.("updatedAt") ? 0 : Number(y.updatedAt || 0)].join(":") : "";
export const activationPreview = handler(async req => {
  const target = await findTarget(req.params.id);
  const current = await currentYear(null);
  let pending = null;
  if (current && ["superadmin", "hqadmin"].includes(req.user.role) &&
      (await getRolePermissions(req.user.role)).includes(PERMISSIONS.REPORTS_VIEW)) {
    try {
      const report = await getStudentYearEndReport({});
      if (String(current._id) === String(report.academicYear._id)) pending = report.globalSummary.pendingStudents;
    } catch (e) { console.warn("[year-preview]", e.code || e.name); }
  }
  return { previous: current?.acYear || "", target: target.acYear, pending,
    confirmation: { previous: stamp(current), target: stamp(target) } };
});

async function checkUnlinked(year, session) {
  for (const model of [Academic, Account, FeeStructure, FeeInvoice, InvoicePayment, PaymentBatch, PaymentBatchItem,
    StudentAttendance, ExamQuestionPaper, MarksheetExam, MarksheetStudent, StudentCourseChange]) {
    const field = model.schema.path("academicYearId") ? "academicYearId" : "acYear";
    const linked = await model.collection.findOne({ [field]: { $in: [year._id, String(year._id), year.acYear] } },
      { session, projection: { _id: 1 } });
    if (linked) throw fail(409, "YEAR_IN_USE", "A linked academic year cannot be deleted or renamed.");
  }
}
export const updateAcademicYear = mutate(async ({ params, body }, session) => {
  const target = await findTarget(params.id, session);
  const current = await currentYear(session);
  const active = body.active ?? target.active;
  const nextLabel = label(body.acYear ?? target.acYear);
  if (!["Active", "In-Active", "Next"].includes(active)) throw fail(400, "INVALID_STATUS", "Invalid status.");
  if (body.originalStatus !== undefined && body.originalStatus !== target.active) throw changed();
  if (target.active === "Active" && (active !== "Active" || nextLabel !== target.acYear))
    throw fail(409, "ACTIVE_YEAR_REQUIRED", "Activate a different year first.");
  const switching = active === "Active" && target.active !== "Active";
  if (switching) {
    if (nextLabel !== target.acYear || body.confirmation?.previous !== stamp(current) ||
        body.confirmation?.target !== stamp(target)) throw changed();
    if (current) await AcademicYear.updateOne({ _id: current._id }, { $set: { active: "In-Active", updatedAt: new Date() } }, { session });
  } else if (body.confirmation) throw changed();
  if (nextLabel !== target.acYear) await checkUnlinked(target, session);
  target.acYear = nextLabel;
  target.active = active;
  if (body.desc !== undefined) target.desc = toCamelCase(body.desc);
  target.updatedAt = new Date();
  await target.save({ session });
  return { message: switching ? "Active academic year: " + (current?.acYear || "none") + " -> " + target.acYear :
    "Academic year updated: " + target.acYear + " (" + active + ")" };
});
export const deleteAcademicYear = mutate(async ({ params }, session) => {
  const year = await findTarget(params.id, session);
  if (year.active === "Active") throw fail(409, "ACTIVE_YEAR_REQUIRED", "Cannot delete the Active year.");
  await checkUnlinked(year, session);
  await year.deleteOne({ session });
  return { deleteAcademicYear: year, message: "Deleted unused academic year: " + year.acYear };
});
