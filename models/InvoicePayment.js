import mongoose from "mongoose";
const { Schema } = mongoose;
// One immutable payment event per applied batch item. _id is that item's id,
// making transaction retries idempotent without rewriting older receipts.
const schema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  invoiceId: { type: Schema.Types.ObjectId, ref: "FeeInvoice", required: true, index: true },
  batchId: { type: Schema.Types.ObjectId, ref: "PaymentBatch", required: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
  studentId: { type: Schema.Types.ObjectId, ref: "Student", required: true },
  schoolId: { type: Schema.Types.ObjectId, ref: "School", required: true },
  academicId: { type: Schema.Types.ObjectId, ref: "Academic", required: true },
  acYear: { type: Schema.Types.ObjectId, ref: "AcademicYear", required: true, index: true },
  type: { type: String, default: "fees" }, paid: { type: Number, required: true, min: 0 },
  paidDate: { type: Date, required: true, index: true }, receiptNumber: { type: String, required: true },
}, { timestamps: true });
export default mongoose.model("InvoicePayment", schema);
