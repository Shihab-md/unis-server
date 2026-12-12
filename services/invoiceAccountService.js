import InvoicePayment from "../models/InvoicePayment.js";
import Academic from "../models/Academic.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Account from "../models/Account.js";
import { billingId, invoicePaise, sumInvoicePaise, failBilling } from "../utils/invoiceBillingPolicy.js";
import { getNextNumber } from "../controllers/commonController.js";

// Every participating writer acquires Academic then Invoice locks in the same
// order. The writes serialize cancellation with submission, approval and changes.
export async function lockBillingInvoices(ids, session, { requireAcademic = false, allowCancelled = false } = {}) {
  const unique = [...new Set(ids.map(billingId))].sort();
  const invoices = await FeeInvoice.find({ _id: { $in: unique } }).session(session).lean();
  if (invoices.length !== unique.length) failBilling("BILL_NOT_FOUND", 404);
  const academicIds = [...new Set(invoices.map((invoice) => billingId(invoice.academicId)).filter(Boolean))].sort();
  if (requireAcademic && invoices.some((invoice) => !invoice.academicId)) failBilling("BILL_REVIEW");
  for (const id of academicIds) {
    const locked = await Academic.updateOne({ _id: id }, { $inc: { billingRevision: 1 } }, { session });
    if (requireAcademic && locked.matchedCount !== 1) failBilling("BILL_REVIEW");
  }
  const locked = [];
  for (const id of unique) {
    const invoice = await FeeInvoice.findOneAndUpdate({ _id: id, ...(allowCancelled ? {} : { status: { $ne: "CANCELLED" } }) },
      { $inc: { billingRevision: 1 } }, { session, new: true });
    if (!invoice) failBilling("BILL_CANCELLED");
    locked.push(invoice);
  }
  return locked;
}

// Apply only this event's delta to an existing Account. This preserves legacy
// balances not represented by invoices; it never erases historical fees/payments.
// If no Account exists, derive one from all remaining active invoices.
export async function adjustInvoiceAccount({ invoice, feesDelta = 0, paidDelta = 0, session, dryRun = false, trackPayment = false }) {
  if (!invoice.userId || !invoice.acYear || !invoice.academicId) failBilling("BILL_REVIEW");
  const query = { userId: invoice.userId, acYear: invoice.acYear, academicId: invoice.academicId, type: "fees" };
  const accounts = await Account.find(query).limit(2).session(session);
  if (accounts.length > 1) failBilling("BILL_REVIEW");
  if (accounts.length) {
    const account = accounts[0], fees = invoicePaise(account.fees);
    const balance = account.balance == null ? null : invoicePaise(account.balance);
    const paid = account.paid == null ? balance == null ? 0 : fees - balance : invoicePaise(account.paid);
    const tracked = invoicePaise(account.invoicePaymentTracked);
    if (paid < 0 || tracked > paid || (balance != null && fees - paid !== balance)) failBilling("BILL_REVIEW");
    const nextFees = fees + feesDelta, nextPaid = paid + paidDelta;
    if (![nextFees, nextPaid].every(Number.isSafeInteger) || nextFees < 0 || nextPaid < 0 || nextPaid > nextFees) failBilling("BILL_REVIEW");
    if (dryRun) return null;
    account.fees = nextFees / 100; account.paid = nextPaid / 100; account.balance = (nextFees - nextPaid) / 100;
    if (trackPayment) account.invoicePaymentTracked = (tracked + paidDelta) / 100;
    account.updatedAt = new Date();
    await account.save({ session });
    return account;
  }
  const remaining = await FeeInvoice.find({ userId: invoice.userId, acYear: invoice.acYear, academicId: invoice.academicId, status: { $ne: "CANCELLED" } })
    .select("total paidTotal").session(session).lean();
  const fees = sumInvoicePaise(remaining, "total"), paid = sumInvoicePaise(remaining, "paidTotal") + (dryRun ? paidDelta : 0);
  if (paid > fees) failBilling("BILL_REVIEW");
  if (!fees && !paid) return null;
  if (dryRun) return null;
  const receiptNumber = await getNextNumber({ name: "Receipt", prefix: "RCPT", pad: 7, session });
  const [account] = await Account.create([{ ...query, receiptNumber, fees: fees / 100, paid: paid / 100, balance: (fees - paid) / 100,
    paidDate: null, invoicePaymentTracked: trackPayment ? paidDelta / 100 : 0, remarks: "Invoice fees due" }], { session });
  return account;
}

export async function recordInvoicePayment({ invoice, item, batch, paidDelta, session }) {
  if (paidDelta <= 0) failBilling("BILL_REVIEW");
  await InvoicePayment.create([{ _id: item._id, invoiceId: invoice._id, batchId: batch._id, userId: invoice.userId,
    studentId: invoice.studentId, schoolId: invoice.schoolId, academicId: invoice.academicId, acYear: invoice.acYear,
    type: "fees", paid: paidDelta / 100, paidDate: batch.paidDate || new Date(), receiptNumber: batch.receiptNumber }], { session });
}

let paymentStore;
export function ensureInvoicePaymentStore() {
  if (!paymentStore) paymentStore = (async () => { await InvoicePayment.createCollection(); await InvoicePayment.createIndexes(); })()
    .catch((error) => { paymentStore = null; throw error; });
  return paymentStore;
}
