import Academic from "../models/Academic.js";
import Course from "../models/Course.js";
import mongoose from "mongoose";
import FeeInvoice from "../models/FeeInvoice.js";
import PaymentBatchItem from "../models/PaymentBatchItem.js";
import PaymentBatch from "../models/PaymentBatch.js";
import AcademicYear from "../models/AcademicYear.js";
import School from "../models/School.js";
import Student from "../models/Student.js";
import User from "../models/User.js";
import AuditLog from "../models/AuditLog.js";
import { getNiswanSchoolFilter } from "../config/organizationPolicy.js";
import { lockBillingInvoices, adjustInvoiceAccount } from "./invoiceAccountService.js";
import { billingId, invoicePaise, cancellationBlockReason, failBilling } from "../utils/invoiceBillingPolicy.js";

const validId = (value) => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
const regexText = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function parseFilters(query) {
  const allowed = new Set(["schoolId", "acYear", "status", "search", "page", "limit"]);
  if (Object.keys(query).some((key) => !allowed.has(key))) failBilling("BILL_INVALID", 400);
  for (const key of ["schoolId", "acYear"]) if (query[key] && !validId(query[key])) failBilling("BILL_INVALID", 400);
  if (typeof (query.search || "") !== "string" || (query.search || "").length > 100) failBilling("BILL_INVALID", 400);
  if (query.status && !["ISSUED", "PARTIAL", "PAID", "CANCELLED", "ALL"].includes(query.status)) failBilling("BILL_INVALID", 400);
  const integer = (value, fallback, max) => {
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || Number(value) > max) failBilling("BILL_INVALID", 400);
    return Number(value);
  };
  return { schoolId: query.schoolId || "", acYear: query.acYear || "", status: query.status || "ISSUED", search: (query.search || "").trim(),
    page: integer(query.page, 1, 1000000), limit: integer(query.limit, 50, 100) };
}
async function linkedPayments(invoices, session = null) {
  const items = await PaymentBatchItem.find({ invoiceId: { $in: invoices.map((invoice) => invoice._id) } }).session(session).lean();
  const ids = [...new Set(items.map((item) => billingId(item.batchId)).filter(Boolean))];
  const batches = ids.length ? await PaymentBatch.find({ _id: { $in: ids } }).select("batchNo status receiptNumber").session(session).lean() : [];
  const academics = await Academic.find({ _id: { $in: invoices.map((invoice) => invoice.academicId).filter(Boolean) } }).select("studentId acYear").session(session).lean();
  return { items, batches: new Map(batches.map((batch) => [billingId(batch._id), batch])), academics: new Map(academics.map((academic) => [billingId(academic._id), academic])) };
}
function publicInvoice(invoice, links) {
  const items = links.items.filter((item) => billingId(item.invoiceId) === billingId(invoice._id));
  const plain = invoice.toObject ? invoice.toObject() : invoice;
  let blockReason;
  try { blockReason = cancellationBlockReason(plain, items, links.batches); } catch { blockReason = "BILL_REVIEW"; }
  const academic = links.academics.get(billingId(invoice.academicId));
  if (!invoice.schoolId || !invoice.userId || !invoice.courseId || !invoice.acYear || !invoice.studentId || !academic || billingId(academic.studentId) !== billingId(invoice.studentId) || billingId(academic.acYear) !== billingId(invoice.acYear) || billingId(invoice.studentId?.userId) !== billingId(invoice.userId)) blockReason = invoice.status === "CANCELLED" ? "BILL_CANCELLED" : "BILL_REVIEW";
  return { _id: billingId(invoice._id), invoiceNo: invoice.invoiceNo, school: invoice.schoolId, student: invoice.studentId ? { _id: invoice.studentId._id, rollNumber: invoice.source === "ADMISSION" && Number(invoice.studentId.feesPaid) !== 1 ? "-" : invoice.studentId.rollNumber } : null, user: invoice.userId,
    academicYear: invoice.acYear, course: invoice.courseId, courseNamesText: invoice.courseNamesText || "", source: invoice.source,
    total: invoice.total, paidTotal: invoice.paidTotal, balance: invoice.balance, status: invoice.status, createdAt: invoice.createdAt,
    items: invoice.items, revision: Number(invoice.billingRevision || 0), canCancel: !blockReason, blockReason,
    cancelledAt: invoice.cancelledAt || null, cancelledBy: invoice.cancelledBy || null, cancellationReason: invoice.cancellationReason || "",
    cancelledBalance: invoice.cancelledBalance ?? null,
    batches: items.map((item) => ({ batchNo: links.batches.get(billingId(item.batchId))?.batchNo || "", status: links.batches.get(billingId(item.batchId))?.status || "MISSING", itemStatus: item.status })) };
}
const populated = (query) => query.populate({ path: "schoolId", select: "code nameEnglish address districtStateId", populate: { path: "districtStateId", select: "district state" } }).populate("studentId", "rollNumber feesPaid userId")
  .populate("userId", "name").populate("acYear", "acYear").populate("courseId", "name").populate("cancelledBy", "name");
export async function invoiceCancellationMeta() {
  const [schools, academicYears] = await Promise.all([
    School.find(getNiswanSchoolFilter()).select("code nameEnglish address districtStateId").populate({ path: "districtStateId", select: "district state" }).sort({ code: 1 }).lean(),
    AcademicYear.find({}).select("acYear active").sort({ acYear: -1 }).lean(),
  ]);
  return { schools, academicYears };
}
export async function listCancellationInvoices(query = {}) {
  const filters = parseFilters(query), match = {};
  if (filters.schoolId) match.schoolId = filters.schoolId;
  if (filters.acYear) match.acYear = filters.acYear;
  if (filters.status !== "ALL") match.status = filters.status;
  if (filters.search) {
    const re = new RegExp(regexText(filters.search), "i");
    const userIds = await User.find({ name: re }).distinct("_id");
    const studentIds = await Student.find({ $or: [{ rollNumber: re }, { userId: { $in: userIds } }] }).distinct("_id");
    match.$or = [{ invoiceNo: re }, { studentId: { $in: studentIds } }];
  }
  const [invoices, total] = await Promise.all([
    populated(FeeInvoice.find(match)).sort({ createdAt: -1, _id: -1 }).skip((filters.page - 1) * filters.limit).limit(filters.limit).lean(),
    FeeInvoice.countDocuments(match),
  ]);
  const links = await linkedPayments(invoices);
  return { filters, rows: invoices.map((invoice) => publicInvoice(invoice, links)), pagination: { page: filters.page, limit: filters.limit, total, pages: Math.max(1, Math.ceil(total / filters.limit)) } };
}
export async function cancellationInvoiceDetails(id) {
  if (!validId(id)) failBilling("BILL_INVALID", 400);
  const invoice = await populated(FeeInvoice.findById(id)).lean();
  if (!invoice) failBilling("BILL_NOT_FOUND", 404);
  return publicInvoice(invoice, await linkedPayments([invoice]));
}
export async function cancelInvoice(req) {
  const id = req.params.id, { reason, expectedRevision } = req.body || {};
  if (!validId(id) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) failBilling("BILL_INVALID", 400);
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason) || Buffer.from(reason).toString("utf8") !== reason) failBilling("BILL_REASON", 400);
  const session = await mongoose.startSession(); let result;
  try {
    await session.withTransaction(async () => {
      const previous = await FeeInvoice.findById(id).session(session).lean();
      if (!previous) failBilling("BILL_NOT_FOUND", 404);
      if (previous.status === "CANCELLED") { result = { alreadyCancelled: true, invoiceNo: previous.invoiceNo }; return; }
      const [invoice] = await lockBillingInvoices([id], session, { requireAcademic: true, allowCancelled: true });
      if (invoice.status === "CANCELLED") { result = { alreadyCancelled: true, invoiceNo: invoice.invoiceNo }; return; }
      const links = await linkedPayments([invoice], session);
      const academic = links.academics.get(billingId(invoice.academicId));
      const [student, user, school, course, year] = await Promise.all([
        Student.findById(invoice.studentId).select("userId").session(session).lean(),
        User.exists({ _id: invoice.userId }).session(session), School.exists({ _id: invoice.schoolId }).session(session),
        Course.exists({ _id: invoice.courseId }).session(session), AcademicYear.exists({ _id: invoice.acYear }).session(session),
      ]);
      if (!user || !school || !course || !year || !academic || billingId(academic.studentId) !== billingId(invoice.studentId) || billingId(academic.acYear) !== billingId(invoice.acYear) || !student || billingId(student.userId) !== billingId(invoice.userId)) failBilling("BILL_REVIEW");
      const block = cancellationBlockReason(invoice, links.items, links.batches);
      if (block) failBilling(block);
      // Lock acquisition itself increments the revision in this transaction.
      if (Number(invoice.billingRevision) - 1 !== expectedRevision) failBilling("BILL_STALE");
      const total = invoicePaise(invoice.total), originalBalance = invoice.balance;
      invoice.status = "CANCELLED"; invoice.balance = 0; invoice.cancelledBalance = originalBalance;
      invoice.cancelledBy = req.user._id; invoice.cancelledAt = new Date(); invoice.cancellationReason = reason.trim();
      await invoice.save({ session });
      await adjustInvoiceAccount({ invoice, feesDelta: -total, session });
      await AuditLog.create([{ userId: req.user._id, role: req.user.role, action: "INVOICE_CANCELLED", resourceType: "FeeInvoice",
        resourceId: id, schoolId: invoice.schoolId, method: "POST", path: req.originalUrl || req.path,
        statusCode: 200, success: true, message: `Cancelled invoice ${invoice.invoiceNo}` }], { session });
      result = { alreadyCancelled: false, invoiceNo: invoice.invoiceNo };
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary", maxCommitTimeMS: 15000 });
  } finally { await session.endSession(); }
  return result;
}
