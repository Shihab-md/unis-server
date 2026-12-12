import School from "../models/School.js";
import "../models/DistrictState.js";
import { getNiswanSchoolFilter } from "../config/organizationPolicy.js";

export const hasNiswanLabelFields = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((school) =>
  school && typeof school === "object" && Object.hasOwn(school, "address") &&
  (school.districtStateId === null || typeof school.districtStateId === "object" &&
    (Object.hasOwn(school.districtStateId, "district") || Object.hasOwn(school.districtStateId, "state"))));

export const loadSchoolLookup = async () => {
  const schools = await School.find(getNiswanSchoolFilter())
    .select("_id code nameEnglish nameArabic nameNative address city contactNumber active supervisorId districtStateId")
    .populate({ path: "districtStateId", select: "district state" })
    .sort({ code: 1 }).lean();
  return schools.map((school) => ({ ...school, address: school.address ?? "", districtStateId: school.districtStateId ?? null }));
};
