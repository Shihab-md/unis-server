import { createHash } from "node:crypto";
import { resolveAcademicYearSelection } from "../utils/academicYearSelection.js";
import { lockBillingInvoices, adjustInvoiceAccount, recordInvoicePayment, ensureInvoicePaymentStore } from "../services/invoiceAccountService.js";
import { invoicePaise, invoicePaymentAllocations } from "../utils/invoiceBillingPolicy.js";
import mongoose from "mongoose";
import FeeInvoice from "../models/FeeInvoice.js";
import PaymentBatch from "../models/PaymentBatch.js";
import PaymentBatchItem from "../models/PaymentBatchItem.js";
import Student from "../models/Student.js";
import Account from "../models/Account.js";
import { getNextNumber } from "./commonController.js";

const isObjectId = (v) => mongoose.Types.ObjectId.isValid(String(v));

const MIGRATION_REMARK_DEFAULT = "Migration import - already paid before system go-live";

const sumInvoiceNumbers = (rows = [], key) =>
  rows.reduce((sum, row) => sum + Number(row?.[key] || 0), 0);

const buildAutoAllocationsFromInvoice = (invoice, amount) => {
  let remaining = Number(amount || 0);
  const allocations = [];

  for (const invItem of invoice.items || []) {
    if (remaining <= 0) break;

    const canPay = Math.max(
      0,
      Number(invItem?.netAmount || 0) - Number(invItem?.paidAmount || 0)
    );
    const payNow = Math.min(canPay, remaining);

    if (payNow > 0) {
      allocations.push({
        headCode: invItem.headCode,
        amount: payNow,
      });
      remaining -= payNow;
    }
  }

  return allocations;
};

const syncAccountFromInvoices = async ({
  invoice,
  receiptNumber,
  paidDate,
  remarks,
  session,
}) => {
  if (!invoice?.userId || !invoice?.acYear || !invoice?.academicId) {
    return null;
  }

  const relatedInvoices = await FeeInvoice.find({
    userId: invoice.userId,
    acYear: invoice.acYear,
    academicId: invoice.academicId,
    status: { $ne: "CANCELLED" },
  })
    .select("total paidTotal")
    .session(session)
    .lean();

  const totalFees = sumInvoiceNumbers(relatedInvoices, "total");
  const totalPaid = sumInvoiceNumbers(relatedInvoices, "paidTotal");
  const totalBalance = Math.max(0, totalFees - totalPaid);

  return await Account.findOneAndUpdate(
    {
      userId: invoice.userId,
      acYear: invoice.acYear,
      academicId: invoice.academicId,
    },
    {
      $set: {
        receiptNumber: String(receiptNumber || "").trim(),
        type: "fees",
        fees: totalFees,
        paid: totalPaid,
        paidDate: totalPaid > 0 ? paidDate : null,
        balance: totalBalance,
        remarks: String(remarks || MIGRATION_REMARK_DEFAULT).trim(),
        updatedAt: new Date(),
      },
      $setOnInsert: {
        userId: invoice.userId,
        acYear: invoice.acYear,
        academicId: invoice.academicId,
        createdAt: new Date(),
      },
    },
    {
      new: true,
      upsert: true,
      session,
    }
  );
};

const applyPaymentToInvoiceAndSyncAll = async ({
  batch,
  item,
  session,
  remarks,
}) => {
  const invoice = await FeeInvoice.findById(item.invoiceId).session(session);

  if (!invoice) throw new Error("Invoice not found");
  if (invoice.status === "CANCELLED") throw new Error("Invoice cancelled");
  if (String(invoice.schoolId) !== String(batch.schoolId)) {
    throw new Error("School mismatch");
  }
  if (Number(invoice.balance || 0) <= 0) {
    throw new Error("Invoice already paid");
  }
  if (!Array.isArray(invoice.items) || invoice.items.length === 0) {
    throw new Error("Invoice items not found");
  }

  const payAmount = Math.min(Number(item.amount || 0), Number(invoice.balance || 0));
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new Error("Invalid payment amount");
  }

  const allocations =
    Array.isArray(item.allocations) && item.allocations.length > 0
      ? item.allocations
      : buildAutoAllocationsFromInvoice(invoice, payAmount);

  for (const a of allocations) {
    const headCode = String(a?.headCode || "").trim();
    const amt = Number(a?.amount || 0);

    if (!headCode || !Number.isFinite(amt) || amt <= 0) continue;

    const invItem = invoice.items.find((x) => x.headCode === headCode);
    if (!invItem) continue;

    const canPay = Math.max(
      0,
      Number(invItem.netAmount || 0) - Number(invItem.paidAmount || 0)
    );
    const payNow = Math.min(canPay, amt);

    invItem.paidAmount = Number(invItem.paidAmount || 0) + payNow;
  }

  // invoice.paidTotal = invoice.items.reduce(
  //   (sum, x) => sum + Number(x?.paidAmount || 0),
  //   0
  // );

  invoice.paidTotal = invoice.total;
  invoice.balance = Math.max(0, Number(invoice.total || 0) - Number(invoice.paidTotal || 0));
  invoice.status = invoice.balance === 0 ? "PAID" : "PARTIAL";

  await invoice.save({ session });

  if (invoice.status === "PAID") {
    await Student.updateOne(
      { _id: invoice.studentId, feesPaid: 0 },
      { $set: { feesPaid: 1 } },
      { session }
    );
  }

  await syncAccountFromInvoices({
    invoice,
    receiptNumber: batch.receiptNumber,
    paidDate: batch.paidDate || new Date(),
    remarks,
    session,
  });
};

export const createMigrationBatchesFromInvoicesAllSchools = async (req, res) => {
  const {
    acYear,
    paidDate,
    mode = "bank",
    referenceNo = "",
    remarks = MIGRATION_REMARK_DEFAULT,
  } = req.body || {};

  if (!isObjectId(acYear)) {
    return res.status(400).json({
      success: false,
      error: "Invalid acYear",
    });
  }

  if (!["cash", "bank", "upi", "online"].includes(String(mode))) {
    return res.status(400).json({
      success: false,
      error: "Invalid payment mode",
    });
  }

  const paidDateObj = paidDate ? new Date(paidDate) : new Date();
  if (Number.isNaN(paidDateObj.getTime())) {
    return res.status(400).json({
      success: false,
      error: "Invalid paidDate",
    });
  }

  try {
    // 1) Get all eligible due invoices for the selected academic year
    const invoiceQuery = {
      acYear: new mongoose.Types.ObjectId(acYear),
      status: { $in: ["ISSUED", "PARTIAL"] },
      balance: { $gt: 0 },
    };

    const invoices = await FeeInvoice.find(invoiceQuery)
      .select(
        "_id schoolId studentId userId academicId acYear balance status total items invoiceNo createdAt"
      )
      .sort({ schoolId: 1, createdAt: 1 })
      .lean();

    if (!invoices.length) {
      return res.status(404).json({
        success: false,
        error: "No eligible due invoices found",
      });
    }

    // 2) Skip invoices already attached to batch items
    const alreadySentInvoiceIds = await PaymentBatchItem.distinct("invoiceId", {
      invoiceId: { $in: invoices.map((x) => x._id) },
      status: { $in: ["PENDING_APPROVAL", "APPLIED"] },
    });

    const sentSet = new Set(alreadySentInvoiceIds.map((x) => String(x)));

    const eligibleInvoices = invoices.filter((inv) => !sentSet.has(String(inv._id)));

    if (!eligibleInvoices.length) {
      return res.status(200).json({
        success: true,
        message: "All eligible invoices are already processed",
        summary: {
          schoolsFound: 0,
          schoolsProcessed: 0,
          schoolsSkipped: 0,
          batchesCreated: 0,
          invoicesApplied: 0,
          invoicesSkipped: invoices.length,
          invoicesFailed: 0,
        },
        details: [],
      });
    }

    // 3) Group by schoolId
    const schoolMap = new Map();

    for (const inv of eligibleInvoices) {
      const sid = String(inv.schoolId || "");
      if (!sid) continue;

      if (!schoolMap.has(sid)) schoolMap.set(sid, []);
      schoolMap.get(sid).push(inv);
    }

    const summary = {
      schoolsFound: schoolMap.size,
      schoolsProcessed: 0,
      schoolsSkipped: 0,
      batchesCreated: 0,
      invoicesApplied: 0,
      invoicesSkipped: invoices.length - eligibleInvoices.length,
      invoicesFailed: 0,
    };

    const details = [];

    // 4) Process one school at a time (one transaction per school)
    for (const [schoolId, schoolInvoices] of schoolMap.entries()) {
      if (!Array.isArray(schoolInvoices) || schoolInvoices.length === 0) {
        summary.schoolsSkipped += 1;
        continue;
      }

      const session = await mongoose.startSession();

      try {
        let batchDoc = null;

        await session.withTransaction(async () => {
          const validInvoices = schoolInvoices.filter(
            (inv) =>
              isObjectId(inv.studentId) &&
              Number(inv.balance || 0) > 0 &&
              Array.isArray(inv.items) &&
              inv.items.length > 0
          );

          if (!validInvoices.length) {
            throw new Error("No valid invoices for this school");
          }

          const totalAmount = validInvoices.reduce(
            (sum, inv) => sum + Number(inv.balance || 0),
            0
          );

          const batchNo = await getNextNumber({
            name: "Batch",
            prefix: "BAT",
            pad: 9,
          });

          const receiptNumber = await getNextNumber({
            name: "Receipt",
            prefix: "RCPT",
            pad: 9,
          });

          batchDoc = new PaymentBatch({
            batchNo,
            receiptNumber,
            schoolId: new mongoose.Types.ObjectId(schoolId),
            acYear: new mongoose.Types.ObjectId(acYear),
            totalAmount,
            itemCount: validInvoices.length,
            mode,
            referenceNo: String(referenceNo || "").trim(),
            proofUrl: "",
            proofDriveFileId: "",
            proofDriveViewUrl: "",
            proofDriveDownloadUrl: "",
            proofFileName: "",
            paidDate: paidDateObj,
            status: "APPROVED",
            createdBy: req.user._id,
            approvedBy: req.user._id,
            approvedAt: new Date(),
            remarks: String(remarks || MIGRATION_REMARK_DEFAULT).trim(),
          });

          //await batchDoc.save({ session });
          await batchDoc.save({ session });

          const itemDocs = validInvoices.map((inv) => ({
            batchId: batchDoc._id,
            schoolId: new mongoose.Types.ObjectId(schoolId),
            acYear: new mongoose.Types.ObjectId(acYear),
            invoiceId: inv._id,
            studentId: inv.studentId,
            amount: Number(inv.balance || 0),
            allocations: buildAutoAllocationsFromInvoice(inv, Number(inv.balance || 0)),
            status: "APPLIED",
            error: "",
          }));

          const createdItems = await PaymentBatchItem.insertMany(itemDocs, {
            session,
            ordered: true,
          });

          for (const item of createdItems) {
            await applyPaymentToInvoiceAndSyncAll({
              batch: batchDoc,
              item,
              session,
              remarks: String(remarks || MIGRATION_REMARK_DEFAULT).trim(),
            });
          }
        });

        summary.schoolsProcessed += 1;
        summary.batchesCreated += 1;
        summary.invoicesApplied += schoolInvoices.length;

        details.push({
          schoolId,
          batchId: batchDoc?._id || null,
          batchNo: batchDoc?.batchNo || "",
          receiptNumber: batchDoc?.receiptNumber || "",
          applied: schoolInvoices.length,
          skipped: 0,
          failed: 0,
          error: "",
        });
      } catch (errSchool) {
        console.log("[createMigrationBatchesFromInvoicesAllSchools] school failed:", schoolId, errSchool);

        summary.schoolsSkipped += 1;
        summary.invoicesFailed += schoolInvoices.length;

        details.push({
          schoolId,
          batchId: null,
          batchNo: "",
          receiptNumber: "",
          applied: 0,
          skipped: 0,
          failed: schoolInvoices.length,
          error: errSchool?.message || "School migration failed",
        });
      } finally {
        await session.endSession();
      }
    }

    return res.status(200).json({
      success: true,
      message: "Migration batches created from invoice balances",
      summary,
      details,
    });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({
      success: false,
      error: e.message || "server error",
    });
  }
};

// A year selects whole batches, never a subset of their payment items.
// Old header and item years can differ from the underlying invoices.
const keyOf = value => String(value?._id ?? value ?? "");
const reviewConflict = () => Object.assign(
  new Error("Batch changed or needs review. Refresh and review the entire batch."), { status: 409 }
);

function batchReview(batch, items) {
  const byYear = new Map();
  let valid = items.length > 0 && items.length === batch.itemCount;
  let total = 0;
  const rows = items.map(item => {
    const invoice = item.invoiceId;
    const year = keyOf(invoice?.acYear);
    const amount = Math.round(item.amount * 100);
    if (!year || !Number.isSafeInteger(amount) || amount <= 0 ||
        keyOf(invoice?.schoolId) !== keyOf(batch.schoolId) ||
        keyOf(item.schoolId) !== keyOf(batch.schoolId) ||
        !keyOf(item.studentId) || keyOf(item.studentId) !== keyOf(invoice?.studentId) ||
        item.status !== "PENDING_APPROVAL") valid = false;
    total += amount;
    if (year) {
      const group = byYear.get(year) || { id: year, count: 0, paise: 0 };
      group.count++;
      group.paise += amount;
      byYear.set(year, group);
    }
    return [keyOf(item), keyOf(invoice), keyOf(item.studentId), year, amount, item.status];
  });
  if (total !== Math.round(batch.totalAmount * 100)) valid = false;
  const years = [...byYear.values()].sort((a, b) => a.id.localeCompare(b.id));
  // Bind the review to the same invoice links and amounts, regardless of query order.
  const version = createHash("sha256").update(JSON.stringify([
    keyOf(batch), keyOf(batch.schoolId), batch.totalAmount, batch.itemCount,
    batch.proofDriveFileId, batch.proofUrl, rows.sort((a, b) => a[0].localeCompare(b[0])),
  ])).digest("hex");
  return { years, valid, version };
}

async function reviewItems(batchIds, session = null) {
  const rows = await PaymentBatchItem.find({ batchId: { $in: batchIds } })
    .select("batchId schoolId invoiceId studentId amount status")
    .session(session)
    .populate({ path: "invoiceId", select: "acYear schoolId studentId", options: { session } })
    .lean();
  const byBatch = new Map();
  for (const row of rows) {
    const id = keyOf(row.batchId);
    if (!byBatch.has(id)) byBatch.set(id, []);
    byBatch.get(id).push(row);
  }
  return byBatch;
}

async function checkBatchReview(batch, review, session) {
  const grouped = await reviewItems([batch._id], session);
  const current = batchReview(batch, grouped.get(keyOf(batch)) || []);
  const mixed = current.years.length > 1;
  // Existing single-year clients may still post without a review.
  if (!mixed && review === undefined && current.valid) return;
  if (!current.valid || review?.version !== current.version ||
      !current.years.some(y => y.id === review?.acYear) ||
      (mixed && review?.confirmWholeBatch !== true)) throw reviewConflict();
}

export const listPendingBatches = async (req, res) => {
  try {
    const { schoolId, acYear, status = "PENDING_APPROVAL" } = req.query;
    const q = { status };
    if (schoolId) q.schoolId = schoolId;
    const scoped = status === "PENDING_APPROVAL" && acYear !== undefined;
    if (scoped && !acYear) return res.status(400).json({ success: false, error: "Invalid academic year" });
    const calendar = scoped ? await resolveAcademicYearSelection(acYear === "active" ? "" : acYear) : null;
    if (!scoped && acYear) q.acYear = acYear;

    const batches = await PaymentBatch.find(q)
      // ✅ include drive proof fields in list response
      .select(
        "batchNo receiptNumber schoolId acYear totalAmount itemCount mode referenceNo " +
        "proofUrl proofDriveFileId proofDriveViewUrl proofDriveDownloadUrl proofFileName " +
        "paidDate status createdBy createdAt"
      )
      .sort({ createdAt: -1 })
      .populate({
        path: "schoolId",
        select: "code nameEnglish address districtStateId",
        populate: { path: "districtStateId", select: "district state" },
      })
      .populate({ path: "acYear", select: "acYear" })
      .lean();

    if (calendar) {
      const selectedAcademicYearId = keyOf(calendar.selected);
      const academicYears = calendar.years.map(({ _id, acYear, active }) => ({ _id, acYear, active }));
      const configured = new Set(academicYears.map(keyOf));
      const grouped = await reviewItems(batches.map(b => b._id));
      const matches = [];
      let unresolvedCount = 0;
      for (const batch of batches) {
        const review = batchReview(batch, grouped.get(keyOf(batch)) || []);
        if (review.years.some(y => !configured.has(y.id))) review.valid = false;
        if (!review.valid) unresolvedCount++;
        if (review.years.some(y => y.id === selectedAcademicYearId)) {
          matches.push({ ...batch, review });
        }
      }
      return res.status(200).json({
        success: true, selectedAcademicYearId, academicYears, unresolvedCount, batches: matches,
      });
    }
    return res.status(200).json({ success: true, batches });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({ success: false, error: e.message || "server error" });
  }
};

export const getBatchDetails = async (req, res) => {
  try {
    console.log("Called - getBatchDetails");

    const { batchId } = req.params;

    const batch = await PaymentBatch.findById(batchId)
      .select(
        "batchNo receiptNumber schoolId acYear totalAmount itemCount mode referenceNo " +
        "proofUrl proofDriveFileId proofDriveViewUrl proofDriveDownloadUrl proofFileName " +
        "paidDate status createdBy createdAt"
      )
      .populate({
        path: "schoolId",
        select: "code nameEnglish address districtStateId",
        populate: { path: "districtStateId", select: "district state" },
      })
      .populate({ path: "acYear", select: "acYear" })
      .lean();

    if (!batch) {
      return res.status(404).json({ success: false, error: "Batch not found" });
    }

    const rawItems = await PaymentBatchItem.find({ batchId })
      .select("batchId schoolId invoiceId studentId amount status allocations createdAt")
      .populate([
        {
          path: "studentId",
          select: "rollNumber feesPaid userId",
          populate: { path: "userId", select: "name" },
        },
        {
          path: "invoiceId",
          select: "invoiceNo courseId courseNamesText acYear total status source balance schoolId studentId",
          populate: [
            { path: "courseId", select: "name type" },
            { path: "acYear", select: "acYear" },
          ],
        },
      ])
      .lean();

    if (batch.status === "PENDING_APPROVAL") batch.review = batchReview(batch, rawItems);
    const groupedMap = new Map();

    for (const item of rawItems) {
      const studentId = String(item.studentId?._id || item.studentId || "");
      if (!studentId) continue;

      const feeType = String(item.invoiceId?.source || "").trim();
      const invoiceNo = item.invoiceId?.invoiceNo || "";
      const amount = Number(item.amount || 0);
      const courseNamesText = item.invoiceId?.courseNamesText || "";
      const feesPaid = Number(item.studentId?.feesPaid || 0);

      if (!groupedMap.has(studentId)) {
        groupedMap.set(studentId, {
          studentId: item.studentId?._id || item.studentId,
          studentName: item.studentId?.userId?.name || "-",
          rollNumber: feesPaid === 0 ? "" : (item.studentId?.rollNumber || "-"),

          amount: 0,
          status: item.status || "PENDING_APPROVAL",
          createdAt: item.createdAt,

          feeTypes: [],
          invoiceNos: [],
          invoices: [],
          allocations: [],
          items: [],
        });
      }

      const grouped = groupedMap.get(studentId);

      grouped.amount += amount;

      if (feeType && !grouped.feeTypes.includes(feeType)) {
        grouped.feeTypes.push(feeType);
      }

      if (invoiceNo && !grouped.invoiceNos.includes(invoiceNo)) {
        grouped.invoiceNos.push(invoiceNo);
      }

      grouped.invoices.push({
        batchItemId: item._id,
        invoiceId: item.invoiceId?._id || null,
        invoiceNo: invoiceNo,
        feeType: feeType,
        courseName: courseNamesText || item.invoiceId?.courseId?.name || "",
        courseType: item.invoiceId?.courseId?.type || "",
        acYear: item.invoiceId?.acYear?.acYear || "",
        total: Number(item.invoiceId?.total || 0),
        balance: Number(item.invoiceId?.balance || 0),
        amount: amount,
        status: item.invoiceId?.status || "",
        allocations: Array.isArray(item.allocations) ? item.allocations : [],
      });

      if (Array.isArray(item.allocations) && item.allocations.length > 0) {
        grouped.allocations.push(...item.allocations);
      }

      grouped.items.push(item);
    }

    const items = Array.from(groupedMap.values()).map((grouped, index) => ({
      slNo: index + 1,
      studentId: grouped.studentId,
      studentName: grouped.studentName,
      rollNumber: grouped.rollNumber,
      amount: grouped.amount,
      status: grouped.status,
      createdAt: grouped.createdAt,

      feeTypes: grouped.feeTypes,
      feeTypesText: grouped.feeTypes.join(", "),
      invoiceNos: grouped.invoiceNos,
      invoiceNosText: grouped.invoiceNos.join(", "),

      invoices: grouped.invoices,
      allocations: grouped.allocations,
      rawItems: grouped.items,
    }));

    return res.status(200).json({
      success: true,
      batch,
      items,
    });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({
      success: false,
      error: e.message || "server error",
    });
  }
};

{/*
export const getBatchDetails = async (req, res) => {
  try {
    requireRole(req.user?.role, ["superadmin", "hquser"]);

    console.log("Called - getBatchDetails");

    const { batchId } = req.params;

    const batch = await PaymentBatch.findById(batchId)
      .select(
        "batchNo receiptNumber schoolId acYear totalAmount itemCount mode referenceNo " +
        "proofUrl proofDriveFileId proofDriveViewUrl proofDriveDownloadUrl proofFileName " +
        "paidDate status createdBy createdAt"
      )
      .populate({
        path: "schoolId",
        select: "code nameEnglish address districtStateId",
        populate: { path: "districtStateId", select: "district state" },
      })
      .populate({ path: "acYear", select: "acYear" })
      .lean();

    if (!batch) {
      return res.status(404).json({ success: false, error: "Batch not found" });
    }

    const rawItems = await PaymentBatchItem.find({ batchId })
      .select("batchId invoiceId studentId amount status allocations createdAt")
      .populate([
        {
          path: "studentId",
          select: "rollNumber userId",
          populate: { path: "userId", select: "name" },
        },
        {
          path: "invoiceId",
          select: "invoiceNo courseId courseNamesText acYear total status source balance",
          populate: [
            { path: "courseId", select: "name type" },
            { path: "acYear", select: "acYear" },
          ],
        },
      ])
      .lean();

    const groupedMap = new Map();

    for (const item of rawItems) {
      const studentId = String(item.studentId?._id || item.studentId || "");
      if (!studentId) continue;

      const feeType = String(item.invoiceId?.source || "").trim();
      const invoiceNo = item.invoiceId?.invoiceNo || "";
      const amount = Number(item.amount || 0);
      const courseNamesText = item.invoiceId?.courseNamesText || "";

      if (!groupedMap.has(studentId)) {
        groupedMap.set(studentId, {
          studentId: item.studentId?._id || item.studentId,
          studentName: item.studentId?.userId?.name || "-",
          rollNumber: item.studentId?.rollNumber || "-",

          amount: 0,
          status: item.status || "PENDING_APPROVAL",
          createdAt: item.createdAt,

          feeTypes: [],
          invoiceNos: [],
          invoices: [],
          allocations: [],
          items: [],
        });
      }

      const grouped = groupedMap.get(studentId);

      grouped.amount += amount;

      if (feeType && !grouped.feeTypes.includes(feeType)) {
        grouped.feeTypes.push(feeType);
      }

      if (invoiceNo && !grouped.invoiceNos.includes(invoiceNo)) {
        grouped.invoiceNos.push(invoiceNo);
      }

      grouped.invoices.push({
        batchItemId: item._id,
        invoiceId: item.invoiceId?._id || null,
        invoiceNo: invoiceNo,
        feeType: feeType,
        courseName: courseNamesText || "",
        courseType: item.invoiceId?.courseId?.type || "",
        acYear: item.invoiceId?.acYear?.acYear || "",
        total: Number(item.invoiceId?.total || 0),
        balance: Number(item.invoiceId?.balance || 0),
        amount: amount,
        status: item.invoiceId?.status || "",
        allocations: Array.isArray(item.allocations) ? item.allocations : [],
      });

      if (Array.isArray(item.allocations) && item.allocations.length > 0) {
        grouped.allocations.push(...item.allocations);
      }

      grouped.items.push(item);
    }

    const items = Array.from(groupedMap.values()).map((grouped, index) => ({
      slNo: index + 1,
      studentId: grouped.studentId,
      studentName: grouped.studentName,
      rollNumber: grouped.rollNumber,
      amount: grouped.amount,
      status: grouped.status,
      createdAt: grouped.createdAt,

      feeTypes: grouped.feeTypes,
      feeTypesText: grouped.feeTypes.join(", "),
      invoiceNos: grouped.invoiceNos,
      invoiceNosText: grouped.invoiceNos.join(", "),

      invoices: grouped.invoices,
      allocations: grouped.allocations,
      rawItems: grouped.items,
    }));

    return res.status(200).json({
      success: true,
      batch,
      items,
    });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({
      success: false,
      error: e.message || "server error",
    });
  }
};
*/}

export const approveBatch = async (req, res) => {
  const { batchId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(batchId)) {
    return res.status(400).json({ success: false, error: "Invalid batchId" });
  }

  try { await ensureInvoicePaymentStore(); } catch (error) {
    console.error("[invoice-payment-store]", { code: error?.code, name: error?.name });
    return res.status(503).json({ success: false, error: "Unable to initialize invoice payment processing." });
  }
  try {
  const CHUNK = 10;

  const result = { applied: 0, failed: 0, total: 0 };

  // Helper: chunk array
  const chunk = (arr, size) => {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  };

  // 1) Approve the batch first (small transaction)
  {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const batch = await PaymentBatch.findById(batchId).session(session);
        if (!batch) throw Object.assign(new Error("Batch not found"), { status: 404 });
        if (batch.status !== "PENDING_APPROVAL") throw Object.assign(new Error("Batch is not pending"), { status: 409 });

        await checkBatchReview(batch, req.body?.review, session);
        const receiptNumber = await getNextNumber({
          name: "Receipt",
          prefix: "RCPT",
          pad: 9,
          session, // ✅ if your getNextNumber supports session
        });

        batch.status = "APPROVED";
        batch.approvedBy = req.user._id;
        batch.approvedAt = new Date();
        batch.receiptNumber = receiptNumber;

        await batch.save({ session });
      });
    } finally {
      await session.endSession();
    }
  }

  // 2) Fetch item IDs (no session needed)
  const itemIds = await PaymentBatchItem.find({ batchId })
    .select("_id")
    .sort({ createdAt: 1 })
    .lean();

  const ids = itemIds.map((x) => x._id);
  result.total = ids.length;

  const chunks = chunk(ids, CHUNK);

  // 3) Process items in chunked transactions
  for (let ci = 0; ci < chunks.length; ci++) {
    const session = await mongoose.startSession();

    let chunkApplied = 0, chunkFailed = 0;
    try {
      await session.withTransaction(async () => {
        chunkApplied = 0; chunkFailed = 0;
        // Re-read batch inside transaction (latest + locking)
        const batch = await PaymentBatch.findById(batchId).session(session);
        if (!batch) throw new Error("Batch not found");
        if (batch.status !== "APPROVED") throw new Error("Batch not approved");

        const items = await PaymentBatchItem.find({ _id: { $in: chunks[ci] } }).session(session);

        for (const it of items) {
          let financialWritesStarted = false;
          try {
            // If already applied, skip safely
            if (it.status === "APPLIED") continue;

            const [invoice] = await lockBillingInvoices([it.invoiceId], session);
            if (!invoice) throw new Error("Invoice not found");
            if (invoice.status === "CANCELLED") throw new Error("Invoice cancelled");
            if (String(invoice.schoolId) !== String(batch.schoolId)) throw new Error("School mismatch");
            if (Number(invoice.balance) <= 0) throw new Error("Invoice already paid");

            const oldPaidPaise = invoicePaise(invoice.paidTotal);
            const allocations = invoicePaymentAllocations(invoice, it.amount, it.allocations);
            for (const allocation of allocations) {
              const invItem = invoice.items.find((entry) => entry.headCode === allocation.headCode);
              invItem.paidAmount = (invoicePaise(invItem.paidAmount) + invoicePaise(allocation.amount)) / 100;
            }

            invoice.paidTotal = invoice.items.reduce((sum, item) => sum + invoicePaise(item.paidAmount), 0) / 100;
            invoice.balance = (invoicePaise(invoice.total) - invoicePaise(invoice.paidTotal)) / 100;
            invoice.status = invoice.balance === 0 ? "PAID" : "PARTIAL";

            const paidDelta = invoicePaise(invoice.paidTotal) - oldPaidPaise;
            if (paidDelta < 0) throw new Error("Invoice payment totals require review");
            const hasAccountKeys = invoice.userId && invoice.acYear && invoice.academicId;
            if (hasAccountKeys) await adjustInvoiceAccount({ invoice, paidDelta, session, dryRun: true });
            financialWritesStarted = true;
            await invoice.save({ session });
            if (hasAccountKeys) {
              await recordInvoicePayment({ invoice, item: it, batch, paidDelta, session });
              await adjustInvoiceAccount({ invoice, paidDelta, session, trackPayment: true });
            }

            // ✅ If invoice fully PAID, mark student feesPaid=1
            if (invoice.status === "PAID" && (!invoice.courseChangeId || !(await FeeInvoice.exists({ studentId: invoice.studentId, source: "ADMISSION", status: { $in: ["ISSUED", "PARTIAL"] } }).session(session)))) {
              await Student.updateOne(
                { _id: invoice.studentId, feesPaid: 0 },
                { $set: { feesPaid: 1 } },
                { session }
              );
            }

            it.status = "APPLIED";
            it.error = "";
            await it.save({ session });

            chunkApplied += 1;
          } catch (errItem) {
            if (financialWritesStarted || errItem?.hasErrorLabel?.("TransientTransactionError") || [112, 251].includes(errItem?.code)) throw errItem;
            it.status = "FAILED";
            it.error = errItem?.message || "Failed";
            await it.save({ session });
            chunkFailed += 1;
          }
        }
      });
      result.applied += chunkApplied; result.failed += chunkFailed;
    } catch (e) {
      console.log(`[approveBatch] chunk ${ci + 1} failed`, e);
      // If a whole chunk fails, mark those items FAILED so it doesn't hang forever
      // (optional) — you can keep them pending instead if you want retry.
      await PaymentBatchItem.updateMany(
        { _id: { $in: chunks[ci] }, status: { $ne: "APPLIED" } },
        { $set: { status: "FAILED", error: e?.message || "Chunk failed" } }
      );
      result.failed += chunks[ci].length;
    } finally {
      await session.endSession();
    }
  }

  return res.status(200).json({
    success: true,
    message: "Batch approved (chunked)",
    result,
  });
  } catch (error) {
    console.error("[approve-batch]", { code: error?.code, name: error?.name });
    return res.status(error.status || 503).json({ success: false, error: error.status ? error.message : "Unable to complete batch approval. Refresh and review its status." });
  }
};

export const rejectBatch = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const { batchId } = req.params;
    const { reason } = req.body || {};

    await session.withTransaction(async () => {
      const batch = await PaymentBatch.findById(batchId).session(session);
      if (!batch) throw new Error("Batch not found");
      if (batch.status !== "PENDING_APPROVAL") throw new Error("Batch is not pending");

      await checkBatchReview(batch, req.body?.review, session);
      batch.status = "REJECTED";
      batch.rejectedReason = reason || "Rejected";
      batch.approvedBy = req.user._id;
      batch.approvedAt = new Date();
      await batch.save({ session });

      await PaymentBatchItem.updateMany(
        { batchId },
        { $set: { status: "REJECTED", error: reason || "Rejected" } },
        { session }
      );
    });

    return res.status(200).json({ success: true, message: "Batch rejected" });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({ success: false, error: e.message || "server error" });
  } finally {
    await session.endSession();
  }
};

// HQ dashboard
export const hqFeesDashboard = async (req, res) => {
  try {
    const { acYear } = req.query;
    const match = { status: "PENDING_APPROVAL" };
    if (acYear) match.acYear = new mongoose.Types.ObjectId(acYear);

    const batchAgg = await PaymentBatch.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          pendingBatches: { $sum: 1 },
          pendingAmount: { $sum: "$totalAmount" },
        },
      },
    ]);

    const failedItemsCount = await PaymentBatchItem.countDocuments({ status: "FAILED" });

    const s = batchAgg[0] || { pendingBatches: 0, pendingAmount: 0 };

    return res.status(200).json({
      success: true,
      dashboard: {
        pendingBatches: s.pendingBatches,
        pendingAmount: s.pendingAmount,
        failedItemsCount,
      },
    });
  } catch (e) {
    console.log(e);
    return res.status(500).json({ success: false, error: "hq dashboard error" });
  }
};

export const listPendingInvoicesHQ_NotSent = async (req, res) => {
  try {
    console.log("listPendingInvoicesHQ_NotSent")
    const { acYear, schoolId } = req.params;

    if (!isObjectId(acYear)) {
      return res.status(400).json({ success: false, error: "Invalid acYear" });
    }

    const invoiceQuery = {
      acYear,
      status: { $in: ["ISSUED", "PARTIAL"] },
    };

    // optional school filter (ALL supported)
    if (schoolId && schoolId !== "ALL") {
      if (!isObjectId(schoolId)) {
        return res.status(400).json({ success: false, error: "Invalid schoolId" });
      }
      invoiceQuery.schoolId = schoolId;
    }

    // ✅ Find invoiceIds that are already sent to HQ (exist in PaymentBatchItem)
    const batchItemQuery = {
      acYear,
      status: { $in: ["PENDING_APPROVAL", "APPLIED"] },
      ...(invoiceQuery.schoolId ? { schoolId: invoiceQuery.schoolId } : {}),
    };

    const sentInvoiceIds = await PaymentBatchItem.distinct("invoiceId", batchItemQuery);

    if (sentInvoiceIds?.length) {
      invoiceQuery._id = { $nin: sentInvoiceIds };
    }

    const invoices = await FeeInvoice.find(invoiceQuery)
      .select("invoiceNo schoolId studentId acYear courseId courseNamesText total paidTotal balance status createdAt source")
      .sort({ createdAt: -1 })
      .populate({
        path: "schoolId",
        select: "code nameEnglish address districtStateId",
        populate: { path: "districtStateId", select: "district state" },
      })
      .populate({
        path: "studentId",
        select: "rollNumber feesPaid userId",
        populate: { path: "userId", select: "name" },
      })
      .populate({ path: "courseId", select: "name type" })
      .populate({ path: "acYear", select: "acYear" })
      .lean();

    const normalizedInvoices = invoices.map((inv) => {
      const feesPaid = Number(inv?.studentId?.feesPaid || 0);

      return {
        ...inv,
        studentId: inv?.studentId
          ? {
            ...inv.studentId,
            rollNumber: feesPaid === 0 ? "-" : inv.studentId.rollNumber,
          }
          : inv.studentId,
      };
    });

    return res.status(200).json({ success: true, invoices: normalizedInvoices });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({ success: false, error: e.message || "server error" });
  }
};
