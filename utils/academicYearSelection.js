import AcademicYear from "../models/AcademicYear.js";
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
export function academicYearStart(label) {
  const parts = /^(\d{4})-(\d{4})$/.exec(String(label || ""));
  return parts && Number(parts[2]) === Number(parts[1]) + 1 ? Number(parts[1]) : null;
}
const signature = (years) => JSON.stringify(years.map((year) => [String(year._id), year.acYear, year.active]).sort((a, b) => a[0].localeCompare(b[0])));
// Selection only. Never writes AcademicYear or trusts browser/cache Active flags.
export async function resolveAcademicYearSelection(value = "", { pastOnly = false, allowLabel = false } = {}) {
  if (typeof value !== "string") throw fail(400, "INVALID_FILTER", "Invalid academic year selection.");
  const years = await AcademicYear.find({}).select("_id acYear active").lean();
  const activeYears = years.filter((year) => year.active === "Active");
  if (activeYears.length !== 1) throw fail(409, "ACTIVE_YEAR_CONFIGURATION", "Exactly one Active academic year must be configured.");
  const active = activeYears[0], activeStart = academicYearStart(active.acYear);
  if (activeStart === null) throw fail(409, "ACADEMIC_YEAR_FORMAT", "The Active academic year must use the format YYYY-YYYY with consecutive years.");
  let selected = active;
  if (value) {
    const byId = /^[a-f\d]{24}$/i.test(value);
    if (!byId && !allowLabel) throw fail(400, "INVALID_FILTER", "Invalid academic year selection.");
    const matches = years.filter((year) => byId ? String(year._id) === value.toLowerCase() : year.acYear === value);
    if (!matches.length) throw fail(400, "ACADEMIC_YEAR_NOT_FOUND", "The selected academic year is not configured.");
    if (matches.length !== 1) throw fail(409, "ACADEMIC_YEAR_CONFIGURATION", "Academic-year configuration is ambiguous. Please review it.");
    [selected] = matches;
  }
  const selectedStart = academicYearStart(selected.acYear);
  if (selectedStart === null) throw fail(409, "ACADEMIC_YEAR_FORMAT", "The selected academic year must use the format YYYY-YYYY with consecutive years.");
  if (years.filter((year) => year.acYear === selected.acYear).length !== 1) throw fail(409, "ACADEMIC_YEAR_CONFIGURATION", "Academic-year configuration is ambiguous. Please review it.");
  if (pastOnly && selectedStart > activeStart) throw fail(400, "REPORT_YEAR_UNAVAILABLE", "Choose the current academic year or a previous academic year.");
  const availableYears = years.filter((year) => {
    const start = academicYearStart(year.acYear);
    return start !== null && start <= activeStart && years.filter((other) => other.acYear === year.acYear).length === 1;
  }).sort((a, b) => academicYearStart(b.acYear) - academicYearStart(a.acYear));
  return { years, active, selected, selectedStart, activeStart, availableYears, snapshot: signature(years) };
}
export async function assertAcademicYearSelectionUnchanged(context) {
  const current = await AcademicYear.find({}).select("_id acYear active").lean();
  if (signature(current) !== context.snapshot) throw fail(409, "ACTIVE_YEAR_CHANGED", "Academic-year configuration changed. Please refresh the report.");
}
