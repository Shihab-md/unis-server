import express from "express";
import authMiddleware from "../middleware/authMiddlware.js";
import { legacyUpload } from "../services/paymentProof.js";
import { requireSuperAdmin, requireAccountsRole } from "../middleware/authorizationMiddleware.js";
import { auditMutation } from "../middleware/auditMiddleware.js";
import { requirePermission } from "../middleware/permissionMiddleware.js";
import { PERMISSIONS } from "../config/permissionCatalog.js";

import {
  getAuthUrl,
  callback,
  status,
  disconnect,
  upload,
} from "../controllers/googleDriveController.js";

const router = express.Router();

router.get("/auth-url", authMiddleware, requireSuperAdmin, getAuthUrl);
router.get("/callback", callback);
router.get("/status", authMiddleware, requireSuperAdmin, status);
router.delete("/disconnect", authMiddleware, auditMutation({ action: "GOOGLE_DRIVE_DISCONNECT", resourceType: "Integration" }), requireSuperAdmin, disconnect);

router.post(
  "/upload-proof",
  authMiddleware,
  requirePermission(PERMISSIONS.ACCOUNTS_PAYMENT_BATCH_SUBMIT, "You do not have permission to upload payment-batch proof."),
  requireAccountsRole,
  upload.single("file"),
  legacyUpload
);

export default router;