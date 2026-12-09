import { invoiceCancellationMeta, listCancellationInvoices, cancellationInvoiceDetails, cancelInvoice } from "../services/invoiceCancellationService.js";
import { InvoiceBillingError } from "../utils/invoiceBillingPolicy.js";
export const requireInvoiceCancellationRole = (req, res, next) => ["superadmin", "hqadmin"].includes(String(req.user?.role || "").trim().toLowerCase())
  ? next() : res.status(403).json({ success: false, code: "BILL_FORBIDDEN", error: "BILL_FORBIDDEN" });
const handle = (fn) => async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try { return res.json({ success: true, ...await fn(req) }); }
  catch (error) {
    const known = error instanceof InvoiceBillingError;
    if (!known) console.error("[invoice-cancellation]", { code: error?.code, name: error?.name });
    return res.status(known ? error.status : 503).json({ success: false, code: known ? error.code : "BILL_UNAVAILABLE", error: known ? error.code : "BILL_UNAVAILABLE" });
  }
};
export const getInvoiceCancellationMeta = handle(() => invoiceCancellationMeta());
export const getCancellationInvoices = handle((req) => listCancellationInvoices(req.query));
export const getCancellationInvoice = handle((req) => cancellationInvoiceDetails(req.params.id).then((invoice) => ({ invoice })));
export const postCancelInvoice = handle(cancelInvoice);
