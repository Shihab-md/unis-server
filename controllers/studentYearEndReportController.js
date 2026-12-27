import { getStudentYearEndReport, yearEndStudentDetails } from "../services/studentYearEndReportService.js";
import { YEAR_END_REASON_TEXT } from "../utils/studentYearEndPolicy.js";
import { sendXLSXMulti } from "../utils/reportExport.js";

export const requireStudentYearEndReportRole = (req, res, next) => {
  if (!["superadmin", "hqadmin"].includes(String(req.user?.role || "").trim().toLowerCase()))
    return res.status(403).json({ success: false, error: "This report is available only to Superadmin and HQAdmin." });
  return next();
};
const loadReport = async (req) => {
  const report = await getStudentYearEndReport(req.query);
  const expectedYear = req.headers?.["x-expected-academic-year"];
  if (expectedYear && expectedYear !== report.academicYear._id)
    throw Object.assign(new Error("The selected report year changed. Please refresh the report."), { status: 409, code: "REPORT_YEAR_CHANGED" });
  const expectedActive = req.headers?.["x-expected-active-academic-year"];
  if (expectedActive && expectedActive !== report.activeAcademicYear._id)
    throw Object.assign(new Error("The Active academic year changed. Please refresh the report."), { status: 409, code: "ACTIVE_YEAR_CHANGED" });
  return report;
};
const noCache = (res) => res.setHeader("Cache-Control", "private, no-store");
const onError = (res, error) => res.status(error.status || 500).json({ success: false,
  code: error.code || "YEAR_END_REPORT_ERROR", error: error.status ? error.message : "Unable to load the student year-end report." });
export async function getStudentYearEndSummary(req, res) {
  noCache(res);
  try {
    const { entries, excludedNextYearAdmissions, excludedLaterYearAdmissions, excludedByStatus, ...report } = await loadReport(req);
    return res.status(200).json({ success: true, report });
  } catch (error) { return onError(res, error); }
}
export async function getStudentYearEndStudents(req, res) {
  noCache(res);
  try {
    const report = await loadReport(req);
    const details = yearEndStudentDetails(report);
    const start = (report.filters.page - 1) * report.filters.limit;
    return res.status(200).json({ success: true, academicYear: report.academicYear, activeAcademicYear: report.activeAcademicYear, nextAcademicYear: report.nextAcademicYear,
      generatedAt: report.generatedAt, totalEntries: details.entries.length, page: report.filters.page, limit: report.filters.limit,
      entries: details.entries.slice(start, start + report.filters.limit), courses: details.courses });
  } catch (error) { return onError(res, error); }
}
export async function exportStudentYearEndReport(req, res) {
  noCache(res);
  try {
    const report = await loadReport(req);
    const { entries, courses } = yearEndStudentDetails(report);
    const metadata = [
      { Field: "Academic Year", Value: report.academicYear.label }, { Field: "Next Academic Year", Value: report.nextAcademicYear.label },
      { Field: "Active Academic Year", Value: report.activeAcademicYear.label }, { Field: "Historical report", Value: report.isHistorical ? "Yes" : "No" },
      { Field: "Generated At (UTC)", Value: report.generatedAt }, { Field: "Selected-year decisions complete (all Niswans)", Value: report.globalSummary.ready ? "Yes" : "No" },
      { Field: "Unassigned Students (all Niswans)", Value: report.globalSummary.unassignedStudentCount },
      { Field: "Later-year admissions excluded (all Niswans)", Value: report.globalSummary.laterYearAdmissionsExcluded || 0 },
      { Field: "Later-year admissions excluded (filtered scope)", Value: report.summary.laterYearAdmissionsExcluded || 0 },
      { Field: "Next-year admissions excluded (all Niswans)", Value: report.globalSummary.nextYearAdmissionsExcluded || 0 },
      { Field: "Next-year admissions excluded (filtered scope)", Value: report.summary.nextYearAdmissionsExcluded || 0 },
      { Field: "Students excluded by status (all Niswans)", Value: report.globalSummary.statusExcludedStudents || 0 },
      { Field: "Students excluded by status (filtered scope)", Value: report.summary.statusExcludedStudents || 0 },
      { Field: "Course entries excluded by status (filtered scope)", Value: report.summary.statusExcludedEntries || 0 },
      { Field: "Status exclusion rule", Value: "Unresolved entries for In-Active, Transferred, Discontinued, Graduated and Alumni students are excluded. Verified Promoted, Lateral Entry, Not Promoted and Completed decisions remain. The exclusion student count can overlap with processed students who have a retained decision in another course; do not add it to workload totals." },
      { Field: "Status exclusion scope", Value: "The separate sheet follows Niswan, Supervisor and Course filters, independently of status and decision filters. Students without a selected-year academic record are not scanned for historical status exclusions." },
      { Field: "School-course path rule", Value: "Read-only inference from exact school-course family labels and recorded institutes. Repeated source orders across paths do not block the report. Missing, ambiguous or conflicting next steps require review. Course masters and promotion actions are unchanged." },
      { Field: "Later-year admission scope", Value: "Confirmed new admissions after the selected source year are outside that year's counts. The separate sheet shows each actual admission year and follows Niswan, Supervisor and Course filters; selected-year status/decision filters do not apply to it." },
      { Field: "Scope", Value: "Niswan rows follow school/supervisor/course/status filters. Student rows additionally follow the decision filter. All pages included." },
      { Field: "Count rule", Value: "Students are unique. Course decisions count student-course entries. Needs Review students are included in Pending Students." },
      { Field: "Ownership", Value: "Niswan is the student's current Niswan. Historical transfer ownership is not stored on Academic records." },
      ...Object.entries(report.filters).filter(([key, value]) => value && !["page", "limit"].includes(key)).map(([key, value]) => ({ Field: key, Value: String(value) })),
    ];
    const rows = report.rows.map((row) => ({ "Niswan Code": row.code, Niswan: row.name, "Niswan Status": row.active,
      "Supervisor ID": row.supervisorCode, Supervisor: row.supervisorName, Contact: row.contact,
      Students: row.totalStudents, "Fully Processed": row.processedStudents, "Pending Students": row.pendingStudents,
      "Needs Review Students": row.needsReviewStudents, "Final-Year Decisions Pending": row.finalYearPending,
      "Course Entries": row.totalEntries, Promoted: row.promoted, "Not Promoted": row.notPromoted, Completed: row.completed, "Lateral Entry": row.lateralEntry,
      "Pending Entries": row.pending, "Needs Review Entries": row.needsReview, Status: row.status, "All Courses Status": row.allCoursesStatus }));
    const studentRows = entries.map((entry) => ({ "Niswan Code": entry.schoolCode, Niswan: entry.schoolName,
      "Student ID": entry.rollNumber || "-", "Roll Number": entry.rollNumber || "-", "Student Name": entry.studentName,
      "Student Status": entry.studentStatus, Course: entry.courseName, "Source Year": entry.sourceYear ?? "", "Source Status": entry.sourceStatus || "",
      "Final Year": entry.isFinalYear === null ? "Unknown" : entry.isFinalYear ? "Yes" : "No",
      "Next Course": entry.targetCourseName || "", "Next Study Year": entry.targetYear ?? "", Decision: entry.decision, Reason: YEAR_END_REASON_TEXT[entry.reasonCode] || "" }));
    const courseNames = new Map(report.meta.courses.map((course) => [course._id, course.name]));
    const futureRows = report.excludedLaterYearAdmissions.map((admission) => ({
      "Niswan Code": admission.schoolCode, Niswan: admission.schoolName, "Student ID": admission.rollNumber,
      "Student Name": admission.studentName, "Admission Academic Year": admission.admissionAcademicYear,
      "Courses / Years": admission.courseIds.map((id, index) => `${courseNames.get(id) || "Course details missing"}${admission.courseYears[index] === null ? "" : ` / ${admission.courseYears[index]}`}`).join("; "),
      "Selected-year handling": "Excluded - confirmed admission after the selected report year",
      Evidence: admission.evidence === "ADMISSION_INVOICE" ? "Linked admission invoice" : "Successful student admission record",
    }));
    return sendXLSXMulti(res, `Student_Year_End_${report.academicYear.label}`, [
      { name: "Report Info", rows: metadata }, { name: "Niswans", rows }, { name: "Course Decisions", rows: courses.map((course) => ({ Course: course.courseName || "Course details missing", Entries: course.entries,
        Promoted: course.promoted, "Not Promoted": course.notPromoted, Completed: course.completed, "Lateral Entry": course.lateralEntry, Pending: course.pending, "Needs Review": course.needsReview })) },
      { name: "Student Decisions", rows: studentRows },
      { name: "Later-Year Admissions", rows: futureRows },
      { name: "Status Exclusions", rows: report.excludedByStatus.map((entry) => ({ "Niswan Code": entry.schoolCode, Niswan: entry.schoolName,
        "Student ID": entry.rollNumber || "-", "Student Name": entry.studentName, "Student Status": entry.studentStatus,
        Course: entry.courseName, "Source Year": entry.sourceYear ?? "", "Source Status": entry.sourceStatus || "",
        "Report handling": "Excluded from unresolved workload by student status", "Previous classification": entry.decision,
        "Diagnostic reason": YEAR_END_REASON_TEXT[entry.reasonCode] || "" })) },
      { name: "Records To Review", rows: report.unassignedRecords.map((record) => ({ "Student ID": record.studentId, "Student Name": record.studentName,
        "Niswan Reference": record.schoolId, Reason: YEAR_END_REASON_TEXT[record.reasonCode] })) },
    ]);
  } catch (error) { return onError(res, error); }
}
