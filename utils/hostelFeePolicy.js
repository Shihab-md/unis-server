// Hostel details remain on Student; hostel fee heads are not billed on student invoices.
export function isHostelFeeHead(head = {}) {
  if (String(head.billingCategory || "").toUpperCase() === "HOSTEL") return true;
  const code = String(head.headCode || "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  if (/(^|_)HOSTEL($|_)/.test(code) || /^HOSTEL(FEES?|CHARGES?)$/.test(code)) return true;
  const label = String(head.headName || "").normalize("NFKC");
  return /\bhostel\b/i.test(label) || /விடுதி|ہاسٹل|نزل الطلاب|السكن الطلابي|ഹോസ്റ്റൽ|ಹಾಸ್ಟೆಲ್|వసతి గృహం|హాస్టల్/.test(label);
}
