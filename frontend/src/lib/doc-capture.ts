/**
 * The trip documents (Invoice, CAB, DAB, LR) as images, drawn exactly as their
 * own Download buttons draw them — so the Trip Overview Report can put each on a
 * page of its own. Browser only.
 */
import type { ReactElement } from "react";
import type { jsPDF } from "jspdf";

export async function toDataUrl(url: string): Promise<string> {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    return await new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => resolve(url);
      r.readAsDataURL(blob);
    });
  } catch {
    return url;
  }
}

export const companyLogo = async () => toDataUrl(`${window.location.origin}/companylogo.png`);

/** A whole HTML page, laid out off screen, and the element `selector` drawn to a canvas. */
export async function captureHtml(html: string, selector: string, width = 960, height = 1600): Promise<HTMLCanvasElement | null> {
  const { default: html2canvas } = await import("html2canvas");
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const iframe = document.createElement("iframe");
  iframe.style.cssText = `position:fixed;top:-9999px;left:-9999px;width:${width}px;height:${height}px;border:none;visibility:hidden;`;
  document.body.appendChild(iframe);
  try {
    await new Promise<void>((resolve, reject) => {
      iframe.onload = () => resolve();
      iframe.onerror = () => reject(new Error("iframe failed to load"));
      iframe.src = url;
    });
    await new Promise((r) => setTimeout(r, 1200));   // fonts and the logo
    const el = (iframe.contentDocument?.querySelector(selector) as HTMLElement | null) ?? iframe.contentDocument?.body;
    if (!el) return null;
    el.style.margin = "0";
    el.style.boxShadow = "none";
    return await html2canvas(el, { scale: 2, useCORS: true, logging: false, backgroundColor: "#ffffff" });
  } finally {
    document.body.removeChild(iframe);
    URL.revokeObjectURL(url);
  }
}

/** Stylesheets without oklch/lab colours (html2canvas can't read those) — as the invoice download does. */
function safeCSS(): string {
  return Array.from(document.styleSheets)
    .filter((ss) => {
      try {
        const t = Array.from(ss.cssRules).map((r) => r.cssText).join("");
        return !t.includes("oklch") && !t.includes("lab(");
      } catch {
        return false;
      }
    })
    .flatMap((ss) => {
      try { return Array.from(ss.cssRules).map((r) => r.cssText); } catch { return []; }
    })
    .join("\n");
}

/** A React invoice (BillOfSupplyInvoice / TransportMemoInvoice / TaxInvoice) drawn to a canvas. */
export async function captureReact(node: ReactElement, selector = "#invoice-a4-root"): Promise<HTMLCanvasElement | null> {
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;top:-9999px;left:-9999px;width:850px;";
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(node));
    await new Promise((r) => setTimeout(r, 50));
    const el = (host.querySelector(selector) as HTMLElement | null) ?? (host.firstElementChild as HTMLElement | null);
    if (!el) return null;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<base href="${window.location.origin}/" />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>*,*::before,*::after{box-sizing:border-box}body{margin:0}${safeCSS()}</style>
</head><body>${el.outerHTML}</body></html>`;
    return await captureHtml(html, selector, 850, 2400);
  } finally {
    root.unmount();
    document.body.removeChild(host);
  }
}

/** A captured document on a new page, scaled to fit between `top` and `bottom` (mm). */
export function addImagePage(pdf: jsPDF, canvas: HTMLCanvasElement, top: number, bottom: number) {
  const pageW = pdf.internal.pageSize.getWidth();
  const room = bottom - top;
  let w = pageW - 16;
  let h = (canvas.height * w) / canvas.width;
  if (h > room) {
    h = room;
    w = (canvas.width * h) / canvas.height;
  }
  pdf.addImage(canvas.toDataURL("image/jpeg", 0.92), "JPEG", (pageW - w) / 2, top, w, h);
}
