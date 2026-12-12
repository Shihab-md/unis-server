import mongoose from "mongoose";
import { Schema } from "mongoose";

const accountSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  acYear: { type: Schema.Types.ObjectId, ref: "AcademicYear", required: true, index: true },
  academicId: { type: Schema.Types.ObjectId, ref: "Academic", index: true },

  receiptNumber: { type: String, required: true },
  type: { type: String, enum: ["fees", "salary", "bonus", "travel", "hostel", ""], },
  fees: { type: Number },
  paid: { type: Number },
  invoicePaymentTracked: { type: Number, default: 0 },
  paidDate: { type: Date },
  balance: { type: Number },
  remarks: { type: String },

  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

accountSchema.index({ userId: 1, acYear: 1, academicId: 1 });
accountSchema.index({ paidDate: 1 });
accountSchema.index({ acYear: 1, paidDate: 1 });

const Account = mongoose.model("Account", accountSchema);
export default Account;