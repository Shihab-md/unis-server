import { courseHistory, labelCertificate } from "../utils/pathwayDocuments.js";
async function pathwayHistory(course,studentId) {
  if (!course?.muallama?.destination && !course?.muallamaSource) return {};
  const rows=await Academic.find({studentId,courseId1:course._id}).populate("acYear","acYear").lean();
  return courseHistory(course,rows);
}
import multer from "multer";
import crypto from "crypto";
import Certificate from "../models/Certificate.js";
import School from "../models/School.js";
import Student from "../models/Student.js";
import Template from "../models/Template.js";
import FeeInvoice from "../models/FeeInvoice.js";
import Academic from "../models/Academic.js";
import Numbering from "../models/Numbering.js";
import { createCanvas, registerFont } from "canvas";

import { google } from "googleapis";
import { Readable } from "stream";
import IntegrationCredential from "../models/IntegrationCredential.js";
import { decryptText } from "../utils/cryptoHelper.js";
import { assertDriveFileWithinEnvironmentRoot, ensureEnvironmentDriveFolderPath } from "../services/driveFolderService.js";

import * as fs from "fs";
import * as path from "path";
import getRedis from "../db/redis.js";
import { getNiswanSchoolFilter } from "../config/organizationPolicy.js";

import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";

const upload = multer({});

// ---------------- Google Drive helpers (Certificates) ----------------
const buildGoogleOauthFingerprint = () => {
  const raw = [
    process.env.GOOGLE_CLIENT_ID || "",
    process.env.GOOGLE_CLIENT_SECRET || "",
    process.env.GOOGLE_REDIRECT_URI || "",
  ].join("|");

  return crypto.createHash("sha256").update(raw).digest("hex");
};

const looksLikeRefreshToken = (token) => {
  if (!token || typeof token !== "string") return false;
  const t = token.trim();
  return t.length > 20 && !t.includes(" ") && !t.includes("\n");
};

const maskToken = (token) => {
  if (!token) return "EMPTY";
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
};

const markDriveExpired = async (message = "invalid_grant") => {
  try {
    await IntegrationCredential.updateOne(
      { key: "google_drive" },
      {
        $set: {
          status: "EXPIRED",
          lastError: message,
          updatedAt: new Date(),
        },
      }
    );
  } catch (e) {
    console.log("markDriveExpired error:", e?.message || e);
  }
};

const buildDriveClient = async () => {
  try {
    const cred = await IntegrationCredential.findOne({ key: "google_drive" }).lean();

    if (!cred?.refreshTokenEnc) {
      throw new Error("Google Drive not connected");
    }

    const expectedFingerprint = buildGoogleOauthFingerprint();

    if (cred?.oauthFingerprint && cred.oauthFingerprint !== expectedFingerprint) {
      throw new Error("Google OAuth configuration changed. Please reconnect Google Drive.");
    }

    const refreshToken = decryptText(cred.refreshTokenEnc);

    if (!looksLikeRefreshToken(refreshToken)) {
      console.log("Invalid decrypted refresh token:", maskToken(refreshToken));
      throw new Error("Stored Google Drive token is invalid. Please reconnect Google Drive.");
    }

    const oAuth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI
    );

    oAuth2Client.setCredentials({ refresh_token: refreshToken });

    // Force validate refresh token now
    await oAuth2Client.getAccessToken();

    await IntegrationCredential.updateOne(
      { key: "google_drive" },
      {
        $set: {
          status: "ACTIVE",
          lastError: "",
          lastValidatedAt: new Date(),
          updatedAt: new Date(),
        },
      }
    );

    const drive = google.drive({ version: "v3", auth: oAuth2Client });
    return { drive };
  } catch (error) {
    console.log("buildDriveClient error:", error?.response?.data || error?.message || error);

    if (
      error?.response?.data?.error === "invalid_grant" ||
      String(error?.message || "").includes("invalid_grant")
    ) {
      await markDriveExpired("invalid_grant");
      throw new Error("Google Drive connection expired. Please reconnect Google Drive.");
    }

    throw error;
  }
};

const runWithDriveRetry = async (fn) => {
  try {
    const { drive } = await buildDriveClient();
    return await fn(drive);
  } catch (error) {
    const msg = String(error?.message || "");

    const shouldNotRetry =
      msg.includes("reconnect Google Drive") ||
      msg.includes("OAuth configuration changed") ||
      msg.includes("Stored Google Drive token is invalid");

    if (shouldNotRetry) {
      throw error;
    }

    console.log("Retrying Drive operation once...");
    const { drive } = await buildDriveClient();
    return await fn(drive);
  }
};

const sanitizeDriveFolderName = (value, fallback = "Course") => {
  const cleaned = String(value || "")
    .trim()
    .replace(/[<>:"/\\|?*\x00-]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[-.\s]+|[-.\s]+$/g, "");

  return (cleaned || fallback).slice(0, 160);
};

const getCertificateCourseFolderName = (course) => {
  const code = String(course?.code || "").trim();
  const name = String(course?.name || "").trim();
  const fallback = course?._id ? `Course_${course._id}` : "Course";

  return sanitizeDriveFolderName(
    `${code}${code && name ? " - " : ""}${name}`.trim(),
    fallback
  );
};

const drivePreviewUrl = (fileId) => `https://drive.google.com/uc?export=view&id=${fileId}`;
const driveDownloadUrl = (fileId) => `https://drive.google.com/uc?export=download&id=${fileId}`;

const pad2 = (n) => String(n).padStart(2, "0");
const formatTs = (d = new Date()) => {
  const DD = pad2(d.getDate());
  const MM = pad2(d.getMonth() + 1);
  const YYYY = d.getFullYear();
  const HH = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${DD}${MM}${YYYY}${HH}${mm}${ss}`;
};

const buildTimestampedName = (originalName = "file.pdf") => {
  const dot = originalName.lastIndexOf(".");
  const base = dot > 0 ? originalName.slice(0, dot) : originalName;
  const ext = dot > 0 ? originalName.slice(dot) : ".pdf";
  const safeBase = base
    .replace(/[^\w\-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${safeBase || "file"}_${formatTs()}${ext}`;
};

const uploadBufferToDrive = async (drive, folderId, fileName, buffer, mimeType) => {
  const stream = Readable.from(buffer);

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [folderId] },
    media: { mimeType, body: stream },
    fields: "id,name,webViewLink",
  });

  const fileId = res.data.id;

  await drive.permissions.create({
    fileId,
    requestBody: { type: "anyone", role: "reader" },
  });

  return {
    fileId,
    fileName: res.data.name,
    viewUrl: res.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
    previewUrl: drivePreviewUrl(fileId),
    downloadUrl: driveDownloadUrl(fileId),
  };
};

// ---------------- Common helpers ----------------
const fetchBinary = async (url) => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch binary: ${url}, status: ${response.status}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
};

// Certificate number logic.
const padSerialNumber = (value, length = 6) => {
  return String(value || 0).padStart(length, "0");
};

const getCertificateTempType = (courseName = "") => {
  const name = String(courseName || "").trim();

  if (name.includes("Fundamentals Of Food")
    || name.includes("Psychology And Health")
    || name.includes("Human Resource")) {
    return 4;
  }

  if (name.includes("Muballiga")) {
    return 3;
  }

  if (name.includes("Muallama")) {
    return 2;
  }

  return 1;
};

const getCertificateNumberMeta = (tempType) => {
  const type = Number(tempType);

  if (type === 4) {
    return { name: "IHS", prefix: "IHS" };
  }

  if (type === 3) {
    return { name: "Muballiga", prefix: "MB" };
  }

  if (type === 2) {
    return { name: "Muallama", prefix: "MA" };
  }

  return { name: "Makthab", prefix: "MK" };
};

const getNextCertificateNumber = async (tempType) => {
  const { name, prefix } = getCertificateNumberMeta(tempType);
  const currentYear = new Date().getFullYear();

  const numbering = await Numbering.findOneAndUpdate(
    { name },
    {
      $inc: { currentNumber: 1 },
      $set: { updatedAt: new Date() },
      $setOnInsert: {
        name,
        createAt: new Date(),
      },
    },
    {
      new: true,
      upsert: true,
    }
  );

  if (!numbering) {
    throw new Error(`Unable to generate certificate number for ${name}.`);
  }

  return `${prefix}${currentYear}${padSerialNumber(numbering.currentNumber, 6)}`;
};

// ---------------- Font cache for complex-script overlay only ----------------
const registeredFontFamilies = new Set();

const ensureFontRegistered = async ({ url, fileName, family }) => {
  if (registeredFontFamilies.has(family)) return;

  const tempDir = path.join(process.cwd(), "tmp_fonts");
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  const tempFontPath = path.join(tempDir, fileName);

  if (!fs.existsSync(tempFontPath)) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const fontBuffer = Buffer.from(arrayBuffer);
    fs.writeFileSync(tempFontPath, fontBuffer);
  }

  registerFont(tempFontPath, { family });
  registeredFontFamilies.add(family);
};

const prepareCanvasFonts = async () => {
  try {
    await ensureFontRegistered({
      url: "https://www.unis.org.in/arialbd.ttf",
      fileName: "Arial-Bold.ttf",
      family: "Arial-Bold",
    });

    await ensureFontRegistered({
      url: "https://www.unis.org.in/Nirmalab.ttc",
      fileName: "Nirmalab.ttc",
      family: "Nirmalab",
    });

    await ensureFontRegistered({
      url: "https://www.unis.org.in/Amiri-Bold.ttf",
      fileName: "Amiri-Bold.ttf",
      family: "Amiri Bold",
    });
  } catch (error) {
    throw new Error("Font setting Error. " + error.toString());
  }
};

const formatArabicForCanvas = (text = "") => {
  const str = String(text).trim();
  return `\u202B${str}\u202C`;
};

const fixArabicBrackets = (text = "") => {
  return String(text)
    .replace(/\(/g, "﴿")
    .replace(/\)/g, "﴾");
};

const prepareArabicText = (text = "") => {
  return formatArabicForCanvas(fixArabicBrackets(text));
};

const getCertificateHeaderPositions = (tempType, hasNative) => {
  const isMakthab = Number(tempType) === 1;

  if (isMakthab) {
    return hasNative
      ? { arabic: 122, native: 147, english: 164, address: 179 }
      : { arabic: 115, english: 143, address: 160 };
  }

  return hasNative
    ? { arabic: 95, native: 119, english: 135, address: 150 }
    : { arabic: 100, english: 128, address: 145 };
};

// Only Arabic/native complex text is rendered as high-resolution overlay.
// English/body text will be drawn directly on PDF as vector text.
const buildCertificateComplexHeaderOverlayPng = async ({
  width,
  height,
  school,
  tempType,
  scale = 5,
}) => {
  const canvas = createCanvas(width * scale, height * scale);
  const ctx = canvas.getContext("2d");

  ctx.scale(scale, scale);
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.textBaseline = "alphabetic";

  const centerX = width / 2;

  const nameArabic = school?.nameArabic ? String(school.nameArabic) : "";
  const nameNative = school?.nameNative ? String(school.nameNative) : "";
  const hasNative = Boolean(nameNative);

  const positions = getCertificateHeaderPositions(tempType, hasNative);

  const drawCenteredText = ({
    text,
    y,
    size,
    fontFamily,
    color,
    repeat = 1,
    weight = "",
    transform = (value) => value,
  }) => {
    if (!text) return;

    const finalText = transform(text);
    ctx.font = `${weight ? `${weight} ` : ""}${size}px ${fontFamily}`;
    ctx.fillStyle = color;
    ctx.textAlign = "center";

    for (let i = 0; i < repeat; i += 1) {
      ctx.fillText(finalText, centerX, y);
    }
  };

  const drawArabic = (text, y, size) => {
    drawCenteredText({
      text,
      y,
      size,
      fontFamily: "Amiri Bold",
      color: "rgb(14, 84, 49)",
      transform: prepareArabicText,
    });
  };

  const drawNative = (text, y, size) => {
    if (!text) return;

    const finalText = String(text);
    ctx.font = `${size}px Nirmalab`;
    ctx.fillStyle = "rgb(161, 14, 94)";
    ctx.textAlign = "center";

    const offsets = [
      [0, 0],
      [-0.4, 0],
      [0.4, 0],
      [0, -0.25],
      [0, 0.25],
    ];

    offsets.forEach(([dx, dy]) => {
      ctx.fillText(finalText, centerX + dx, y + dy);
    });
  };

  if (nameArabic) {
    drawArabic(nameArabic, positions.arabic, hasNative ? 19 : 21);
  }

  if (hasNative) {
    drawNative(nameNative, positions.native, Number(tempType) === 1 ? 12 : 13);
  }

  return canvas.toBuffer("image/png");
};

// ---------------- Direct PDF text helpers ----------------
const PDF_COLOR_GREEN = rgb(14 / 255, 84 / 255, 49 / 255);
const PDF_COLOR_MAGENTA = rgb(161 / 255, 14 / 255, 94 / 255);
const PDF_COLOR_DARK_BLUE = rgb(4 / 255, 25 / 255, 93 / 255);
const PDF_COLOR_BODY_BLUE = rgb(14 / 255, 56 / 255, 194 / 255);

const fitPdfFontSize = (font, text, startSize, maxWidth, minSize = 8) => {
  const value = String(text || "");
  let size = startSize;

  while (size > minSize) {
    const width = font.widthOfTextAtSize(value, size);
    if (width <= maxWidth) break;
    size -= 0.5;
  }

  return size;
};

const isMakthabLevelCourse = (courseName = "") => {
  return /^Makthab_Level[123]$/i.test(String(courseName || "").trim());
};

// Canvas used top-left with alphabetic baseline.
// This helper converts the same visual Y into PDF coordinate space.
const pdfYFromCanvasBaseline = (pageHeight, yFromTop, fontSize) => {
  return pageHeight - yFromTop - fontSize * 0.22;
};

const drawPdfText = ({
  page,
  text,
  x,
  yFromTop,
  size,
  font,
  color,
  align = "left",
  maxWidth,
}) => {
  const value = String(text || "").trim();
  if (!value) return;

  const finalSize = maxWidth
    ? fitPdfFontSize(font, value, size, maxWidth, 8)
    : size;

  const textWidth = font.widthOfTextAtSize(value, finalSize);

  let drawX = x;
  if (align === "center") drawX = x - textWidth / 2;
  if (align === "right") drawX = x - textWidth;

  const drawY = pdfYFromCanvasBaseline(page.getHeight(), yFromTop, finalSize);

  page.drawText(value, {
    x: drawX,
    y: drawY,
    size: finalSize,
    font,
    color,
  });

  return finalSize;
};

const drawCertificateVectorTexts = async ({
  outputPdf,
  page,
  school,
  student,
  startYear,
  endYear,
  certificateNum,
  issueDateText,
  tempType,
  grade,
}) => {
  const helveticaBold = await outputPdf.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = page.getWidth();
  const centerX = pageWidth / 2;

  // ---------- Header English / address ----------
  const nameEnglish = school?.nameEnglish
    ? String(school.nameEnglish).toUpperCase()
    : "";

  const addressLine = [
    school?.address,
    school?.city,
    school?.districtStateId?.district,
    school?.districtStateId?.state,
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(", ");

  const hasNative = Boolean(String(school?.nameNative || "").trim());
  const positions = getCertificateHeaderPositions(tempType, hasNative);
  const isMakthab = Number(tempType) === 1;

  if (nameEnglish) {
    if (hasNative) {
      drawPdfText({
        page,
        text: nameEnglish,
        x: centerX,
        yFromTop: positions.english,
        size: isMakthab ? 11.5 : 12,
        font: helveticaBold,
        color: PDF_COLOR_GREEN,
        align: "center",
        maxWidth: pageWidth * 0.86,
      });
    } else {
      drawPdfText({
        page,
        text: nameEnglish,
        x: centerX,
        yFromTop: positions.english,
        size: 15,
        font: helveticaBold,
        color: PDF_COLOR_MAGENTA,
        align: "center",
        maxWidth: pageWidth * 0.78,
      });
    }
  }

  if (addressLine) {
    drawPdfText({
      page,
      text: addressLine,
      x: centerX,
      yFromTop: positions.address,
      size: hasNative ? 9 : 10,
      font: helveticaBold,
      color: PDF_COLOR_DARK_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.84,
    });
  }

  // ---------- Body ----------
  const name = student?.userId?.name ? String(student.userId.name).toUpperCase() : "";
  const rollNumber = student?.rollNumber ? String(student.rollNumber).toUpperCase() : "";
  const fatherName = student?.fatherName
    ? String(student.fatherName).toUpperCase()
    : student?.motherName
      ? String(student.motherName).toUpperCase()
      : student?.guardianName
        ? String(student.guardianName).toUpperCase()
        : "";

  if (tempType == 3) {
    // Muballiga
    drawPdfText({
      page,
      text: name,
      x: centerX - 20,
      yFromTop: 360.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.55,
    });

    drawPdfText({
      page,
      text: fatherName,
      x: centerX - 70,
      yFromTop: 381.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.45,
    });

    drawPdfText({
      page,
      text: rollNumber,
      x: 477,
      yFromTop: 361,
      size: 12,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 104,
    });

    drawPdfText({
      page,
      text: grade,
      x: 221,
      yFromTop: 403.5,
      size: 12,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 60,
    });

    drawPdfText({
      page,
      text: `JUNE-${startYear}`,
      x: 329,
      yFromTop: 401.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 80,
    });

    drawPdfText({
      page,
      text: `APRIL-${endYear}`,
      x: 419,
      yFromTop: 401.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 90,
    });

    drawPdfText({
      page,
      text: String(certificateNum),
      x: 105,
      yFromTop: 622,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 80,
    });

    drawPdfText({
      page,
      text: issueDateText,
      x: 105,
      yFromTop: 635,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 90,
    });
  } else if (tempType == 2) {
    // Muallama
    drawPdfText({
      page,
      text: name,
      x: centerX - 20,
      yFromTop: 359.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.55,
    });

    drawPdfText({
      page,
      text: fatherName,
      x: centerX - 70,
      yFromTop: 380.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.45,
    });

    drawPdfText({
      page,
      text: rollNumber,
      x: 477,
      yFromTop: 360.5,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 104,
    });

    drawPdfText({
      page,
      text: grade,
      x: 221,
      yFromTop: 401,
      size: 12,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 60,
    });

    drawPdfText({
      page,
      text: `JUNE-${startYear}`,
      x: 329,
      yFromTop: 401,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 80,
    });

    drawPdfText({
      page,
      text: `APRIL-${endYear}`,
      x: 419,
      yFromTop: 401,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 90,
    });

    drawPdfText({
      page,
      text: String(certificateNum),
      x: 105,
      yFromTop: 622.25,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 80,
    });

    drawPdfText({
      page,
      text: issueDateText,
      x: 105,
      yFromTop: 635.25,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 90,
    });
  } else {
    // Makthab
    drawPdfText({
      page,
      text: name,
      x: centerX - 15,
      yFromTop: 384,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.58,
    });

    drawPdfText({
      page,
      text: fatherName,
      x: centerX - 45,
      yFromTop: 405,
      size: 11,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      align: "center",
      maxWidth: pageWidth * 0.48,
    });

    drawPdfText({
      page,
      text: rollNumber,
      x: 480,
      yFromTop: 384.5,
      size: 10.5,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 100,
    });

    drawPdfText({
      page,
      text: grade,
      x: 540,
      yFromTop: 424,
      size: 12,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 40,
    });

    drawPdfText({
      page,
      text: String(endYear),
      x: 255,
      yFromTop: 447.5,
      size: 12,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 60,
    });

    drawPdfText({
      page,
      text: String(certificateNum),
      x: 111,
      yFromTop: 613.5,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 80,
    });

    drawPdfText({
      page,
      text: issueDateText,
      x: 111,
      yFromTop: 626.5,
      size: 10,
      font: helveticaBold,
      color: PDF_COLOR_BODY_BLUE,
      maxWidth: 90,
    });
  }
};

// IMPORTANT:
// Replace only these coordinates with your measured values.
const SPECIAL_CERTIFICATE_LAYOUT = {
  studentName: {
    x: 400,
    yFromTop: 273,
    size: 11,
    align: "center",
    maxWidth: 320,
  },
  fatherOrGuardianName: {
    x: 340,
    yFromTop: 298,
    size: 11,
    align: "center",
    maxWidth: 280,
  },
  rollNumber: {
    x: 660,
    yFromTop: 273,
    size: 11,
    align: "left",
    maxWidth: 100,
  },
  certificateNum: {
    x: 170,
    yFromTop: 416,
    size: 10,
    align: "left",
    maxWidth: 90,
  },
  issueDate: {
    x: 170,
    yFromTop: 430,
    size: 10,
    align: "left",
    maxWidth: 90,
  },
};

const drawSpecialCertificateVectorTexts = async ({
  outputPdf,
  page,
  student,
  certificateNum,
  issueDateText,
}) => {
  const helveticaBold = await outputPdf.embedFont(StandardFonts.HelveticaBold);

  const name = student?.userId?.name ? String(student.userId.name).toUpperCase() : "";
  const rollNumber = student?.rollNumber ? String(student.rollNumber).toUpperCase() : "";
  const fatherOrGuardianName = student?.fatherName
    ? String(student.fatherName).toUpperCase()
    : student?.guardianName
      ? String(student.guardianName).toUpperCase()
      : student?.motherName
        ? String(student.motherName).toUpperCase()
        : "";

  drawPdfText({
    page,
    text: name,
    x: SPECIAL_CERTIFICATE_LAYOUT.studentName.x,
    yFromTop: SPECIAL_CERTIFICATE_LAYOUT.studentName.yFromTop,
    size: SPECIAL_CERTIFICATE_LAYOUT.studentName.size,
    font: helveticaBold,
    color: PDF_COLOR_BODY_BLUE,
    align: SPECIAL_CERTIFICATE_LAYOUT.studentName.align,
    maxWidth: SPECIAL_CERTIFICATE_LAYOUT.studentName.maxWidth,
  });

  drawPdfText({
    page,
    text: fatherOrGuardianName,
    x: SPECIAL_CERTIFICATE_LAYOUT.fatherOrGuardianName.x,
    yFromTop: SPECIAL_CERTIFICATE_LAYOUT.fatherOrGuardianName.yFromTop,
    size: SPECIAL_CERTIFICATE_LAYOUT.fatherOrGuardianName.size,
    font: helveticaBold,
    color: PDF_COLOR_BODY_BLUE,
    align: SPECIAL_CERTIFICATE_LAYOUT.fatherOrGuardianName.align,
    maxWidth: SPECIAL_CERTIFICATE_LAYOUT.fatherOrGuardianName.maxWidth,
  });

  drawPdfText({
    page,
    text: rollNumber,
    x: SPECIAL_CERTIFICATE_LAYOUT.rollNumber.x,
    yFromTop: SPECIAL_CERTIFICATE_LAYOUT.rollNumber.yFromTop,
    size: SPECIAL_CERTIFICATE_LAYOUT.rollNumber.size,
    font: helveticaBold,
    color: PDF_COLOR_BODY_BLUE,
    align: SPECIAL_CERTIFICATE_LAYOUT.rollNumber.align,
    maxWidth: SPECIAL_CERTIFICATE_LAYOUT.rollNumber.maxWidth,
  });

  drawPdfText({
    page,
    text: String(certificateNum),
    x: SPECIAL_CERTIFICATE_LAYOUT.certificateNum.x,
    yFromTop: SPECIAL_CERTIFICATE_LAYOUT.certificateNum.yFromTop,
    size: SPECIAL_CERTIFICATE_LAYOUT.certificateNum.size,
    font: helveticaBold,
    color: PDF_COLOR_BODY_BLUE,
    align: SPECIAL_CERTIFICATE_LAYOUT.certificateNum.align,
    maxWidth: SPECIAL_CERTIFICATE_LAYOUT.certificateNum.maxWidth,
  });

  drawPdfText({
    page,
    text: issueDateText,
    x: SPECIAL_CERTIFICATE_LAYOUT.issueDate.x,
    yFromTop: SPECIAL_CERTIFICATE_LAYOUT.issueDate.yFromTop,
    size: SPECIAL_CERTIFICATE_LAYOUT.issueDate.size,
    font: helveticaBold,
    color: PDF_COLOR_BODY_BLUE,
    align: SPECIAL_CERTIFICATE_LAYOUT.issueDate.align,
    maxWidth: SPECIAL_CERTIFICATE_LAYOUT.issueDate.maxWidth,
  });
};

const buildSpecialCertificatePdfBuffer = async ({
  template,
  student,
  certificateNum,
  issueDateText,
}) => {
  const templatePdf = await loadTemplatePdf(template.template);
  const outputPdf = await PDFDocument.create();

  const [basePage] = await outputPdf.copyPages(templatePdf, [0]);
  outputPdf.addPage(basePage);

  const page = outputPdf.getPage(0);

  await drawSpecialCertificateVectorTexts({
    outputPdf,
    page,
    student,
    certificateNum,
    issueDateText,
  });

  return Buffer.from(await outputPdf.save());
};

// ---------------- PDF template loader ----------------
const loadTemplatePdf = async (templateUrl) => {
  const cleanUrl = String(templateUrl || "").replace("?download=1", "");
  const bytes = await fetchBinary(cleanUrl);
  return PDFDocument.load(bytes);
};

// ---------- main ----------
const addCertificate = async (req, res) => {
  try {
    const { templateId, schoolId, studentId, issueDate } = req.body;

    const template = await Template.findById({ _id: templateId }).populate({
      path: "courseId",
      select: "_id code name years muallama muallamaSource",
    });

    if (!template) {
      return res.status(404).json({ success: false, error: "Template not found." });
    }

    if (template.templateModule === "MARKSHEET") {
      return res.status(400).json({success:false,error:"Choose a certificate template."});
    }
    const certificateFees = Number(template?.certificateFees);
    const safeCertificateFees = Number.isFinite(certificateFees) && certificateFees >= 0 ? certificateFees : 75;

    const tempType = getCertificateTempType(template?.courseId?.name);

    if (!issueDate) {
      return res.status(400).json({
        success: false,
        error: "Certificate issue date is required.",
      });
    }

    const school = await School.findOne({ _id: schoolId, ...getNiswanSchoolFilter() }).populate({
      path: "districtStateId",
      select: "district state",
    });

    if (!school) {
      return res.status(404).json({ success: false, error: "School not found." });
    }

    const student = await Student.findById({ _id: studentId }).populate("userId", {
      password: 0,
      profileImage: 0,
    });

    if (!student) {
      return res.status(404).json({ success: false, error: "Student not found." });
    }

    const cert = await Certificate.findOne({ templateId: templateId, studentId: studentId });
    if (cert) {
      return res
        .status(404)
        .json({ success: false, error: "Certificate Already Found. No : " + cert.code });
    }

    const isCertificateFree = safeCertificateFees <= 0;

    // For free certificate templates, do not look at old CERTIFICATE invoices at all.
    // Some students may have an old ISSUED/PARTIAL certificate invoice from before
    // Template Master fee was changed to 0; that old invoice must not block printing.
    const certificateInvoice = isCertificateFree
      ? null
      : await FeeInvoice.findOne({
        schoolId,
        studentId,
        courseId: template.courseId._id || template.courseId,
        source: "CERTIFICATE",
        status: { $in: ["ISSUED", "PARTIAL", "PAID"] },
      })
        .select("_id status total paidTotal balance")
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean();

    let certificateFeesForRecord = isCertificateFree ? 0 : safeCertificateFees;
    let certificateInvoiceId = null;

    if (isCertificateFree) {
      certificateFeesForRecord = 0;
      certificateInvoiceId = null;
    } else if (certificateInvoice) {
      certificateInvoiceId = certificateInvoice._id;
      certificateFeesForRecord = Number(
        certificateInvoice.total ||
        certificateInvoice.paidTotal ||
        certificateInvoice.balance ||
        safeCertificateFees ||
        0
      );

      if (certificateInvoice.status !== "PAID") {
        return res.status(400).json({
          success: false,
          error: "Certificate fee is pending for this student.",
        });
      }
    } else {
      return res.status(400).json({
        success: false,
        error: "Certificate invoice is not created or not paid for this student.",
      });
    }

    if (!Number.isFinite(certificateFeesForRecord) || certificateFeesForRecord < 0) {
      certificateFeesForRecord = 0;
    }

    const getIdValue = (value) => {
      if (!value) return "";
      if (typeof value === "string") return value;
      if (value._id) return String(value._id);
      return String(value);
    };

    let grade = "";
    const history=await pathwayHistory(template.courseId,studentId);
    if (history.unresolved) return res.status(409).json({success:false,error:"Review the completion and academic years first."});
    let courseYears = 0;

    if (tempType !== 4) {
      const academicStart = await Academic.findOne({
        $or: [
          { courseId1: template.courseId },
          { courseId2: template.courseId },
          { courseId3: template.courseId },
          { courseId4: template.courseId },
          { courseId5: template.courseId },
        ],
        $and: [{ studentId: studentId }],
      })
        .sort({ createdAt: 1 })
        .limit(1)
        .populate({ path: "acYear", select: "acYear" });

      if (!academicStart || !academicStart.acYear || !academicStart.acYear.acYear) {
        return res.status(404).json({
          success: false,
          error: "Academics not found for the Student.",
        });
      }

      const academicEnd = await Academic.findOne({
        $or: [
          { courseId1: template.courseId },
          { courseId2: template.courseId },
          { courseId3: template.courseId },
          { courseId4: template.courseId },
          { courseId5: template.courseId },
        ],
        $and: [{ studentId: studentId }],
      })
        .sort({ createdAt: -1 })
        .limit(1)
        .populate({ path: "acYear", select: "acYear" });

      if (!academicEnd || !academicEnd.acYear || !academicEnd.acYear.acYear) {
        return res.status(404).json({ success: false, error: "Academic end year not found." });
      }

      const targetCourseId = getIdValue(template.courseId);

      for (let i = 1; i <= 5; i++) {
        const courseIdValue = getIdValue(academicEnd[`courseId${i}`]);

        if (courseIdValue === targetCourseId) {
          if (isMakthabLevelCourse(template?.courseId?.name)) {
            grade = String(academicEnd[`year${i}`] || "");
          } else {
            grade = String(academicEnd[`grade${i}`] || "");
          }
          break;
        }
      }

      courseYears = history.yearsCount || Number(template?.courseId?.years || 0);
      grade=history.grade ?? grade;
      if (!courseYears || courseYears <= 0) {
        return res.status(400).json({
          success: false,
          error: "Invalid course duration. Please set Course.years properly.",
        });
      }
    }

    const certificateNum = await getNextCertificateNumber(tempType);

    const parseCertificateIssueDate = (value) => {
      if (!value) return null;

      const raw = String(value).trim();

      const dateOnlyMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (dateOnlyMatch) {
        const [, y, m, d] = dateOnlyMatch;
        const date = new Date(Number(y), Number(m) - 1, Number(d));

        if (
          date.getFullYear() !== Number(y) ||
          date.getMonth() !== Number(m) - 1 ||
          date.getDate() !== Number(d)
        ) {
          return null;
        }

        return {
          dateObj: date,
          issueDateText: `${d}/${m}/${y}`,
        };
      }

      const isoDate = new Date(raw);
      if (Number.isNaN(isoDate.getTime())) {
        return null;
      }

      const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Tokyo",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });

      const parts = formatter.formatToParts(isoDate);
      const day = parts.find((p) => p.type === "day")?.value;
      const month = parts.find((p) => p.type === "month")?.value;
      const year = parts.find((p) => p.type === "year")?.value;

      if (!day || !month || !year) return null;

      return {
        dateObj: isoDate,
        issueDateText: `${day}/${month}/${year}`,
      };
    };

    const parsedIssueDate = parseCertificateIssueDate(issueDate);
    if (!parsedIssueDate) {
      return res.status(400).json({
        success: false,
        error: "Invalid certificate issue date.",
      });
    }

    const issueDateObj = parsedIssueDate.dateObj;
    const issueDateText = parsedIssueDate.issueDateText;

    let endYear = "";
    let startYear = "";

    if (tempType !== 4) {
      endYear = history.endYear || String(issueDateObj.getFullYear());
      startYear = history.startYear || String(Number(endYear) - courseYears);
    }

    const name = student?.userId?.name ? String(student.userId.name).toUpperCase() : "";
    const rollNumber = student?.rollNumber ? String(student.rollNumber).toUpperCase() : "";

    const baseFileName = `${certificateNum}_${rollNumber}_${name}_${new Date().getTime()}`
      .replace(/\s+/g, "_")
      .replace(/[^\w.-]/g, "");

    const fileName = `${baseFileName}.pdf`;

    let pdfBytes;

    if (tempType === 4) {
      pdfBytes = await buildSpecialCertificatePdfBuffer({
        template,
        student,
        certificateNum,
        issueDateText,
      });
    } else {
      const templatePdf = await loadTemplatePdf(template.template);
      const outputPdf = await PDFDocument.create();

      const [basePage] = await outputPdf.copyPages(templatePdf, [0]);
      outputPdf.addPage(basePage);

      const page = outputPdf.getPage(0);
      const pageWidth = Math.round(page.getWidth());
      const pageHeight = Math.round(page.getHeight());

      const hasComplexHeaderText =
        Boolean(String(school?.nameArabic || "").trim()) ||
        Boolean(String(school?.nameNative || "").trim());

      if (hasComplexHeaderText) {
        await prepareCanvasFonts();

        const overlayPngBuffer = await buildCertificateComplexHeaderOverlayPng({
          width: pageWidth,
          height: pageHeight,
          school,
          tempType,
          scale: 5,
        });

        const overlayImage = await outputPdf.embedPng(overlayPngBuffer);
        page.drawImage(overlayImage, {
          x: 0,
          y: 0,
          width: pageWidth,
          height: pageHeight,
        });
      }

      await drawCertificateVectorTexts({
        outputPdf,
        page,
        school,
        student,
        startYear,
        endYear,
        certificateNum,
        issueDateText,
        tempType,
        grade,
      });

      await labelCertificate(outputPdf,page,history.title);
      pdfBytes = Buffer.from(await outputPdf.save());
    }

    const outName = buildTimestampedName(fileName);

    const courseFolderName = getCertificateCourseFolderName(template?.courseId);

    const uploaded = await runWithDriveRetry(async (drive) => {
      const folderId = (await ensureEnvironmentDriveFolderPath(drive, [
        "Certificates",
        courseFolderName,
      ])).folderId;

      return await uploadBufferToDrive(
        drive,
        folderId,
        outName,
        pdfBytes,
        "application/pdf"
      );
    });

    const newCertificate = new Certificate({
      code: certificateNum,
      templateId: templateId,
      courseId: template.courseId._id,
      studentId: studentId,
      schoolId: schoolId,
      userId: student?.userId?._id || student?.userId,
      certificateFees: certificateFeesForRecord,
      certificateInvoiceId,
      certificate: uploaded.previewUrl,
      certificateDriveFileId: uploaded.fileId,
      certificateDriveViewUrl: uploaded.viewUrl,
      certificateDriveDownloadUrl: uploaded.downloadUrl,
      certificateDrivePreviewUrl: uploaded.previewUrl,
      certificateFileName: uploaded.fileName,
      issueDate: issueDateObj,
    });

    await newCertificate.save();

    const redis = await getRedis();
    await redis.set("totalCertificates", await Certificate.countDocuments());

    return res.status(200).json({
      success: true,
      message: "Certificate Created Successfully.",
      file: uploaded.downloadUrl,
      downloadUrl: uploaded.downloadUrl,
      viewUrl: uploaded.previewUrl,
      fileName: uploaded.fileName,
      mimeType: "application/pdf",
      type: "url",
      certificateFees: certificateFeesForRecord,
      certificateInvoiceId,
    });
  } catch (error) {
    console.log(error);

    if (
      String(error?.message || "").includes("Google Drive connection expired") ||
      String(error?.message || "").includes("Google OAuth configuration changed") ||
      String(error?.message || "").includes("Stored Google Drive token is invalid")
    ) {
      return res.status(400).json({
        success: false,
        error: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      error: "server error in create certificate.",
    });
  }
};

const getCertificates = async (req, res) => {
  try {
    const certificates = await Certificate.find({})
      .select("code issueDate certificateFees certificateInvoiceId")
      .populate({ path: "templateId", select: "code" })
      .populate({ path: "courseId", select: "name" })
      .populate({ path: "studentId", select: "rollNumber fatherName motherName guardianName" })
      .populate({ path: "userId", select: "name" })
      .populate({ path: "schoolId", select: "code nameEnglish" });

    console.log("Result Sent");
    return res.status(200).json({ success: true, certificates });
  } catch (error) {
    console.log(error);
    return res.status(500).json({ success: false, error: "get certificates server error" });
  }
};

const getByCertFilter = async (req, res) => {
  const { certSchoolId, certCourseId, certACYearId } = req.params;

  console.log("getByCertFilter : " + certSchoolId + ", " + certCourseId + ",  " + certACYearId);

  try {
    let filterQuery = Certificate.find().select("code issueDate certificateFees certificateInvoiceId");

    if (
      certSchoolId &&
      certSchoolId?.length > 0 &&
      certSchoolId !== "null" &&
      certSchoolId !== "undefined"
    ) {
      console.log("School Id Added : " + certSchoolId);
      filterQuery = filterQuery.where("schoolId").in(certSchoolId);
    }

    if (
      certCourseId &&
      certCourseId?.length > 0 &&
      certCourseId !== "null" &&
      certCourseId !== "undefined"
    ) {
      console.log("Course Id Added : " + certCourseId);
      filterQuery = filterQuery.where("courseId").in(certCourseId);
    }

    if (
      certACYearId &&
      certACYearId?.length > 0 &&
      certACYearId !== "null" &&
      certACYearId !== "undefined"
    ) {
      console.log("acYear Added : " + certACYearId);

      const academics = await Academic.find({ acYear: certACYearId });
      const studentIds = [];
      academics.forEach((academic) => studentIds.push(academic.studentId));
      console.log("Student Ids : " + studentIds);
      filterQuery = filterQuery.where("studentId").in(studentIds);
    }

    filterQuery.sort({ code: 1 });
    filterQuery
      .populate({ path: "templateId", select: "code" })
      .populate({ path: "courseId", select: "name" })
      .populate({ path: "studentId", select: "rollNumber fatherName motherName guardianName" })
      .populate({ path: "userId", select: "name" })
      .populate({ path: "schoolId", select: "code nameEnglish" });

    const certificates = await filterQuery.exec();

    console.log("Certificates : " + certificates?.length);
    return res.status(200).json({ success: true, certificates });
  } catch (error) {
    console.log(error);
    return res.status(500).json({
      success: false,
      error: "get Certificates by FILTER server error",
    });
  }
};

const getCertificate = async (req, res) => {
  const { id } = req.params;
  try {
    const certificate = await Certificate.findById({ _id: id })
      .select(
        "code issueDate certificateFees certificateInvoiceId certificate certificateDriveFileId certificateDriveViewUrl certificateDriveDownloadUrl certificateDrivePreviewUrl certificateFileName"
      )
      .populate({ path: "templateId", select: "code" })
      .populate({ path: "courseId", select: "name" })
      .populate({ path: "studentId", select: "rollNumber fatherName motherName guardianName" })
      .populate({ path: "userId", select: "name" })
      .populate({ path: "schoolId", select: "code nameEnglish" });

    return res.status(200).json({ success: true, certificate });
  } catch (error) {
    return res.status(500).json({ success: false, error: "get certificate server error" });
  }
};

const getIssueDateMetaFromStoredValue = (value) => {
  const dateObj = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(dateObj.getTime())) {
    throw new Error("Invalid certificate issue date.");
  }

  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

  const parts = formatter.formatToParts(dateObj);
  const day = parts.find((p) => p.type === "day")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const year = parts.find((p) => p.type === "year")?.value;

  if (!day || !month || !year) {
    throw new Error("Invalid certificate issue date.");
  }

  return {
    dateObj,
    issueDateText: `${day}/${month}/${year}`,
    endYear: String(year),
  };
};

const overwriteBufferInDrive = async (drive, fileId, fileName, buffer, mimeType) => {
  await assertDriveFileWithinEnvironmentRoot(drive, fileId);
  const stream = Readable.from(buffer);

  const res = await drive.files.update({
    fileId,
    requestBody: {
      name: fileName,
    },
    media: {
      mimeType,
      body: stream,
    },
    fields: "id,name,webViewLink",
  });

  const updatedFileId = res?.data?.id || fileId;

  return {
    fileId: updatedFileId,
    fileName: res?.data?.name || fileName,
    viewUrl: res?.data?.webViewLink || `https://drive.google.com/file/d/${updatedFileId}/view`,
    previewUrl: drivePreviewUrl(updatedFileId),
    downloadUrl: driveDownloadUrl(updatedFileId),
  };
};

const downloadDriveFileBuffer = async (drive, fileId) => {
  await assertDriveFileWithinEnvironmentRoot(drive, fileId);
  const res = await drive.files.get(
    {
      fileId,
      alt: "media",
    },
    {
      responseType: "arraybuffer",
    }
  );

  return Buffer.from(res.data);
};

const getIdValueForCertificate = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (value._id) return String(value._id);
  return String(value);
};

const resolveCertificateRenderContext = async (certificateId) => {
  const certificate = await Certificate.findById({ _id: certificateId });

  if (!certificate) {
    throw new Error("Certificate not found.");
  }

  const template = await Template.findById({ _id: certificate.templateId }).populate({
    path: "courseId",
    select: "_id code name years muallama muallamaSource",
  });

  if (!template) {
    throw new Error("Template not found.");
  }

  const school = await School.findById({ _id: certificate.schoolId }).populate({
    path: "districtStateId",
    select: "district state",
  });

  if (!school) {
    throw new Error("School not found.");
  }

  const student = await Student.findById({ _id: certificate.studentId }).populate("userId", {
    password: 0,
    profileImage: 0,
  });

  if (!student) {
    throw new Error("Student not found.");
  }

  const tempType = getCertificateTempType(template?.courseId?.name);
  const issueMeta = getIssueDateMetaFromStoredValue(certificate.issueDate);

  if (tempType === 4) {
    return {
      certificate,
      template,
      school,
      student,
      grade: "",
      tempType,
      issueDateText: issueMeta.issueDateText,
      startYear: "",
      endYear: issueMeta.endYear,
    };
  }

  const targetCourseId = getIdValueForCertificate(template?.courseId);

  const academicStart = await Academic.findOne({
    studentId: certificate.studentId,
    $or: [
      { courseId1: template.courseId },
      { courseId2: template.courseId },
      { courseId3: template.courseId },
      { courseId4: template.courseId },
      { courseId5: template.courseId },
    ],
  })
    .sort({ createdAt: 1 })
    .populate({ path: "acYear", select: "acYear" });

  if (!academicStart || !academicStart.acYear || !academicStart.acYear.acYear) {
    throw new Error("Academics not found for the Student.");
  }

  const academicEnd = await Academic.findOne({
    studentId: certificate.studentId,
    $or: [
      { courseId1: template.courseId },
      { courseId2: template.courseId },
      { courseId3: template.courseId },
      { courseId4: template.courseId },
      { courseId5: template.courseId },
    ],
  })
    .sort({ createdAt: -1 })
    .populate({ path: "acYear", select: "acYear" });

  if (!academicEnd || !academicEnd.acYear || !academicEnd.acYear.acYear) {
    throw new Error("Academic end year not found.");
  }

  let grade = "";

  for (let i = 1; i <= 5; i++) {
    const courseIdValue = getIdValueForCertificate(academicEnd[`courseId${i}`]);

    if (courseIdValue === targetCourseId) {
      if (isMakthabLevelCourse(template?.courseId?.name)) {
        grade = String(academicEnd[`year${i}`] ?? "");
      } else {
        grade = String(academicEnd[`grade${i}`] ?? "");
      }
      break;
    }
  }

  const history=await pathwayHistory(template.courseId,certificate.studentId);
  if (history.unresolved) throw new Error("Review completion and academic years.");
  grade=history.grade ?? grade;
  const courseYears = history.yearsCount || Number(template?.courseId?.years || 0);
  if (!courseYears || courseYears <= 0) {
    throw new Error("Invalid course duration. Please set Course.years properly.");
  }

  const startYear = String(Number(issueMeta.endYear) - courseYears);

  return {
    certificate,
    template,
    school,
    student,
    grade,
    tempType,
    issueDateText: issueMeta.issueDateText,
    title:history.title,
    startYear:history.startYear || startYear,
    endYear: history.endYear || issueMeta.endYear,
  };
};

const buildCertificatePdfBufferForExistingCertificate = async (certificateId) => {
  const {
    certificate,
    template,
    school,
    student,
    grade,
    tempType,
    issueDateText,
    startYear,
    endYear,
    title,
  } = await resolveCertificateRenderContext(certificateId);

  if (tempType === 4) {
    const pdfBytes = await buildSpecialCertificatePdfBuffer({
      template,
      student,
      certificateNum: certificate.code,
      issueDateText,
    });

    return {
      certificate,
      pdfBytes,
    };
  }

  const templatePdf = await loadTemplatePdf(template.template);
  const outputPdf = await PDFDocument.create();

  const [basePage] = await outputPdf.copyPages(templatePdf, [0]);
  outputPdf.addPage(basePage);

  const page = outputPdf.getPage(0);
  const pageWidth = Math.round(page.getWidth());
  const pageHeight = Math.round(page.getHeight());

  const hasComplexHeaderText =
    Boolean(String(school?.nameArabic || "").trim()) ||
    Boolean(String(school?.nameNative || "").trim());

  if (hasComplexHeaderText) {
    await prepareCanvasFonts();

    const overlayPngBuffer = await buildCertificateComplexHeaderOverlayPng({
      width: pageWidth,
      height: pageHeight,
      school,
      tempType,
      scale: 5,
    });

    const overlayImage = await outputPdf.embedPng(overlayPngBuffer);
    page.drawImage(overlayImage, {
      x: 0,
      y: 0,
      width: pageWidth,
      height: pageHeight,
    });
  }

  await drawCertificateVectorTexts({
    outputPdf,
    page,
    school,
    student,
    startYear,
    endYear,
    certificateNum: certificate.code,
    issueDateText,
    tempType,
    grade,
  });

  await labelCertificate(outputPdf,page,title);
  const pdfBytes = Buffer.from(await outputPdf.save());

  return {
    certificate,
    pdfBytes,
  };
};

const addDuplicateWatermarkToPdf = async (pdfBuffer) => {
  const pdfDoc = await PDFDocument.load(pdfBuffer);
  const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  for (const page of pdfDoc.getPages()) {
    const { width, height } = page.getSize();

    page.drawText("DUPLICATE", {
      x: width * 0.18,
      y: height * 0.42,
      size: 56,
      font,
      color: rgb(0.85, 0, 0),
      opacity: 0.18,
      rotate: degrees(45),
    });
  }

  return Buffer.from(await pdfDoc.save());
};

const reprintCertificate = async (req, res) => {
  try {
    const { id } = req.params;

    const existingCertificate = await Certificate.findById({ _id: id });
    if (!existingCertificate) {
      return res.status(404).json({
        success: false,
        error: "Certificate not found.",
      });
    }

    if (!existingCertificate.certificateDriveFileId) {
      return res.status(400).json({
        success: false,
        error: "Certificate Drive file not found.",
      });
    }

    const { certificate, pdfBytes } = await buildCertificatePdfBufferForExistingCertificate(id);

    const overwriteFileName =
      certificate.certificateFileName ||
      `${String(certificate.code || "certificate").replace(/[^\w.-]/g, "_")}.pdf`;

    const updated = await runWithDriveRetry(async (drive) => {
      return await overwriteBufferInDrive(
        drive,
        certificate.certificateDriveFileId,
        overwriteFileName,
        pdfBytes,
        "application/pdf"
      );
    });

    await Certificate.findByIdAndUpdate(
      { _id: certificate._id },
      {
        certificate: updated.previewUrl,
        certificateDriveFileId: updated.fileId,
        certificateDriveViewUrl: updated.viewUrl,
        certificateDriveDownloadUrl: updated.downloadUrl,
        certificateDrivePreviewUrl: updated.previewUrl,
        certificateFileName: updated.fileName,
      }
    );

    return res.status(200).json({
      success: true,
      message: "Certificate Reprint Successful.",
      file: updated.downloadUrl,
      downloadUrl: updated.downloadUrl,
      viewUrl: updated.previewUrl,
      fileName: updated.fileName,
      mimeType: "application/pdf",
      type: "url",
    });
  } catch (error) {
    console.log(error);

    if (
      String(error?.message || "").includes("Google Drive connection expired") ||
      String(error?.message || "").includes("Google OAuth configuration changed") ||
      String(error?.message || "").includes("Stored Google Drive token is invalid")
    ) {
      return res.status(400).json({
        success: false,
        error: error.message,
      });
    }

    if (
      String(error?.message || "").includes("Certificate not found") ||
      String(error?.message || "").includes("Template not found") ||
      String(error?.message || "").includes("School not found") ||
      String(error?.message || "").includes("Student not found") ||
      String(error?.message || "").includes("Academics not found") ||
      String(error?.message || "").includes("Academic end year not found") ||
      String(error?.message || "").includes("Invalid course duration")
    ) {
      return res.status(404).json({
        success: false,
        error: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      error: "server error in reprint certificate.",
    });
  }
};

const duplicatePrintCertificate = async (req, res) => {
  try {
    const { id } = req.params;

    const certificate = await Certificate.findById({ _id: id }).select(
      "code certificate certificateDriveFileId certificateFileName"
    );

    if (!certificate) {
      return res.status(404).json({
        success: false,
        error: "Certificate not found.",
      });
    }

    let originalPdfBuffer = null;

    if (certificate.certificateDriveFileId) {
      originalPdfBuffer = await runWithDriveRetry(async (drive) => {
        return await downloadDriveFileBuffer(drive, certificate.certificateDriveFileId);
      });
    } else if (certificate.certificate) {
      originalPdfBuffer = await fetchBinary(String(certificate.certificate).replace("?download=1", ""));
    } else {
      return res.status(400).json({
        success: false,
        error: "Certificate file not found.",
      });
    }

    const duplicatePdfBytes = await addDuplicateWatermarkToPdf(originalPdfBuffer);

    const originalBaseName = String(
      certificate.certificateFileName ||
      certificate.code ||
      "certificate"
    ).replace(/\.pdf$/i, "");

    const duplicateFileName = `${originalBaseName}_DUPLICATE.pdf`;

    return res.status(200).json({
      success: true,
      message: "Duplicate Certificate Ready.",
      file: duplicatePdfBytes.toString("base64"),
      fileName: duplicateFileName,
      mimeType: "application/pdf",
      type: "base64pdf",
    });
  } catch (error) {
    console.log(error);

    if (
      String(error?.message || "").includes("Google Drive connection expired") ||
      String(error?.message || "").includes("Google OAuth configuration changed") ||
      String(error?.message || "").includes("Stored Google Drive token is invalid")
    ) {
      return res.status(400).json({
        success: false,
        error: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      error: "server error in duplicate print certificate.",
    });
  }
};

export {
  addCertificate,
  upload,
  getCertificates,
  getCertificate,
  getByCertFilter,
  reprintCertificate,
  duplicatePrintCertificate,
};