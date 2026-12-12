export class InvoiceBillingError extends Error {
  constructor(code, status = 409) { super(code); this.code = code; this.status = status; }
}
export const failBilling = (code, status) => { throw new InvoiceBillingError(code, status); };
export const billingId = (value) => String(value?._id ?? value ?? "");
export function invoicePaise(value) {
  const n = Number(value ?? 0), paise = Math.round(n * 100);
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(paise)) failBilling("BILL_REVIEW");
  return paise;
}
export const sumInvoicePaise = (rows, key) => rows.reduce((sum, row) => sum + invoicePaise(row[key]), 0);
// Validate against the locked invoice before accepting or applying a payment.
// Work in paise so allocations cannot silently overpay or underpay a receipt.
export function invoicePaymentAllocations(invoice, amount, requested = []) {
  const total = invoicePaise(invoice.total), paid = invoicePaise(invoice.paidTotal);
  const balance = invoicePaise(invoice.balance), payment = invoicePaise(amount);
  const heads = new Map();
  let itemTotal = 0, itemPaid = 0;
  for (const item of invoice.items || []) {
    const net = invoicePaise(item.netAmount), settled = invoicePaise(item.paidAmount);
    if (!item.headCode || heads.has(item.headCode) || settled > net) failBilling("BILL_REVIEW");
    heads.set(item.headCode, net - settled); itemTotal += net; itemPaid += settled;
  }
  if (!heads.size || itemTotal !== total || itemPaid !== paid || total - paid !== balance) failBilling("BILL_REVIEW");
  if (!payment || payment > balance) failBilling("BILL_STALE");
  const allocations = [], used = new Set();
  let remaining = payment;
  if (requested.length) {
    for (const allocation of requested) {
      const code = String(allocation?.headCode || ""), value = invoicePaise(allocation?.amount);
      if (!heads.has(code) || used.has(code) || !value || value > heads.get(code)) failBilling("BILL_STALE");
      used.add(code); remaining -= value; allocations.push({ headCode: code, amount: value / 100 });
    }
  } else {
    for (const [code, due] of heads) {
      const value = Math.min(due, remaining);
      if (value > 0) allocations.push({ headCode: code, amount: value / 100 });
      remaining -= value;
    }
  }
  if (remaining !== 0) failBilling("BILL_STALE");
  return allocations;
}
export function isHostelFeeHead(head = {}) {
  if (String(head.billingCategory || "").toUpperCase() === "HOSTEL") return true;
  const code = String(head.headCode || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  if (/(^|_)HOSTEL($|_)/.test(code) || /^HOSTEL(FEES?|CHARGES?)$/.test(code)) return true;
  const label = String(head.headName || "").normalize("NFKC");
  return /\bhostel\b/i.test(label) || /விடுதி|ہاسٹل|نزل الطلاب|السكن الطلابي|ഹോസ്റ്റൽ|ಹಾಸ್ಟೆಲ್|వసతి గృహం|హాస్టల్/.test(label);
}
export function cancellationBlockReason(invoice, items = [], batches = new Map()) {
  if (invoice.status === "CANCELLED") return "BILL_CANCELLED";
  if (["PAID", "PARTIAL"].includes(invoice.status) || invoicePaise(invoice.paidTotal) > 0 ||
    (invoice.items || []).some((item) => invoicePaise(item.paidAmount) > 0) || items.some((item) => item.status === "APPLIED")) return "BILL_PAID";
  if (invoice.status !== "ISSUED" || !invoice.academicId || !invoice.userId || invoicePaise(invoice.balance) !== invoicePaise(invoice.total)) return "BILL_REVIEW";
  if (invoicePaise(invoice.total) > 0) invoicePaymentAllocations(invoice, invoice.total);
  for (const item of items) {
    const batch = batches.get(billingId(item.batchId));
    if (!batch) return "BILL_REVIEW";
    if (item.status === "PENDING_APPROVAL" || ["PENDING_APPROVAL", "APPROVED"].includes(batch.status)) return "BILL_BUSY";
    if (batch.receiptNumber || !["REJECTED", "CANCELLED"].includes(batch.status)) return "BILL_REVIEW";
  }
  return "";
}
