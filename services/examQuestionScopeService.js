import mongoose from "mongoose";
import School from "../models/School.js";
import { getAccessContext } from "../middleware/authorizationMiddleware.js";
import { getNiswanSchoolFilter } from "../config/organizationPolicy.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";
import { getRequestPermissions, getRolePermissions } from "./permissionService.js";

const GLOBAL_READ = new Set(["superadmin", "hqadmin", "accountant", "hquser"]);
const GLOBAL_MANAGE = new Set(["superadmin", "hqadmin"]);
const VIEW_ROLES = new Set([...GLOBAL_READ, "supervisor", "admin"]);
const MANAGE_KEYS = [PERMISSIONS.EXAM_QUESTION_CREATE, PERMISSIONS.EXAM_QUESTION_EDIT, PERMISSIONS.EXAM_QUESTION_DELETE];
export const questionId = (value) => String(value?._id || value || "");
export const questionIds = (values = []) => [...new Set(values.map(questionId).filter(Boolean))];
export const sameQuestionIds = (a, b) => JSON.stringify(questionIds(a).sort()) === JSON.stringify(questionIds(b).sort());
export class QuestionAccessError extends Error {
  constructor(message, status = 403) { super(message); this.status = status; }
}
export const questionStatus = (paper, now = new Date()) => {
  if (paper.publicationStatus === "Draft") return "Draft";
  if (paper.publicationStatus === "Closed") return "Closed";
  if (paper.availableFrom && now < new Date(paper.availableFrom)) return "Scheduled";
  if (paper.availableUntil && now > new Date(paper.availableUntil)) return "Closed";
  return "Released";
};
export const hasQuestionPermission = (access, key) => access.permissions.has(key);

// Use the existing assignment resolver. Supervisor is deliberately not a global HQ role.
export const resolveQuestionAccess = async (req, { freshPermissions = false } = {}) => {
  const role = String(req.user?.role || "").trim().toLowerCase();
  const access = { role, userId: questionId(req.user?._id), canUse: false, scope: "NONE", isGlobalManager: false,
    permissions: new Set(), schools: [], activeSchools: [], schoolIds: new Set(), schoolId: null };
  if (!VIEW_ROLES.has(role)) return access;
  access.permissions = new Set(await (freshPermissions ? getRolePermissions(role) : getRequestPermissions(req)));
  if (!hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_VIEW)) return access;
  const context = await getAccessContext(req.user);
  if (!context.isActive) return access;
  if (GLOBAL_READ.has(role)) {
    if (!context.isHQ) return access;
    access.scope = "GLOBAL";
    access.isGlobalManager = GLOBAL_MANAGE.has(role);
    access.schools = await School.find(getNiswanSchoolFilter()).select("_id code nameEnglish active").sort({ code: 1 }).lean();
  } else {
    if (!["supervisor", "admin"].includes(role)) return access;
    access.scope = role === "supervisor" ? "SUPERVISOR" : "NISWAN";
    const ids = context.schoolIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    access.schools = ids.length ? await School.find({ _id: { $in: ids }, ...getNiswanSchoolFilter() })
      .select("_id code nameEnglish active").sort({ code: 1 }).lean() : [];
    if (role === "admin") {
      access.schools = access.schools.filter((school) => school.active === "Active");
      if (!access.schools.length) return access;
      access.schoolId = questionId(access.schools[0]);
    }
  }
  access.activeSchools = access.schools.filter((school) => school.active === "Active");
  access.schoolIds = new Set(access.schools.map(questionId));
  access.canUse = true;
  return access;
};
export const questionTargetSchools = (paper, access) => {
  if (paper.targetType === "ALL") return access.activeSchools;
  const ids = new Set(questionIds(paper.targetSchoolIds));
  return access.schools.filter((school) => ids.has(questionId(school)));
};
export const canManageQuestionScope = (paper, access) => {
  if (!access.canUse) return false;
  if (access.isGlobalManager) return true;
  if (access.scope !== "SUPERVISOR" || paper.targetType !== "SELECTED") return false;
  const targets = questionIds(paper.targetSchoolIds);
  return targets.length > 0 && targets.every((id) => access.schoolIds.has(id));
};
export const canPreviewQuestion = (paper, access) => canManageQuestionScope(paper, access) && (
  access.isGlobalManager || hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_EDIT) ||
  hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_DELETE) ||
  (hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_CREATE) && questionId(paper.createdBy) === access.userId)
);
export const canViewQuestion = (paper, access) => {
  if (!access.canUse) return false;
  if (access.isGlobalManager) return true;
  if (access.scope === "GLOBAL") return ["Published", "Closed"].includes(paper.publicationStatus);
  if (canPreviewQuestion(paper, access)) return true;
  return ["Published", "Closed"].includes(paper.publicationStatus) && questionTargetSchools(paper, access).length > 0;
};
export const questionListScope = (access) => {
  if (!access.canUse) return { _id: { $in: [] } };
  if (access.isGlobalManager) return {};
  const released = { publicationStatus: { $in: ["Published", "Closed"] } };
  if (access.scope === "GLOBAL") return released;
  if (!access.schoolIds.size) return { _id: { $in: [] } };
  const ids = [...access.schoolIds].map((id) => new mongoose.Types.ObjectId(id));
  const targets = [{ targetType: "SELECTED", targetSchoolIds: { $in: ids } }];
  if (access.activeSchools.length) targets.push({ targetType: "ALL" });
  const regular = { ...released, $or: targets };
  if (access.scope !== "SUPERVISOR" || !MANAGE_KEYS.some((key) => hasQuestionPermission(access, key))) return regular;
  const full = { targetType: "SELECTED", "targetSchoolIds.0": { $exists: true }, targetSchoolIds: { $not: { $elemMatch: { $nin: ids } } } };
  if (!hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_EDIT) && !hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_DELETE)) {
    full.createdBy = new mongoose.Types.ObjectId(access.userId);
  }
  return { $or: [regular, full] };
};
export const questionCanCreate = (access) => access.canUse && (access.isGlobalManager || access.scope === "SUPERVISOR") &&
  hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_CREATE) && (access.isGlobalManager || access.activeSchools.length > 0);
export const requireQuestionAction = (access, key, paper = null) => {
  if (!access.canUse || !hasQuestionPermission(access, key)) throw new QuestionAccessError("You do not have permission for this Question Paper action.");
  if (paper && !canViewQuestion(paper, access)) throw new QuestionAccessError("Question Paper not found.", 404);
  if (!(access.isGlobalManager || access.scope === "SUPERVISOR")) throw new QuestionAccessError("You do not have permission for this Question Paper action.");
  if (paper && !canManageQuestionScope(paper, access)) throw new QuestionAccessError("Shared Question Papers can only be changed by HQ.");
  if (!paper && key === PERMISSIONS.EXAM_QUESTION_CREATE && !questionCanCreate(access)) throw new QuestionAccessError("No active Niswans are assigned to you.");
};
export const validateQuestionTargets = (access, targetType, targets, existing = null) => {
  const ids = questionIds(targets);
  if (access.scope === "SUPERVISOR") {
    if (targetType !== "SELECTED" || !ids.length || !ids.every((id) => access.schoolIds.has(id))) {
      throw new QuestionAccessError("Muavin can target only assigned Niswans.");
    }
  }
  if (targetType === "SELECTED") {
    if (!ids.length) throw new QuestionAccessError("Please select at least one target Niswan.", 400);
    const historicalUnchanged = existing?.targetType === "SELECTED" && sameQuestionIds(existing.targetSchoolIds, ids);
    const allowed = new Set((historicalUnchanged ? access.schools : access.activeSchools).map(questionId));
    if (!ids.every((id) => allowed.has(id))) throw new QuestionAccessError("One or more selected Niswans are invalid or inactive.", 400);
  }
};
export const questionCapabilities = (paper, access, downloaded = false, now = new Date()) => {
  const manage = canManageQuestionScope(paper, access);
  const visible = canViewQuestion(paper, access);
  const canEdit = manage && hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_EDIT);
  return {
    canEdit,
    canDelete: manage && hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_DELETE) && !downloaded,
    canTrackDownloads: visible && (access.isGlobalManager || access.scope === "SUPERVISOR") && hasQuestionPermission(access, PERMISSIONS.EXAM_QUESTION_DOWNLOAD_TRACKING_VIEW),
    canPreviewBeforeRelease: canPreviewQuestion(paper, access),
    canDownload: visible && (canPreviewQuestion(paper, access) || (paper.publicationStatus === "Published" && questionStatus(paper, now) === "Released")),
    lockedAfterDownload: canEdit && downloaded,
    readOnlyShared: visible && access.scope === "SUPERVISOR" && !manage,
  };
};
