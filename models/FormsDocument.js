import mongoose from "mongoose";
import { ROLE_DEFINITIONS } from "../config/permissionCatalog.js";
import { DOCUMENT_LANGUAGES } from "../utils/formsDocumentPolicy.js";
const { Schema } = mongoose;
export const DOCUMENT_ROLES = ROLE_DEFINITIONS.map((role) => role.key).filter((role) => role !== "superadmin");
export const documentFileSchema = new Schema({
  driveFileId: { type: String, required: true }, driveFileName: { type: String, required: true },
  originalFileName: { type: String, required: true }, mimeType: { type: String, required: true },
  fileKind: { type: String, enum: ["PDF", "IMAGE", "WORD", "EXCEL"], required: true },
  fileSize: { type: Number, required: true, min: 1 },
}, { _id: false });
const schema = new Schema({
  title: { type: String, required: true, maxlength: 160 }, description: { type: String, default: "", maxlength: 3000 },
  language: { type: String, enum: DOCUMENT_LANGUAGES, required: true },
  visibleRoles: [{ type: String, enum: DOCUMENT_ROLES }], status: { type: String, enum: ["Active", "In-Active"], default: "Active", index: true },
  original: { type: documentFileSchema, required: true }, preview: { type: documentFileSchema, default: null }, revision: { type: Number, default: 0 },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true }, updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  createRequestKey: { type: String, required: true }, createRequestHash: { type: String, required: true },
  lastRequestKey: String, lastRequestHash: String, lastActorId: Schema.Types.ObjectId,
}, { timestamps: true });
schema.index({ createdBy: 1, createRequestKey: 1 }, { unique: true });
schema.index({ visibleRoles: 1, status: 1, createdAt: -1 });
export default mongoose.model("FormsDocument", schema);
