import path from "node:path";
export class FormsDocumentError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
export const failDocument = (code, status) => { throw new FormsDocumentError(code, status); };
export const documentId = (value) => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
export const DOCUMENT_CHUNK_BYTES = 2 * 1024 * 1024;
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
export const DOCUMENT_LANGUAGES = ["en", "ta", "ur", "ar", "ml", "kn", "te", "MULTI", "OTHER"];
export const DOCUMENT_TYPES = {
  ".pdf": ["PDF", "application/pdf"], ".png": ["IMAGE", "image/png"], ".jpg": ["IMAGE", "image/jpeg"], ".jpeg": ["IMAGE", "image/jpeg"],
  ".doc": ["WORD", "application/msword"], ".docx": ["WORD", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".xls": ["EXCEL", "application/vnd.ms-excel"], ".xlsx": ["EXCEL", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
};
export function cleanDocumentText(value, max, required = false) {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || Buffer.from(value).toString("utf8") !== value) failDocument("FD_FIELDS");
  const text = value.trim(); if (required && !text) failDocument("FD_FIELDS"); return text;
}
export function validateDocumentSignature({ fileName, bytes }) {
  const ext = path.extname(fileName).toLowerCase(), config = DOCUMENT_TYPES[ext];
  if (!config) failDocument("FD_FILE");
  const b = Buffer.from(bytes || []);
  const valid = ext === ".pdf" ? b.subarray(0, 5).toString("ascii") === "%PDF-"
    : ext === ".png" ? b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : [".jpg", ".jpeg"].includes(ext) ? b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255
    : [".doc", ".xls"].includes(ext) ? b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([208,207,17,224,161,177,26,225]))
    : b.length >= 4 && b.subarray(0, 4).equals(Buffer.from([80,75,3,4]));
  if (!valid) failDocument("FD_FILE"); return config[0];
}
export function validateDocumentUpload({ fileName, mimeType, fileSize, signatureBase64, slot }) {
  const name = cleanDocumentText(fileName, 255, true);
  if (/[\\/]/.test(name)) failDocument("FD_FILE");
  const config = DOCUMENT_TYPES[path.extname(name).toLowerCase()];
  if (!config || !["original", "preview"].includes(slot) || (slot === "preview" && config[0] !== "PDF")) failDocument("FD_FILE");
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > DOCUMENT_MAX_BYTES) failDocument("FD_SIZE");
  if (!["", "application/octet-stream", config[1]].includes(String(mimeType || "").toLowerCase())) failDocument("FD_FILE");
  if (typeof signatureBase64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(signatureBase64) || signatureBase64.length > 128) failDocument("FD_FILE");
  validateDocumentSignature({ fileName: name, bytes: Buffer.from(signatureBase64, "base64") });
  return { originalFileName: name, fileSize, fileKind: config[0], mimeType: config[1] };
}
// Bound Drive names preserve multilingual text while removing header/path characters.
export function safeDocumentDownloadName(name) {
  return String(name || "document").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").slice(0, 255);
}
