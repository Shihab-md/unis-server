import mongoose from "mongoose";
import AcademicYear from "../models/AcademicYear.js";
import Course from "../models/Course.js";
import ExamQuestionDownload from "../models/ExamQuestionDownload.js";
import ExamQuestionPaper from "../models/ExamQuestionPaper.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";
import {
  QuestionAccessError, resolveQuestionAccess, questionId, questionTargetSchools,
  canViewQuestion, canManageQuestionScope, questionListScope, questionCanCreate,
  questionCapabilities, requireQuestionAction, validateQuestionTargets, questionStatus,
} from "../services/examQuestionScopeService.js";
import {
  deleteQuestionPaperFromDrive, downloadQuestionPaperFromDrive, uploadQuestionPaperToDrive,
} from "../services/examQuestionDriveService.js";

const EXAM_TYPES = ["Quarterly", "Half Yearly", "Annual"];
const IST_OFFSET_MINUTES = 330;
const clean = (value) => value == null ? "" : String(value).trim();
const isObjectId = (value) => mongoose.Types.ObjectId.isValid(String(value || ""));
const originalPdfName = (file, body, fallback) => {
  const name = clean(typeof body?.originalFileName === "string" ? body.originalFileName : "") || clean(file?.originalname) || fallback || "question-paper.pdf";
  return Array.from(name.replace(/[\u0000-\u001f\u007f/\\]/g, "_")).slice(0, 255).join("");
};
const hasPdfSignature = (file) => Boolean(file?.buffer?.length >= 5 && file.buffer.subarray(0, 5).toString("ascii") === "%PDF-");
const requireView = (access) => {
  if (!access.canUse) throw new QuestionAccessError("You do not have permission to view Exam Question Papers.");
};
const requireVisible = (paper, access) => {
  if (!paper || !canViewQuestion(paper, access)) throw new QuestionAccessError("Question Paper not found.", 404);
};
const validPaperId = (value) => {
  if (!isObjectId(value)) throw new QuestionAccessError("Invalid Question Paper ID.", 400);
};
const fail = (res, error, fallback) => {
  console.error(fallback, error?.message || error);
  const status = error instanceof QuestionAccessError ? error.status
    : /Google Drive|invalid_grant/i.test(clean(error?.message)) ? 503 : 500;
  return res.status(status).json({ success: false, error: error instanceof QuestionAccessError ? error.message
    : status === 503 ? "Google Drive is not available. Please ask HQ to reconnect Google Drive." : fallback });
};

const normalizeExamType = (value) => {
  const v = clean(value).toLowerCase().replace(/[-_\s]+/g, "");
  if (v === "quarterly") return "Quarterly";
  if (v === "halfyearly") return "Half Yearly";
  if (v === "annual") return "Annual";
  return "";
};

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === "") return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return String(value).split(",").map((item) => item.trim()).filter(Boolean);
  }
};

const parseIstDateTime = (dateText, timeText) => {
  const date = clean(dateText);
  const time = clean(timeText);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) return null;
  const year = Number(dm[1]);
  const month = Number(dm[2]);
  const day = Number(dm[3]);
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0) - IST_OFFSET_MINUTES * 60 * 1000;
  const out = new Date(utcMs);
  if (Number.isNaN(out.getTime())) return null;
  const shifted = new Date(out.getTime() + IST_OFFSET_MINUTES * 60 * 1000);
  if (
    shifted.getUTCFullYear() !== year ||
    shifted.getUTCMonth() + 1 !== month ||
    shifted.getUTCDate() !== day ||
    shifted.getUTCHours() !== hour ||
    shifted.getUTCMinutes() !== minute
  ) return null;
  return out;
};

const formatIstParts = (dateValue) => {
  if (!dateValue) return { date: "", time: "" };
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  const shifted = new Date(d.getTime() + IST_OFFSET_MINUTES * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return {
    date: `${shifted.getUTCFullYear()}-${p(shifted.getUTCMonth() + 1)}-${p(shifted.getUTCDate())}`,
    time: `${p(shifted.getUTCHours())}:${p(shifted.getUTCMinutes())}`,
  };
};

const getCourseSubjects = (course = {}) => {
  const subjects = [];
  const courseCode = clean(course.code) || "SUB";
  for (let i = 1; i <= 10; i++) {
    const subjectName = clean(course[`subject${i}`]);
    if (!subjectName) continue;
    subjects.push({
      subjectNo: i,
      subjectCode: clean(course[`subject${i}Code`]) || `${courseCode}-${String(i).padStart(2, "0")}`,
      subjectName,
    });
  }
  return subjects;
};


const validateAndResolvePayload = async (body, { requireFile = false, file, existing = null, access } = {}) => {
  if (requireFile && !file) throw new QuestionAccessError("Question Paper PDF is required.", 400);
  if (file && !hasPdfSignature(file)) throw new QuestionAccessError("The uploaded file is not a valid PDF Question Paper.", 400);

  const academicYearId = clean(body.academicYearId);
  const courseId = clean(body.courseId);
  const studyingYear = Number(body.studyingYear || 0);
  const examType = normalizeExamType(body.examType);
  const subjectNo = Number(body.subjectNo || 0);
  const examDate = clean(body.examDate);
  const examStartTime = clean(body.examStartTime);
  const releaseDate = clean(body.releaseDate);
  const releaseTime = clean(body.releaseTime);
  const targetType = clean(body.targetType).toUpperCase() === "SELECTED" ? "SELECTED" : "ALL";
  // Create is always Published. Updates retain saved legacy settings; ignoring
  // removed client controls prevents an ordinary edit from publishing a draft
  // or reopening a closed paper. No bulk migration changes historical records.
  const publicationStatus = existing ? existing.publicationStatus : "Published";

  if (!isObjectId(academicYearId)) throw new QuestionAccessError("Please select a valid Academic Year.", 400);
  if (!isObjectId(courseId)) throw new QuestionAccessError("Please select a valid Course.", 400);
  if (!Number.isInteger(studyingYear) || studyingYear < 1) throw new QuestionAccessError("Please select a valid Year of Study.", 400);
  if (!examType) throw new QuestionAccessError("Please select a valid Exam Type.", 400);
  if (!Number.isInteger(subjectNo) || subjectNo < 1 || subjectNo > 10) throw new QuestionAccessError("Please select a valid Subject.", 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(examDate)) throw new QuestionAccessError("Exam Date is required.", 400);
  if (!/^\d{2}:\d{2}$/.test(examStartTime)) throw new QuestionAccessError("Exam Start Time is required.", 400);

  const examStartsAt = parseIstDateTime(examDate, examStartTime);
  if (!examStartsAt) throw new QuestionAccessError("Exam Date/Time is invalid.", 400);
  const availableFrom = parseIstDateTime(releaseDate, releaseTime);
  if (!availableFrom) throw new QuestionAccessError("Release Date and Time are required.", 400);
  if (availableFrom > examStartsAt) throw new QuestionAccessError("Question Paper release time cannot be later than the Exam Start Time.", 400);
  const availableUntil = existing?.availableUntil || null;
  if (availableUntil) {
    if (availableUntil <= availableFrom) throw new QuestionAccessError("Close time must be later than the release time.", 400);
    if (availableUntil <= examStartsAt) throw new QuestionAccessError("Close time must be later than the Exam Start Time.", 400);
  }

  const [academicYear, course] = await Promise.all([
    AcademicYear.findById(academicYearId).select("_id acYear").lean(),
    Course.findById(courseId).lean(),
  ]);
  if (!academicYear) throw new QuestionAccessError("Academic Year not found.", 400);
  if (!course) throw new QuestionAccessError("Course not found.", 400);
  if (studyingYear > Number(course.years || 0)) {
    const sameHistoricalSlot = existing && String(existing.courseId) === String(courseId) && Number(existing.studyingYear) === studyingYear;
    if (!sameHistoricalSlot) throw new QuestionAccessError(`Year of Study cannot exceed ${course.years} year(s) for this Course.`, 400);
  }

  let subject = getCourseSubjects(course).find((item) => Number(item.subjectNo) === subjectNo);
  if (!subject && existing && String(existing.courseId) === String(courseId) && Number(existing.subjectNo) === subjectNo) {
    subject = { subjectNo, subjectCode: clean(existing.subjectCode), subjectName: clean(existing.subjectName) };
  }
  if (!subject) throw new QuestionAccessError("Selected Subject is not configured in the Course Master.", 400);

  let targetSchoolIds = [];
  if (targetType === "SELECTED") {
    const rawTargets = parseArray(body.targetSchoolIds).map(String);
    if (rawTargets.some((id) => !isObjectId(id))) throw new QuestionAccessError("Please select valid target Niswans.", 400);
    targetSchoolIds = [...new Set(rawTargets)];
    if (!targetSchoolIds.length) throw new QuestionAccessError("Please select at least one target Niswan.", 400);
  }

  validateQuestionTargets(access, targetType, targetSchoolIds, existing);
  return {
    academicYearId,
    acYear: academicYear.acYear,
    courseId,
    courseCode: clean(course.code),
    courseName: clean(course.name),
    studyingYear,
    examType,
    subjectNo,
    subjectCode: subject.subjectCode,
    subjectName: subject.subjectName,
    title: clean(body.title),
    examDate,
    examStartTime,
    availableFrom,
    availableUntil,
    timeZone: "Asia/Kolkata",
    targetType,
    targetSchoolIds,
    instructions: clean(body.instructions),
    publicationStatus,
  };
};

const sortedIds = (values = []) => [...new Set((values || []).map((id) => String(id?._id || id)))].sort();
const sameIdSet = (a = [], b = []) => JSON.stringify(sortedIds(a)) === JSON.stringify(sortedIds(b));
const sameInstant = (a, b) => {
  const ta = a ? new Date(a).getTime() : null;
  const tb = b ? new Date(b).getTime() : null;
  return ta === tb;
};


const serializePaper = (paper, access, { downloaded = false, statistics = null } = {}) => {
  const obj = typeof paper.toObject === "function" ? paper.toObject() : { ...paper };
  const safe = { ...obj };
  delete safe.driveFileId;
  delete safe.driveFolderPath;
  delete safe.accessRevision;
  const targets = questionTargetSchools(obj, access);
  const capabilities = questionCapabilities(obj, access, downloaded);
  safe.targetSchoolIds = access.scope === "NISWAN" ? [] : targets;
  return {
    ...safe,
    effectiveStatus: questionStatus(obj),
    releaseDate: formatIstParts(obj.availableFrom).date,
    releaseTime: formatIstParts(obj.availableFrom).time,
    closeDate: formatIstParts(obj.availableUntil).date,
    closeTime: formatIstParts(obj.availableUntil).time,
    targetCount: targets.length,
    access: capabilities,
    ...(capabilities.canTrackDownloads && statistics ? statistics : {}),
  };
};
const mayTrack = (access) => access.permissions.has(PERMISSIONS.EXAM_QUESTION_DOWNLOAD_TRACKING_VIEW) &&
  (access.isGlobalManager || access.scope === "SUPERVISOR");
const statsForPaper = async (paper, access) => {
  if (!mayTrack(access)) return null;
  const ids = questionTargetSchools(paper, access).map((school) => school._id);
  if (!ids.length) return { totalDownloads: 0, downloadedSchoolCount: 0 };
  const stats = await ExamQuestionDownload.aggregate([
    { $match: { questionPaperId: paper._id, schoolId: { $in: ids } } },
    { $group: { _id: "$schoolId", count: { $sum: 1 } } },
  ]);
  return { totalDownloads: stats.reduce((sum, row) => sum + row.count, 0), downloadedSchoolCount: stats.length };
};
const hasDownloads = async (id, session = null) => Boolean(await ExamQuestionDownload.exists({ questionPaperId: id }).session(session));
const assertDownloadLocks = (existing, payload, file, downloaded) => {
  if (!downloaded) return;
  const changed = String(existing.academicYearId) !== String(payload.academicYearId) ||
    String(existing.courseId) !== String(payload.courseId) || Number(existing.studyingYear) !== Number(payload.studyingYear) ||
    existing.examType !== payload.examType || Number(existing.subjectNo) !== Number(payload.subjectNo) ||
    clean(existing.examDate) !== clean(payload.examDate) || clean(existing.examStartTime) !== clean(payload.examStartTime) ||
    !sameInstant(existing.availableFrom, payload.availableFrom) || existing.targetType !== payload.targetType ||
    !sameIdSet(existing.targetSchoolIds, payload.targetSchoolIds);
  if (file || changed) throw new QuestionAccessError("This Question Paper has already been downloaded by a Niswan. PDF, exam details, release time and targets are locked. You may only update title/instructions.", 409);
};
// A download takes this same document write lock before recording its event.
// Drive I/O stays outside transactions; stale file uploads are discarded safely.
const withQuestionLock = async (id, action) => {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const paper = await ExamQuestionPaper.findOneAndUpdate({ _id: id }, { $inc: { accessRevision: 1 } }, { new: true, session });
      if (!paper) throw new QuestionAccessError("Question Paper not found.", 404);
      result = await action(paper, session);
    });
  } finally { await session.endSession(); }
  return result;
};
const assertCurrentRevision = (original, locked) => {
  if (Number(locked.accessRevision || 0) !== Number(original.accessRevision || 0) + 1) {
    throw new QuestionAccessError("Question Paper changed. Please refresh and try again.", 409);
  }
};
let downloadStore;
const ensureDownloadStore = () => {
  if (!downloadStore) downloadStore = ExamQuestionDownload.createCollection().catch((error) => {
    if (error?.code !== 48) { downloadStore = null; throw error; }
  });
  return downloadStore;
};
const assertFileAccess = (paper, access) => {
  requireView(access);
  requireVisible(paper, access);
  if (!questionCapabilities(paper, access).canDownload) {
    throw new QuestionAccessError("Question Paper is not available for download yet or is closed.");
  }
};

export const getExamQuestionOptions = async (req, res) => {
  try {
    const access = await resolveQuestionAccess(req); requireView(access);
    const [academicYears, courses] = await Promise.all([
      AcademicYear.find({}).select("_id acYear active").sort({ acYear: -1 }).lean(),
      Course.find({}).sort({ promotionOrder: 1, code: 1 }).lean(),
    ]);
    return res.json({ success: true,
      access: { role: access.role, scope: access.scope, canManage: access.isGlobalManager || access.scope === "SUPERVISOR",
        isGlobalManager: access.isGlobalManager, canTargetAll: access.isGlobalManager, canCreate: questionCanCreate(access),
        noAssignedNiswans: access.scope === "SUPERVISOR" && access.schoolIds.size === 0, schoolId: access.schoolId },
      examTypes: EXAM_TYPES, academicYears,
      courses: courses.map((course) => ({ _id: course._id, code: course.code, name: course.name, years: Number(course.years || 0), subjects: getCourseSubjects(course) })),
      schools: access.activeSchools, timeZone: "Asia/Kolkata", timeZoneLabel: "IST" });
  } catch (error) { return fail(res, error, "Unable to load Exam Question options."); }
};

export const listExamQuestions = async (req, res) => {
  try {
    const access = await resolveQuestionAccess(req); requireView(access);
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const filter = {};
    if (isObjectId(req.query.academicYearId)) filter.academicYearId = req.query.academicYearId;
    if (isObjectId(req.query.courseId)) filter.courseId = req.query.courseId;
    if (Number(req.query.studyingYear || 0) > 0) filter.studyingYear = Number(req.query.studyingYear);
    const examType = normalizeExamType(req.query.examType); if (examType) filter.examType = examType;
    if (["Draft", "Published", "Closed"].includes(clean(req.query.status))) filter.publicationStatus = clean(req.query.status);
    const search = clean(req.query.search);
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = ["subjectCode", "subjectName", "courseCode", "courseName", "title"].map((field) => ({ [field]: { $regex: escaped, $options: "i" } }));
    }
    const query = { $and: [filter, questionListScope(access)] };
    const [papers, total] = await Promise.all([
      ExamQuestionPaper.find(query).sort({ examDate: -1, examStartTime: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      ExamQuestionPaper.countDocuments(query),
    ]);
    const ids = papers.map((paper) => paper._id);
    const downloadedIds = ids.length && (access.isGlobalManager || access.scope === "SUPERVISOR")
      ? new Set((await ExamQuestionDownload.distinct("questionPaperId", { questionPaperId: { $in: ids } })).map(String)) : new Set();
    // No tracking aggregation or tracking counters in the response when that permission is off.
    let grouped = [];
    if (ids.length && mayTrack(access)) {
      grouped = await ExamQuestionDownload.aggregate([
        { $match: { questionPaperId: { $in: ids }, schoolId: { $in: access.schools.map((school) => school._id) } } },
        { $group: { _id: { paper: "$questionPaperId", school: "$schoolId" }, count: { $sum: 1 } } },
      ]);
    }
    const serialized = papers.map((paper) => {
      const targets = new Set(questionTargetSchools(paper, access).map(questionId));
      const rows = grouped.filter((row) => String(row._id.paper) === String(paper._id) && targets.has(String(row._id.school)));
      return serializePaper(paper, access, { downloaded: downloadedIds.has(String(paper._id)),
        statistics: mayTrack(access) ? { totalDownloads: rows.reduce((sum, row) => sum + row.count, 0), downloadedSchoolCount: rows.length } : null });
    });
    return res.json({ success: true, papers: serialized, page, limit, total });
  } catch (error) { return fail(res, error, "Unable to load Question Papers."); }
};

export const getExamQuestion = async (req, res) => {
  try {
    validPaperId(req.params.id);
    const access = await resolveQuestionAccess(req); requireView(access);
    const paper = await ExamQuestionPaper.findById(req.params.id).lean(); requireVisible(paper, access);
    return res.json({ success: true, paper: serializePaper(paper, access, {
      downloaded: canManageQuestionScope(paper, access) ? await hasDownloads(paper._id) : false,
      statistics: await statsForPaper(paper, access),
    }) });
  } catch (error) { return fail(res, error, "Unable to load Question Paper."); }
};

export const createExamQuestion = async (req, res) => {
  let uploaded = null, createAttempted = false;
  try {
    let access = await resolveQuestionAccess(req); requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_CREATE);
    const payload = await validateAndResolvePayload(req.body || {}, { requireFile: true, file: req.file, access });
    uploaded = await uploadQuestionPaperToDrive({ file: req.file, academicYear: payload.acYear, courseCode: payload.courseCode,
      studyingYear: payload.studyingYear, examType: payload.examType, subjectCode: payload.subjectCode, examDate: payload.examDate });
    // Assignment/permission changes during upload must be checked before creating the record.
    access = await resolveQuestionAccess(req, { freshPermissions: true }); requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_CREATE);
    validateQuestionTargets(access, payload.targetType, payload.targetSchoolIds);
    createAttempted = true;
    const paper = await ExamQuestionPaper.create({ ...payload, driveFileId: uploaded.fileId, driveFileName: uploaded.fileName,
      originalFileName: originalPdfName(req.file, req.body, uploaded.fileName), fileSize: uploaded.fileSize, mimeType: uploaded.mimeType,
      driveFolderPath: uploaded.folderPath, createdBy: req.user._id, updatedBy: req.user._id });
    return res.status(201).json({ success: true, message: "Question Paper saved successfully.", resourceId: paper._id, paper: serializePaper(paper, access, { statistics: { totalDownloads: 0, downloadedSchoolCount: 0 } }) });
  } catch (error) {
    // A lost DB acknowledgement can still mean a committed record. Never delete
    // its PDF on an uncertain write outcome. Definite pre-write denials are safe.
    if (uploaded?.fileId && (!createAttempted || error?.name === "ValidationError")) await deleteQuestionPaperFromDrive(uploaded.fileId).catch(() => null);
    return fail(res, error, "Unable to save Question Paper.");
  }
};

export const updateExamQuestion = async (req, res) => {
  let uploaded = null, committed = false, transactionAttempted = false;
  try {
    validPaperId(req.params.id);
    let access = await resolveQuestionAccess(req);
    const original = await ExamQuestionPaper.findById(req.params.id); requireVisible(original, access);
    requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_EDIT, original);
    const payload = await validateAndResolvePayload(req.body || {}, { file: req.file, existing: original, access });
    assertDownloadLocks(original, payload, req.file, await hasDownloads(original._id));
    if (req.file) uploaded = await uploadQuestionPaperToDrive({ file: req.file, academicYear: payload.acYear, courseCode: payload.courseCode,
      studyingYear: payload.studyingYear, examType: payload.examType, subjectCode: payload.subjectCode, examDate: payload.examDate });
    transactionAttempted = true;
    const result = await withQuestionLock(original._id, async (paper, session) => {
      assertCurrentRevision(original, paper);
      access = await resolveQuestionAccess(req, { freshPermissions: true });
      requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_EDIT, paper);
      validateQuestionTargets(access, payload.targetType, payload.targetSchoolIds, paper);
      const downloaded = await hasDownloads(paper._id, session);
      assertDownloadLocks(paper, payload, req.file, downloaded);
      const oldFileId = paper.driveFileId;
      Object.assign(paper, payload, { ...(uploaded ? { driveFileId: uploaded.fileId, driveFileName: uploaded.fileName,
        originalFileName: originalPdfName(req.file, req.body, uploaded.fileName), fileSize: uploaded.fileSize, mimeType: uploaded.mimeType, driveFolderPath: uploaded.folderPath } : {}), updatedBy: req.user._id });
      await paper.save({ session });
      return { paper: paper.toObject(), oldFileId, downloaded };
    });
    committed = true;
    if (uploaded?.fileId && result.oldFileId !== uploaded.fileId) await deleteQuestionPaperFromDrive(result.oldFileId).catch((error) => console.warn("Unable to delete replaced question PDF:", error?.message));
    return res.json({ success: true, message: "Question Paper updated successfully.", resourceId: result.paper._id,
      paper: serializePaper(result.paper, access, { downloaded: result.downloaded }) });
  } catch (error) {
    if (!committed && uploaded?.fileId && (!transactionAttempted || error instanceof QuestionAccessError || error?.name === "ValidationError")) {
      await deleteQuestionPaperFromDrive(uploaded.fileId).catch(() => null);
    }
    return fail(res, error, "Unable to update Question Paper.");
  }
};

export const deleteExamQuestion = async (req, res) => {
  try {
    validPaperId(req.params.id);
    let access = await resolveQuestionAccess(req);
    const original = await ExamQuestionPaper.findById(req.params.id); requireVisible(original, access);
    requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_DELETE, original);
    const deleted = await withQuestionLock(original._id, async (paper, session) => {
      assertCurrentRevision(original, paper);
      access = await resolveQuestionAccess(req, { freshPermissions: true }); requireQuestionAction(access, PERMISSIONS.EXAM_QUESTION_DELETE, paper);
      if (await hasDownloads(paper._id, session)) throw new QuestionAccessError("This Question Paper has already been downloaded and cannot be deleted.", 409);
      await ExamQuestionPaper.deleteOne({ _id: paper._id }).session(session);
      return { _id: paper._id, driveFileId: paper.driveFileId };
    });
    // No download history is deleted; a downloaded paper never reaches this point.
    await deleteQuestionPaperFromDrive(deleted.driveFileId).catch((error) => console.warn("Unable to delete question PDF:", error?.message));
    return res.json({ success: true, message: "Question Paper deleted successfully.", resourceId: deleted._id });
  } catch (error) { return fail(res, error, "Unable to delete Question Paper."); }
};

export const getExamQuestionFile = async (req, res) => {
  try {
    validPaperId(req.params.id);
    let access = await resolveQuestionAccess(req);
    const original = await ExamQuestionPaper.findById(req.params.id).lean(); assertFileAccess(original, access);
    const buffer = await downloadQuestionPaperFromDrive(original.driveFileId);
    let paper;
    if (access.scope === "NISWAN") {
      await ensureDownloadStore();
      paper = await withQuestionLock(original._id, async (locked, session) => {
        access = await resolveQuestionAccess(req, { freshPermissions: true }); assertFileAccess(locked, access);
        if (access.scope !== "NISWAN" || locked.driveFileId !== original.driveFileId) throw new QuestionAccessError("Question Paper changed. Please refresh and try again.", 409);
        await ExamQuestionDownload.create([{ questionPaperId: locked._id, schoolId: access.schoolId, userId: req.user._id,
          downloadedAt: new Date(), userAgent: clean(req.headers["user-agent"]).slice(0, 500) }], { session });
        return locked.toObject();
      });
    } else {
      access = await resolveQuestionAccess(req, { freshPermissions: true });
      paper = await ExamQuestionPaper.findById(original._id).lean(); assertFileAccess(paper, access);
      if (paper.driveFileId !== original.driveFileId) throw new QuestionAccessError("Question Paper changed. Please refresh and try again.", 409);
    }
    const mode = clean(req.query.mode).toLowerCase() === "inline" ? "inline" : "attachment";
    const safeName = clean(paper.originalFileName || paper.driveFileName || "question-paper.pdf").replace(/[\r\n"\\]/g, "_");
    res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Length", String(buffer.length));
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    const asciiName = safeName.replace(/[^\x20-\x7E]/g, "_");
    res.setHeader("Content-Disposition", `${mode}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    return res.status(200).send(buffer);
  } catch (error) { return fail(res, error, "Unable to download Question Paper."); }
};

export const getExamQuestionDownloads = async (req, res) => {
  try {
    validPaperId(req.params.id);
    const access = await resolveQuestionAccess(req); requireView(access);
    const paper = await ExamQuestionPaper.findById(req.params.id).lean(); requireVisible(paper, access);
    if (!questionCapabilities(paper, access).canTrackDownloads) throw new QuestionAccessError("You do not have permission to view Question Paper download tracking.");
    const targets = questionTargetSchools(paper, access);
    const rows = await ExamQuestionDownload.find({ questionPaperId: paper._id, schoolId: { $in: targets.map((school) => school._id) } })
      .select("schoolId userId downloadedAt").populate("schoolId", "code nameEnglish").populate("userId", "name role").sort({ downloadedAt: -1 }).lean();
    const firstBySchool = new Map();
    for (const row of [...rows].reverse()) {
      const id = questionId(row.schoolId); if (id && !firstBySchool.has(id)) firstBySchool.set(id, row);
    }
    const downloaded = new Set(rows.map((row) => questionId(row.schoolId)));
    return res.json({ success: true, summary: { targetCount: targets.length, downloadedSchoolCount: downloaded.size,
      pendingCount: targets.filter((school) => !downloaded.has(questionId(school))).length, totalDownloads: rows.length },
      downloads: rows, firstDownloadBySchool: [...firstBySchool.values()], pendingSchools: targets.filter((school) => !downloaded.has(questionId(school))) });
  } catch (error) { return fail(res, error, "Unable to load download tracking."); }
};
