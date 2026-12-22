/** Saves the Driver Enrollment form as an A4 PDF, one page per sheet, drawn at
 *  about 200 dpi: sharp for handwriting forms, and a small file. */
const A4_W_MM = 210;
const A4_H_MM = 297;
const OUT_W = Math.round((A4_W_MM / 25.4) * 200); // 1654

export async function downloadEnrollmentPdf(pages: HTMLElement[], fileName: string) {
  const [{ default: html2canvas }, { default: jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  for (let i = 0; i < pages.length; i++) {
    const el = pages[i];
    const canvas = await html2canvas(el, {
      scale: OUT_W / el.getBoundingClientRect().width,
      backgroundColor: "#ffffff",
      useCORS: true,
      logging: false,
      onclone: (_doc, clone) => {
        clone.style.boxShadow = "none";
      },
    });
    if (i > 0) pdf.addPage("a4", "portrait");
    pdf.addImage(canvas.toDataURL("image/jpeg", 0.92), "JPEG", 0, 0, A4_W_MM, A4_H_MM);
  }
  pdf.save(fileName);
}
