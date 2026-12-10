import Academic from "../models/Academic.js";
import FeeInvoice from "../models/FeeInvoice.js";
import AuditLog from "../models/AuditLog.js";
import { academicYearStart } from "../utils/academicYearSelection.js";
import { confirmedNextYearAdmissions, textId } from "../utils/studentYearEndPolicy.js";
// A historical report must not count students who genuinely joined in later years.
// Require the existing positive admission evidence, and never hide an older gap.
export async function confirmedLaterYearAdmissions({ students, schools, sourceAcademics, selectedStart, years, academicFields }) {
  const sourceIds = new Set(sourceAcademics.map((row) => textId(row.studentId))), niswanIds = new Set(schools.map(textId));
  const candidates = students.filter((student) => student.active === "Active" && niswanIds.has(textId(student.schoolId)) && !sourceIds.has(textId(student._id)));
  if (!candidates.length) return [];
  const ids = candidates.map((student) => student._id), yearMap = new Map(years.map((year) => [textId(year._id), year]));
  const [history, invoices, audits] = await Promise.all([
    Academic.find({ studentId: { $in: ids } }).select(academicFields).lean(),
    FeeInvoice.find({ studentId: { $in: ids } }).select("studentId acYear schoolId academicId courseId source status").lean(),
    AuditLog.find({ action: "STUDENT_CREATE", resourceType: "Student", resourceId: { $in: ids.map(textId) }, success: true })
      .select("action resourceType resourceId schoolId success createdAt").lean(),
  ]);
  const byStudent = new Map();
  for (const row of history) { const key = textId(row.studentId); if (!byStudent.has(key)) byStudent.set(key, []); byStudent.get(key).push(row); }
  const groups = new Map();
  for (const student of candidates) {
    const records = byStudent.get(textId(student._id)) || [];
    const starts = records.map((row) => academicYearStart(yearMap.get(textId(row.acYear))?.acYear));
    if (!records.length || starts.some((start) => start === null) || Math.min(...starts) <= selectedStart) continue;
    const firstStart = Math.min(...starts), firstYearIds = [...new Set(records.filter((row, index) => starts[index] === firstStart).map((row) => textId(row.acYear)))];
    if (firstYearIds.length !== 1) continue;
    const key = firstYearIds[0]; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(student);
  }
  const result = [];
  for (const [yearId, group] of groups) {
    const admissionYear = yearMap.get(yearId), groupIds = new Set(group.map((student) => textId(student._id)));
    const relevantInvoices = invoices.filter((invoice) => {
      if (!groupIds.has(textId(invoice.studentId))) return false;
      const start = academicYearStart(yearMap.get(textId(invoice.acYear))?.acYear);
      return start === null || start <= academicYearStart(admissionYear.acYear);
    });
    const confirmed = confirmedNextYearAdmissions({ students: group, schools, sourceAcademics,
      targetAcademics: history.filter((row) => groupIds.has(textId(row.studentId)) && textId(row.acYear) === yearId), targetYearId: yearId,
      invoices: relevantInvoices, creationAudits: audits });
    result.push(...confirmed.map((row) => ({ ...row, admissionAcademicYearId: yearId, admissionAcademicYear: admissionYear.acYear })));
  }
  return result.sort((a, b) => a.admissionAcademicYear.localeCompare(b.admissionAcademicYear) || a.studentId.localeCompare(b.studentId));
}
