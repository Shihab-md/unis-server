import mongoose from "mongoose";
import { documentFileSchema } from "./FormsDocument.js";
const { Schema } = mongoose;
const schema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true, ref: "User", index: true },
  documentId: { type: Schema.Types.ObjectId, ref: "FormsDocument", default: null }, slot: { type: String, enum: ["original", "preview"], required: true },
  state: { type: String, enum: ["UPLOADING", "UPLOADED", "CONSUMED"], default: "UPLOADING" },
  metadata: { originalFileName: String, fileSize: Number, fileKind: String, mimeType: String, driveFileName: String },
  completedFile: { type: documentFileSchema, default: null }, sessionUrl: { type: String, required: true, select: false },
  uploadNonce: { type: String, required: true, select: false }, driveFolderId: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true }, publishedRevision: { type: Number },
}, { timestamps: true });
schema.index({ userId: 1, state: 1, expiresAt: 1 });
export default mongoose.model("FormsDocumentUpload", schema);
