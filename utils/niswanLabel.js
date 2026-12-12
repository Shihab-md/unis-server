const part = (value) => {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim().replace(/\s+/g, " ");
  return /^(?:[-–—]+|null|undefined)$/i.test(text) ? "" : text;
};

// Use the saved address field only; never substitute a student's address or an ID.
export const formatNiswanLabel = (school, fallback = "") => {
  if (!school || typeof school !== "object") return fallback;
  const districtState = school.districtStateId && typeof school.districtStateId === "object"
    ? school.districtStateId : {};
  const identity = [part(school.code), part(school.nameEnglish) || part(school.name)].filter(Boolean).join(" : ");
  return [identity, part(school.address), part(districtState.district) || part(school.district),
    part(districtState.state) || part(school.state)].filter(Boolean).join(", ") || fallback;
};
