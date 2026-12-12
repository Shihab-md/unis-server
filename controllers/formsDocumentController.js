import crypto from "node:crypto";
import mongoose from "mongoose";
import FormsDocument, { DOCUMENT_ROLES } from "../models/FormsDocument.js";
import FormsDocumentUpload from "../models/FormsDocumentUpload.js";
import AuditLog from "../models/AuditLog.js";
import { getAccessContext } from "../middleware/authorizationMiddleware.js";
import { getRequestPermissions } from "../services/permissionService.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";
import { FormsDocumentError, failDocument, documentId, cleanDocumentText, DOCUMENT_TYPES, DOCUMENT_LANGUAGES, DOCUMENT_MAX_BYTES, DOCUMENT_CHUNK_BYTES, validateDocumentUpload, safeDocumentDownloadName } from "../utils/formsDocumentPolicy.js";
import { createFormsDocumentResumableSession, uploadFormsDocumentResumableChunk, verifyCompletedFormsDocumentUpload, getFormsDocumentDownloadRange } from "../services/formsDocumentDriveService.js";

const managerRoles = new Set(["superadmin", "hqadmin"]);
const knownRoles = new Set(["superadmin", ...DOCUMENT_ROLES]);
const roleOf = (req) => String(req.user?.role || "").toLowerCase();
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
let store;
const initializeStore = () => {
  if (!store) store = (async () => { await FormsDocument.createCollection(); await FormsDocument.createIndexes(); await FormsDocumentUpload.createCollection(); await AuditLog.createCollection(); })().catch((error) => { store = null; throw error; });
  return store;
};
const wrap = (action) => async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try { const result = await action(req, res); if (!res.headersSent) return res.json({ success: true, ...result }); }
  catch (error) {
    if (res.headersSent) return res.end();
    const known = error instanceof FormsDocumentError;
    if (!known) console.error("[forms-documents]", { code: error?.code, name: error?.name });
    return res.status(known ? error.status : 503).json({ success: false, code: known ? error.code : "FD_STORAGE", error: known ? error.code : "FD_STORAGE" });
  }
};
export async function formsAccess(req, res, next) {
  try {
    const role = roleOf(req), [access, permissions] = await Promise.all([getAccessContext(req.user), getRequestPermissions(req)]);
    if (!knownRoles.has(role) || !access.isActive || !permissions.includes(PERMISSIONS.FORMS_DOCUMENT_VIEW)) failDocument("FD_FORBIDDEN", 403);
    req.formsAccess = { role, manage: managerRoles.has(role) && access.isHQ && permissions.includes(PERMISSIONS.FORMS_DOCUMENT_MANAGE), download: permissions.includes(PERMISSIONS.FORMS_DOCUMENT_DOWNLOAD) };
    return next();
  } catch (error) {
    const known = error instanceof FormsDocumentError, code = known ? error.code : "FD_STORAGE";
    return res.status(known ? error.status : 503).json({ success: false, code, error: code });
  }
}
export const requireFormsManage = (req, res, next) => req.formsAccess?.manage ? next() : res.status(403).json({ success: false, code: "FD_FORBIDDEN", error: "FD_FORBIDDEN" });
export const requireFormsDownload = (req, res, next) => req.formsAccess?.download ? next() : res.status(403).json({ success: false, code: "FD_FORBIDDEN", error: "FD_FORBIDDEN" });
const visibility = (req) => req.formsAccess.manage ? {} : { status: "Active", visibleRoles: req.formsAccess.role };
const publicFile = (file) => file ? { originalFileName: file.originalFileName, fileKind: file.fileKind, fileSize: file.fileSize, mimeType: file.mimeType } : null;
const publicDocument = (doc, req) => ({ _id: String(doc._id), title: doc.title, description: doc.description, language: doc.language, status: doc.status,
  revision: doc.revision || 0, original: publicFile(doc.original), preview: publicFile(doc.preview), createdAt: doc.createdAt, updatedAt: doc.updatedAt,
  ...(req.formsAccess.manage ? { visibleRoles: doc.visibleRoles } : {}) });
async function findVisible(id, req) {
  if (!documentId(id)) failDocument("FD_INVALID");
  const doc = await FormsDocument.findOne({ _id: id, ...visibility(req) }).lean();
  if (!doc) failDocument("FD_NOT_FOUND", 404); return doc;
}
export const formsMeta = wrap(async (req) => ({ roles: DOCUMENT_ROLES, languages: DOCUMENT_LANGUAGES, fileTypes: Object.keys(DOCUMENT_TYPES), maxFileBytes: DOCUMENT_MAX_BYTES, chunkBytes: DOCUMENT_CHUNK_BYTES, access: req.formsAccess }));
export const listForms = wrap(async (req) => {
  const allowed = new Set(["search", "language", "fileKind", "status", "page", "limit"]);
  if (Object.keys(req.query).some((key) => !allowed.has(key))) failDocument("FD_INVALID");
  const { search = "", language = "", fileKind = "", status = "Active", page = "1", limit = "20" } = req.query;
  if ([search, language, fileKind, status, page, limit].some((value) => typeof value !== "string") || search.length > 100 || !/^[1-9]\d{0,5}$/.test(page) || !/^[1-9]\d?$/.test(limit) || Number(limit) > 50 || !["Active", "In-Active", "ALL"].includes(status) || (language && !DOCUMENT_LANGUAGES.includes(language)) || (fileKind && !["PDF", "IMAGE", "WORD", "EXCEL"].includes(fileKind))) failDocument("FD_INVALID");
  const match = { ...visibility(req) };
  if (req.formsAccess.manage && status !== "ALL") match.status = status;
  if (language) match.language = language;
  if (fileKind) match["original.fileKind"] = fileKind;
  if (search.trim()) { const re = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); match.$or = [{ title: re }, { description: re }, { "original.originalFileName": re }]; }
  const [rows, total] = await Promise.all([FormsDocument.find(match).sort({ createdAt: -1, _id: -1 }).skip((Number(page) - 1) * Number(limit)).limit(Number(limit)).lean(), FormsDocument.countDocuments(match)]);
  return { rows: rows.map((doc) => publicDocument(doc, req)), pagination: { page: Number(page), limit: Number(limit), total, pages: Math.max(1, Math.ceil(total / Number(limit))) } };
});
export const getForm = wrap(async (req) => ({ document: publicDocument(await findVisible(req.params.id, req), req) }));
export const startFormUpload = wrap(async (req) => {
  const { slot, documentId: targetId = null } = req.body || {};
  if (targetId !== null) await findVisible(targetId, req);
  const metadata = validateDocumentUpload(req.body || {});
  const session = await createFormsDocumentResumableSession(metadata);
  const uploaded = await FormsDocumentUpload.create({ userId: req.user._id, documentId: targetId, slot, metadata: { ...metadata, driveFileName: session.driveFileName }, sessionUrl: session.sessionUrl, uploadNonce: session.uploadNonce, driveFolderId: session.driveFolderId, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });
  return { uploadId: String(uploaded._id), chunkBytes: DOCUMENT_CHUNK_BYTES, expiresAt: uploaded.expiresAt };
});
export const formUploadChunk = wrap(async (req) => {
  const id = req.get("X-Forms-Upload-Id"); if (!documentId(id)) failDocument("FD_UPLOAD");
  const upload = await FormsDocumentUpload.findOne({ _id: id, userId: req.user._id }).select("+sessionUrl +uploadNonce +driveFolderId");
  if (!upload || upload.expiresAt <= new Date() || upload.state === "CONSUMED") failDocument("FD_UPLOAD", 409);
  if (upload.state === "UPLOADED") return { completed: true, nextOffset: upload.metadata.fileSize };
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.get("Content-Range") || "");
  if (!range || !Buffer.isBuffer(req.body)) failDocument("FD_UPLOAD");
  const [start, end, total] = range.slice(1).map(Number);
  if (![start, end, total].every(Number.isSafeInteger) || total !== upload.metadata.fileSize || start < 0 || start % (256 * 1024) !== 0 || end < start || end >= total || req.body.length !== end - start + 1 || req.body.length !== Math.min(DOCUMENT_CHUNK_BYTES, total - start)) failDocument("FD_UPLOAD");
  const result = await uploadFormsDocumentResumableChunk({ sessionUrl: upload.sessionUrl, mimeType: upload.metadata.mimeType, chunk: req.body, start, end, total });
  if (!result.completed) return { completed: false, nextOffset: result.nextOffset };
  const fileId = result.file?.id; if (!fileId) failDocument("FD_UPLOAD");
  const verified = await verifyCompletedFormsDocumentUpload({ fileId, expectedFileName: upload.metadata.driveFileName, expectedMimeType: upload.metadata.mimeType, expectedFileSize: total, expectedParentId: upload.driveFolderId, expectedUploadNonce: upload.uploadNonce });
  await FormsDocumentUpload.updateOne({ _id: upload._id, state: "UPLOADING" }, { $set: { completedFile: { ...verified, originalFileName: upload.metadata.originalFileName }, state: "UPLOADED" } });
  return { completed: true, nextOffset: total };
});
function fields(body) {
  const allowed = new Set(["title", "description", "language", "visibleRoles", "status", "requestKey", "expectedRevision", "originalUploadId", "previewUploadId"]);
  if (!body || typeof body !== "object" || Object.keys(body).some((key) => !allowed.has(key))) failDocument("FD_FIELDS");
  const title = cleanDocumentText(body.title, 160, true), description = cleanDocumentText(body.description ?? "", 3000);
  if (!DOCUMENT_LANGUAGES.includes(body.language) || !["Active", "In-Active"].includes(body.status) || !Array.isArray(body.visibleRoles) || !body.visibleRoles.length || body.visibleRoles.some((role) => !DOCUMENT_ROLES.includes(role))) failDocument("FD_FIELDS");
  if (typeof body.requestKey !== "string" || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(body.requestKey)) failDocument("FD_FIELDS");
  for (const key of ["originalUploadId", "previewUploadId"]) if (body[key] && !documentId(body[key])) failDocument("FD_UPLOAD");
  return { title, description, language: body.language, visibleRoles: [...new Set(body.visibleRoles)].sort(), status: body.status };
}
async function consumeUpload(id, slot, documentIdValue, req, session) {
  if (!id) return null;
  const uploaded = await FormsDocumentUpload.findOneAndUpdate({ _id: id, userId: req.user._id, state: "UPLOADED", slot,
    documentId: documentIdValue, expiresAt: { $gt: new Date() } }, { $set: { state: "CONSUMED" } }, { new: true, session });
  if (!uploaded?.completedFile) failDocument("FD_UPLOAD", 409);
  return uploaded.completedFile.toObject();
}
export const saveForm = wrap(async (req) => {
  const values = fields(req.body), id = req.params.id || null, body = req.body;
  if (id && (!documentId(id) || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)) failDocument("FD_STALE", 409);
  const fingerprint = hash({ ...values, id, expectedRevision: id ? body.expectedRevision : null, originalUploadId: body.originalUploadId || null, previewUploadId: body.previewUploadId || null });
  await initializeStore(); const session = await mongoose.startSession(); let result;
  try {
    await session.withTransaction(async () => {
      let doc = id ? await FormsDocument.findById(id).session(session) : await FormsDocument.findOne({ createdBy: req.user._id, createRequestKey: body.requestKey }).session(session);
      if (id && !doc) failDocument("FD_NOT_FOUND", 404);
      if ((!id && doc) || (id && doc.lastRequestKey === body.requestKey && String(doc.lastActorId) === String(req.user._id))) {
        if ((id ? doc.lastRequestHash : doc.createRequestHash) !== fingerprint) failDocument("FD_STALE", 409);
        result = publicDocument(doc, req); return;
      }
      if (id && Number(doc.revision || 0) !== body.expectedRevision) failDocument("FD_STALE", 409);
      const original = await consumeUpload(body.originalUploadId, "original", id, req, session) || doc?.original?.toObject();
      let preview = await consumeUpload(body.previewUploadId, "preview", id, req, session);
      if (!original) failDocument("FD_FILE");
      if (["WORD", "EXCEL"].includes(original.fileKind)) {
        // A replacement Office file needs a fresh PDF; never show an old preview.
        preview ||= body.originalUploadId ? null : doc?.preview?.toObject();
        if (!preview || preview.fileKind !== "PDF") failDocument("FD_PREVIEW");
      } else {
        if (body.previewUploadId) failDocument("FD_PREVIEW"); preview = null;
      }
      const now = new Date();
      if (!id) {
        [doc] = await FormsDocument.create([{ ...values, original, preview, createdBy: req.user._id, updatedBy: req.user._id,
          createRequestKey: body.requestKey, createRequestHash: fingerprint, revision: 0 }], { session });
      } else {
        Object.assign(doc, values, { original, preview, updatedBy: req.user._id, updatedAt: now, revision: Number(doc.revision || 0) + 1,
          lastRequestKey: body.requestKey, lastRequestHash: fingerprint, lastActorId: req.user._id });
        await doc.save({ session });
      }
      const publishedIds = [body.originalUploadId, body.previewUploadId].filter(Boolean);
      if (publishedIds.length) await FormsDocumentUpload.updateMany({ _id: { $in: publishedIds }, userId: req.user._id, state: "CONSUMED" }, { $set: { documentId: doc._id, publishedRevision: doc.revision || 0 } }, { session });
      await AuditLog.create([{ userId: req.user._id, role: roleOf(req), action: id ? "FORMS_DOCUMENT_UPDATE" : "FORMS_DOCUMENT_CREATE", resourceType: "FormsDocument", resourceId: String(doc._id), method: req.method, path: req.originalUrl, statusCode: 200, success: true, message: `${id ? "Updated" : "Created"} document: ${values.title}` }], { session });
      result = publicDocument(doc, req);
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
  } catch (error) {
    // A concurrent identical create can lose the unique-key race after commit.
    if (!id && error.code === 11000) {
      const prior = await FormsDocument.findOne({ createdBy: req.user._id, createRequestKey: body.requestKey }).lean();
      if (!prior || prior.createRequestHash !== fingerprint) throw error; result = publicDocument(prior, req);
    } else throw error;
  } finally { await session.endSession(); }
  return { document: result };
});
export const formContentChunk = (original) => wrap(async (req, res) => {
  const doc = await findVisible(req.params.id, req), file = original ? doc.original : doc.preview || doc.original;
  if (!original && !["PDF", "IMAGE"].includes(file?.fileKind)) failDocument("FD_PREVIEW");
  if (Object.keys(req.query).some((key) => !["start", "end", "revision"].includes(key)) || String(doc.revision || 0) !== req.query.revision) failDocument("FD_STALE", 409);
  const { start: rawStart, end: rawEnd } = req.query;
  if (typeof rawStart !== "string" || typeof rawEnd !== "string" || !/^\d+$/.test(rawStart) || !/^\d+$/.test(rawEnd)) failDocument("FD_INVALID");
  const start = Number(rawStart), end = Number(rawEnd);
  if (![start, end].every(Number.isSafeInteger) || start < 0 || end < start || end >= file.fileSize || end - start + 1 > DOCUMENT_CHUNK_BYTES) failDocument("FD_INVALID");
  const bytes = await getFormsDocumentDownloadRange({ fileId: file.driveFileId, start, end });
  if (bytes.length !== end - start + 1) failDocument("FD_STORAGE", 502);
  const name = safeDocumentDownloadName(file.originalFileName);
  res.setHeader("Content-Type", "application/octet-stream"); res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `attachment; filename="document"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16))}`);
  res.setHeader("Content-Range", `bytes ${start}-${end}/${file.fileSize}`);
  return res.status(206).send(bytes);
});
