import { checkProof, bindProof } from "../services/paymentProof.js";
import { lockBillingInvoices } from "../services/invoiceAccountService.js";
import { failBilling, invoicePaymentAllocations } from "../utils/invoiceBillingPolicy.js";
import mongoose from "mongoose";
import FeeInvoice from "../models/FeeInvoice.js";
import PaymentBatch from "../models/PaymentBatch.js";
import PaymentBatchItem from "../models/PaymentBatchItem.js";
import { getNextNumber } from "./commonController.js";
import AcademicYear from "../models/AcademicYear.js";
import { resolveAcademicYearSelection } from "../utils/academicYearSelection.js";

import { findAcademicYearBatchIds, scopeBatchesToAcademicYear } from "../utils/paymentBatchAcademicYear.js";

const isObjectId = (v) => mongoose.Types.ObjectId.isValid(String(v));

const yearMismatch = () => Object.assign(
  new Error("All invoices must belong to the selected academic year. Create a separate batch for each year."),
  { status: 400, code: "BATCH_YEAR_MISMATCH" }
);

async function paymentYear(yearId) {
  if (typeof yearId !== "string" || !isObjectId(yearId)) throw yearMismatch();
  return (await resolveAcademicYearSelection(yearId)).selected;
}

export const listDueInvoicesForSchool = async (req, res) => {
  try {
    console.log("listDueInvoicesForSchool called");
    const { schoolId, acYear } = req.params;
    if (!isObjectId(schoolId)) {
      return res.status(400).json({ success: false, error: "Invalid schoolId" });
    }
    const year = await paymentYear(acYear);
    const q = {
      schoolId, acYear: year._id,
      status: { $in: ["ISSUED", "PARTIAL"] },
      balance: { $gt: 0 },
    };

    // Pending links can predate year filtering. Do not rely on the old batch header.
    const lockedInvoiceIds = await PaymentBatchItem.distinct("invoiceId", {
      schoolId, status: "PENDING_APPROVAL",
    });
    if (lockedInvoiceIds.length) q._id = { $nin: lockedInvoiceIds };

    const invoicesRaw = await FeeInvoice.find(q)
      .select("invoiceNo schoolId studentId userId acYear courseId courseNamesText total paidTotal balance status createdAt source")
      .sort({ createdAt: -1 })
      .populate({ path: "userId", select: "name email" })
      .populate({ path: "studentId", select: "rollNumber feesPaid" })
      .populate({ path: "courseId", select: "name years type" })
      .populate({ path: "acYear", select: "acYear" })
      .lean();

    const invoices = invoicesRaw.map((inv) => {
      const isAdmission = String(inv.source || "") === "ADMISSION";
      const isFeesPaid = Number(inv.studentId?.feesPaid || 0) === 1;

      if (isAdmission && !isFeesPaid && inv.studentId) {
        return {
          ...inv,
          studentId: {
            ...inv.studentId,
            rollNumber: "-",
          },
        };
      }

      return inv;
    });

    return res.status(200).json({ success: true, invoices });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({
      success: false,
      ...(e.code === "BATCH_YEAR_MISMATCH" ? { code: e.code } : {}),
      error: e.message || "server error",
    });
  }
};

export const createPaymentBatch = async (req, res) => {
  const session = await mongoose.startSession();
  console.log("createPaymentBatch - called");

  try {
    const {
      schoolId,
      acYear: requestedYear,
      mode = "bank",
      referenceNo = "",

      paidDate,
      remarks = "",
      items,
    } = req.body || {};

    if (typeof schoolId !== "string" || !isObjectId(schoolId)) {
      return res.status(400).json({ success: false, error: "Invalid schoolId" });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: "items required",
      });
    }

    const checked = await checkProof(req);
    if (checked.replay) {
      return res.status(200).json({success:true, replay:true,
        batchId:checked.replay._id,batchNo:checked.replay.batchNo});
    }
    // Older clients without a year may submit only invoices from the unique active year.
    // An explicitly supplied blank, unknown or malformed year never falls back.
    const year = requestedYear === undefined
      ? (await resolveAcademicYearSelection()).active
      : await paymentYear(requestedYear);
    const batchAcYear = year._id;

    const paidDateObj = paidDate ? new Date(paidDate) : new Date();
    if (Number.isNaN(paidDateObj.getTime())) {
      return res.status(400).json({
        success: false,
        error: "Invalid paidDate",
      });
    }

    let totalAmount = 0;
    const invoiceIds = [];
    const normalizedItems = [];
    const seenInvoiceIds = new Set();

    for (const it of items) {
      if (!it || typeof it !== "object") {
        return res.status(400).json({ success: false, error: "Invalid invoice item" });
      }
      if (it.acYear !== undefined) {
        const claimedYear = it.acYear?._id ?? it.acYear;
        if (typeof claimedYear !== "string" || claimedYear.toLowerCase() !== String(batchAcYear)) throw yearMismatch();
      }

      const invoiceId = it.invoiceId;
      const studentId =
        it.studentId?._id || it.studentId || null;

      if (!isObjectId(invoiceId) || !isObjectId(studentId)) {
        return res.status(400).json({
          success: false,
          error: "Invalid invoiceId/studentId in items",
        });
      }

      if (seenInvoiceIds.has(String(invoiceId))) {
        return res.status(400).json({
          success: false,
          error: `Duplicate invoice in items: ${invoiceId}`,
        });
      }
      seenInvoiceIds.add(String(invoiceId));

      const amt = Number(it.amount);
      if (!Number.isFinite(amt) || amt <= 0) {
        return res.status(400).json({
          success: false,
          error: "Invalid amount in items",
        });
      }

      const allocations = Array.isArray(it.allocations) ? it.allocations : [];
      if (allocations.length > 0) {
        const sumAlloc = allocations.reduce(
          (s, a) => s + Number(a?.amount || 0),
          0
        );

        if (Math.round(sumAlloc * 100) !== Math.round(amt * 100)) {
          return res.status(400).json({
            success: false,
            error: `Allocations must sum to amount for invoice ${invoiceId}`,
          });
        }
      }

      totalAmount += amt;
      invoiceIds.push(invoiceId);
      normalizedItems.push({
        invoiceId,
        studentId,
        amount: amt,
        allocations,
      });
    }

    const invoices = await FeeInvoice.find({ _id: { $in: invoiceIds } })
      .select("_id schoolId acYear studentId balance status courseNamesText")
      .lean();

    const invMap = new Map(invoices.map((x) => [String(x._id), x]));

    for (const it of normalizedItems) {
      const inv = invMap.get(String(it.invoiceId));

      if (!inv) {
        return res.status(400).json({
          success: false,
          error: `Invoice not found: ${it.invoiceId}`,
        });
      }

      if (String(inv.schoolId) !== String(schoolId)) {
        return res.status(400).json({
          success: false,
          error: "All invoices must belong to the same school",
        });
      }

      if (String(inv.acYear) !== String(batchAcYear)) throw yearMismatch();

      if (inv.status === "CANCELLED") {
        return res.status(400).json({
          success: false,
          error: `Invoice cancelled: ${inv._id}`,
        });
      }

      if (Number(inv.balance) <= 0) {
        return res.status(400).json({
          success: false,
          error: `Invoice already paid: ${inv._id}`,
        });
      }

      if (Number(it.amount) > Number(inv.balance)) {
        return res.status(400).json({
          success: false,
          error: `Amount exceeds invoice balance: ${inv._id}`,
        });
      }

      if (String(inv.studentId) !== String(it.studentId)) {
        return res.status(400).json({
          success: false,
          error: `Student mismatch for invoice: ${inv._id}`,
        });
      }

    }

    let batchDoc;

    await session.withTransaction(async () => {
      // Recheck on each transaction attempt, before numbering or binding the proof.
      const yearFilter = { _id: batchAcYear, acYear: year.acYear };
      if (requestedYear === undefined) yearFilter.active = "Active";
      if (!(await AcademicYear.exists(yearFilter).session(session))) throw yearMismatch();
      const currentInvoices = await lockBillingInvoices(invoiceIds, session);
      const currentMap = new Map(currentInvoices.map((invoice) => [String(invoice._id), invoice]));
      const pending = await PaymentBatchItem.exists({ invoiceId: { $in: invoiceIds }, status: "PENDING_APPROVAL" }).session(session);
      if (pending) failBilling("BILL_BUSY");
      for (const item of normalizedItems) {
        const invoice = currentMap.get(String(item.invoiceId));
        if (!invoice || String(invoice.schoolId) !== String(schoolId) || String(invoice.studentId) !== String(item.studentId)) failBilling("BILL_REVIEW");
        if (String(invoice.acYear) !== String(batchAcYear)) throw yearMismatch();
        if (!["ISSUED", "PARTIAL"].includes(invoice.status) || Number(item.amount) > Number(invoice.balance) || Number(invoice.balance) <= 0) failBilling("BILL_STALE");
        item.allocations = invoicePaymentAllocations(invoice, item.amount, item.allocations);
      }
      const batchNo = await getNextNumber({
        name: "Batch",
        prefix: "BAT",
        pad: 9,
        session,
      });

      const created = await PaymentBatch.create(
        [
          {
            batchNo,
            schoolId,
            acYear: batchAcYear,
            totalAmount,
            itemCount: normalizedItems.length,
            mode,
            referenceNo: referenceNo.trim(),

            proofDriveFileId: checked.proof.fileId,
            proofDriveViewUrl: checked.proof.viewUrl,
            proofDriveDownloadUrl: checked.proof.downloadUrl,
            proofFileName: checked.proof.fileName,
            proofDigest: checked.digest,
            paidDate: paidDateObj,
            status: "PENDING_APPROVAL",
            createdBy: req.user._id,
            remarks: String(remarks || "").trim(),
          },
        ],
        { session }
      );

      batchDoc = created[0];
      await bindProof(checked,batchDoc._id,session);

      const itemDocs = normalizedItems.map((it) => ({
        batchId: batchDoc._id,
        schoolId,
        acYear: batchAcYear,
        invoiceId: it.invoiceId,
        studentId: it.studentId,
        amount: it.amount,
        allocations: it.allocations,
        status: "PENDING_APPROVAL",
      }));

      await PaymentBatchItem.insertMany(itemDocs, { session });
    });

    return res.status(200).json({
      success: true,
      batchId: batchDoc._id,
      batchNo: batchDoc.batchNo,
      message: "Batch submitted to HQ for approval",
    });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({
      success: false,
      ...(e.code === "BATCH_YEAR_MISMATCH" ? { code: e.code } : {}),
      error: e.message || "server error",
    });
  } finally {
    await session.endSession();
  }
};

// School dashboard
export const schoolFeesDashboard = async (req, res) => {
  try {
    const { schoolId, acYear } = req.query;
    if (!schoolId || !acYear) {
      return res.status(400).json({ success: false, error: "schoolId/acYear required" });
    }

    const invAgg = await FeeInvoice.aggregate([
      {
        $match: {
          schoolId: new mongoose.Types.ObjectId(schoolId),
          acYear: new mongoose.Types.ObjectId(acYear),
          status: { $ne: "CANCELLED" },
        },
      },
      {
        $group: {
          _id: null,
          totalBilled: { $sum: "$total" },
          totalPaid: { $sum: "$paidTotal" },
          totalBalance: { $sum: "$balance" },
          dueCount: { $sum: { $cond: [{ $gt: ["$balance", 0] }, 1, 0] } },
        },
      },
    ]);

    const pendingBatchesCount = await PaymentBatch.countDocuments({
      schoolId,
      acYear,
      status: "PENDING_APPROVAL",
    });

    const s = invAgg[0] || { totalBilled: 0, totalPaid: 0, totalBalance: 0, dueCount: 0 };

    return res.status(200).json({
      success: true,
      dashboard: {
        totalBilled: s.totalBilled,
        totalPaid: s.totalPaid,
        totalBalance: s.totalBalance,
        dueCount: s.dueCount,
        pendingBatchesCount,
      },
    });
  } catch (e) {
    console.log(e);
    return res.status(500).json({ success: false, error: "school dashboard error" });
  }
};

// feesController.js (method)
export const listBatchesSentToHQForSchool = async (req, res) => {
  try {
    console.log("Called - listBatchesSentToHQForSchool")
    const role = req.user?.role;
    const { schoolId, acYear, status } = req.params;

    if (!mongoose.Types.ObjectId.isValid(acYear)) {
      return res.status(400).json({ success: false, error: "Invalid acYear" });
    }

    const q = {};
    const isHQ = ["superadmin", "hqadmin", "accountant"].includes(role);

    if (isHQ) {
      if (schoolId && schoolId !== "ALL") {
        if (!mongoose.Types.ObjectId.isValid(schoolId)) {
          return res.status(400).json({ success: false, error: "Invalid schoolId" });
        }
        q.schoolId = schoolId;
      }
    } else {
      if (!mongoose.Types.ObjectId.isValid(schoolId)) {
        return res.status(400).json({ success: false, error: "Invalid schoolId" });
      }
      q.schoolId = schoolId;
    }

    if (status && status !== "ALL") {
      q.status = status;
    } else {
      q.status = { $in: ["PENDING_APPROVAL", "APPROVED", "REJECTED"] };
    }

    const responseScope = {
      academicYearScope: "INVOICE_ITEMS",
      selectedAcademicYearId: String(acYear),
    };
    const matchingBatchIds = await findAcademicYearBatchIds({
      FeeInvoice, PaymentBatchItem, acYear, schoolId: q.schoolId,
    });
    if (!matchingBatchIds.length) {
      return res.status(200).json({ success: true, ...responseScope, batches: [] });
    }
    q._id = { $in: matchingBatchIds };

    const batches = await PaymentBatch.find(q)
      .select(
        // ✅ added proofDrive* fields
        "batchNo receiptNumber schoolId acYear totalAmount itemCount mode referenceNo " +
        "proofUrl proofDriveFileId proofDriveViewUrl proofDriveDownloadUrl proofFileName " +
        "paidDate status createdBy approvedBy approvedAt rejectedReason createdAt"
      )
      .sort({ createdAt: -1 })
      .populate({
        path: "schoolId",
        select: "code nameEnglish address districtStateId",
        populate: { path: "districtStateId", select: "district state" },
      })
      .lean();

    if (!batches.length) {
      return res.status(200).json({ success: true, ...responseScope, batches: [] });
    }

    const batchIds = batches.map((b) => b._id);

    const items = await PaymentBatchItem.find({ batchId: { $in: batchIds } })
      .select("batchId acYear invoiceId studentId amount status error createdAt")
      .populate({ path: "acYear", select: "acYear" })
      .populate({
        path: "studentId",
        select: "rollNumber feesPaid userId",
        populate: { path: "userId", select: "name" },
      })
      .populate({
        path: "invoiceId",
        select: "invoiceNo total paidTotal balance acYear status courseId courseNamesText source",
        populate: [
          { path: "courseId", select: "name type" },
          { path: "acYear", select: "acYear" },
        ],
      })
      .sort({ createdAt: -1 })
      .lean();

    const normalizedItems = items.map((it) => {
      const feesPaid = Number(it?.studentId?.feesPaid || 0);

      return {
        ...it,
        studentId: it?.studentId
          ? {
            ...it.studentId,
            rollNumber: feesPaid === 0 ? "-" : it.studentId.rollNumber,
          }
          : it.studentId,
      };
    });

    const result = scopeBatchesToAcademicYear(batches, normalizedItems, acYear);
    return res.status(200).json({ success: true, ...responseScope, batches: result });
  } catch (e) {
    console.log(e);
    return res.status(e.status || 500).json({ success: false, error: e.message || "server error" });
  }
};
