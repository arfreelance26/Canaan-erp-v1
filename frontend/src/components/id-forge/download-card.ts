/** Saves the card as a print-ready PDF: page 1 the front, page 2 the back,
 *  each exactly 54 × 85.6 mm (CR80), drawn at about 600 dpi. Corners are left
 *  square and the shadow off, so the printer's rounded cut leaves no slivers. */
const CARD_W_MM = 54;
const CARD_H_MM = 85.6;
const DPI = 600;
const OUT_W = Math.round((CARD_W_MM / 25.4) * DPI); // 1276
const OUT_H = Math.round((CARD_H_MM / 25.4) * DPI); // 2022
/** Pixels (at 600 dpi, about 0.13 mm) trimmed off every edge. On screens where
 *  the card's size isn't a whole number of pixels, html2canvas leaves the last
 *  row and column part-covered, which prints as a thin white line. */
const TRIM = 3;

export async function snap(el: HTMLElement, html2canvas: typeof import("html2canvas").default) {
  const rect = el.getBoundingClientRect();
  const scale = OUT_W / rect.width;
  const shot = await html2canvas(el, {
    scale,
    backgroundColor: "#ffffff",
    useCORS: true,
    logging: false,
    onclone: (_doc, clone) => {
      clone.style.boxShadow = "none";
      clone.style.borderRadius = "0";
    },
  });
  // Copy into an exact-size canvas, leaving the edge pixels behind.
  const out = document.createElement("canvas");
  out.width = OUT_W;
  out.height = OUT_H;
  const ctx = out.getContext("2d");
  if (!ctx) return shot;
  ctx.imageSmoothingQuality = "high";
  const sw = Math.floor(rect.width * scale) - TRIM * 2;
  const sh = Math.floor(rect.height * scale) - TRIM * 2;
  ctx.drawImage(shot, TRIM, TRIM, sw, sh, 0, 0, OUT_W, OUT_H);
  return out;
}

export async function downloadCardPdf(front: HTMLElement, back: HTMLElement, fileName: string) {
  const [{ default: html2canvas }, { default: jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: [CARD_W_MM, CARD_H_MM] });
  const sides = [front, back];
  for (let i = 0; i < sides.length; i++) {
    const canvas = await snap(sides[i], html2canvas);
    if (i > 0) pdf.addPage([CARD_W_MM, CARD_H_MM], "portrait");
    pdf.addImage(canvas.toDataURL("image/jpeg", 0.95), "JPEG", 0, 0, CARD_W_MM, CARD_H_MM);
  }
  pdf.save(fileName);
}
