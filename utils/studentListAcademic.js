const id = (value) => String(value?._id ?? value ?? "");
const statusKey = (value) => String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
export function studentListStatus(value, active) {
  const key = statusKey(value);
  if (key === "completed") return String(active || "").toLowerCase() === "alumni" ? "Completed / Alumni" : "Completed";
  return { admission: "Admission", lateralentry: "Lateral Entry", promoted: "Promoted", notpromoted: "Not-Promoted" }[key] || "Needs Review";
}
export function studentListCourses(academics, active) {
  const rows = [...academics].sort((a, b) => id(a._id).localeCompare(id(b._id))), grouped = new Map();
  for (const row of rows) for (let slot = 1; slot <= 5; slot++) {
    const course = row[`courseId${slot}`]; if (!course?._id) continue;
    const key = id(course._id); if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ course, year: row[`year${slot}`], status: row[`status${slot}`] });
  }
  if (!grouped.size) return [{ _id: "", name: "Course details missing", type: "", code: "", fees: 0, years: null, durationYears: 0,
    status: "Needs Review", statusReason: "The selected academic-year record has no usable course entries." }];
  return [...grouped.values()].map((matches) => {
    const { course, year: rawYear, status: recordedStatus } = matches[0];
    const duration = Number(course.years || 0), allowZero = /Makthab_Level1/.test(String(course.name || ""));
    const absent = rawYear === null || rawYear === undefined || String(rawYear).trim() === "";
    let year = absent ? null : Number(rawYear);
    if ((year === null || year === 0 && !allowZero) && duration === 1) year = 1;
    const invalidYear = !Number.isInteger(year) || year < (allowZero ? 0 : 1);
    let status = studentListStatus(recordedStatus, active), reason = "";
    if (rows.length > 1 || matches.length > 1) { status = "Needs Review"; reason = "Duplicate academic records or course entries need review."; }
    else if (status === "Needs Review") reason = "The recorded course status is missing or invalid.";
    else if (invalidYear) { status = "Needs Review"; reason = "The recorded study year is missing or invalid."; }
    return { _id: course._id, name: course.name || "", type: course.type || "", code: course.code || "", fees: course.fees ?? 0,
      years: invalidYear ? null : year, durationYears: duration, status, ...(reason ? { statusReason: reason } : {}) };
  });
}
