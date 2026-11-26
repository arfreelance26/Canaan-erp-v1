/**
 * The look of the Overview Reports (Trip Overview, Journey Overview): colours,
 * how values are written, and the drawing kit (pages, section headings, tiles,
 * tables, bars, banners) on an A4 portrait jsPDF. One kit, so the two reports
 * look like one family.
 */
import type { jsPDF } from "jspdf";
import { clean, dmy } from "./report-pdf-kit";

// ============================================================== look & feel
export type RGB = [number, number, number];
export const C = {
  ink: [17, 24, 39] as RGB, body: [55, 65, 81] as RGB, muted: [107, 114, 128] as RGB, faint: [156, 163, 175] as RGB,
  line: [226, 232, 240] as RGB, soft: [248, 250, 252] as RGB, white: [255, 255, 255] as RGB,
  brand: [27, 43, 94] as RGB, brand2: [44, 72, 150] as RGB, brandTint: [232, 237, 250] as RGB, brandSoft: [178, 192, 230] as RGB,
  good: [21, 128, 61] as RGB, goodTint: [220, 252, 231] as RGB,
  bad: [190, 18, 60] as RGB, badTint: [255, 228, 230] as RGB,
  warn: [180, 83, 9] as RGB, warnTint: [254, 243, 199] as RGB,
  info: [29, 78, 216] as RGB, infoTint: [219, 234, 254] as RGB,
  grey: [100, 116, 139] as RGB, greyTint: [241, 245, 249] as RGB,
  /** Empty running: the amber of km with no load. */
  empty: [217, 119, 6] as RGB, emptyTint: [255, 247, 237] as RGB,
};
export type Tone = "good" | "bad" | "warn" | "info" | "grey" | "brand";
export const TONE: Record<Tone, [RGB, RGB]> = {
  good: [C.good, C.goodTint], bad: [C.bad, C.badTint], warn: [C.warn, C.warnTint],
  info: [C.info, C.infoTint], grey: [C.grey, C.greyTint], brand: [C.brand, C.brandTint],
};
/** Cost lines in the money charts. */
export const COST_COLORS: RGB[] = [[244, 114, 182], [251, 146, 60], [234, 179, 8], [52, 211, 153], [96, 165, 250], [167, 139, 250], [148, 163, 184], [45, 212, 191]];
/** One colour per trip of a journey (loaded legs, chips). */
export const TRIP_COLORS: RGB[] = [[44, 72, 150], [13, 148, 136], [124, 58, 237], [219, 39, 119], [2, 132, 199], [101, 163, 13]];

// ============================================================== values
export const rs = (v: number | null | undefined, dp = 0) =>
  v == null || Number.isNaN(v) ? "-"
    : `${v < 0 ? "-" : ""}Rs. ${Math.abs(v).toLocaleString("en-IN", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
export const n0 = (v: number | null | undefined, dp = 0) =>
  v == null || Number.isNaN(v) ? "-" : v.toLocaleString("en-IN", { maximumFractionDigits: dp });
export const pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? "-" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);
/** Odometer gaps under this are yard moves / rounding (backend trip_km.SHEET_GAP_MIN_KM). */
export const SMALL_GAP_KM = 20;
export const f = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

export function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso.length <= 10 ? `${iso}T00:00:00+05:30` : /[zZ]|[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "2026-11-25T10:20:00" → "25-11-2026 15:50" (IST). */
export function when(iso: string | null | undefined): string {
  if (!iso) return "-";
  if (iso.length <= 10) return dmy(iso);
  const d = toDate(iso);
  if (!d) return iso;
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${g("day")}-${g("month")}-${g("year")} ${g("hour")}:${g("minute")}`;
}

/** Time between two moments: "3 days", "5 h", "20 min". */
export function gap(a: string | null | undefined, b: string | null | undefined): string | null {
  const x = toDate(a), y = toDate(b);
  if (!x || !y) return null;
  const mins = (y.getTime() - x.getTime()) / 60000;
  if (mins < 0) return null;
  if (mins < 60) return `${Math.round(mins)} min`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h`;
  return `${Math.round(mins / 1440)} days`;
}
export function days(a: string | null | undefined, b: string | null | undefined): number | null {
  const x = toDate(a), y = toDate(b);
  return x && y ? (y.getTime() - x.getTime()) / 86400000 : null;
}

// ============================================================== drawing kit
export type TOpts = { size?: number; bold?: boolean; color?: RGB; align?: "left" | "right" | "center"; w?: number };
export type Col<R> = { h: string; w: number; a?: "left" | "right" | "center"; v: (r: R) => string;
  c?: (r: R) => RGB | undefined; b?: (r: R) => boolean; bg?: (r: R) => RGB | undefined };

/** The drawing kit on one A4 PDF (portrait, or landscape). `at.y` is the pen: every
 *  block draws at it and moves it down; `room(h)` starts a new page when h won't fit. */
export function overviewKit(pdf: jsPDF, header: string, landscape = false) {
  const W = landscape ? 297 : 210, H = landscape ? 210 : 297, M = 14, FULL = W - M * 2, TOP = 22, BOTTOM = H - 16;
  const at = { y: TOP, pageTitle: "", secNo: 0 };

  const font = (size: number, bold = false, color: RGB = C.ink) => {
    pdf.setFont("helvetica", bold ? "bold" : "normal"); pdf.setFontSize(size); pdf.setTextColor(...color);
  };
  const fitText = (t: string, w: number) => {
    if (pdf.getTextWidth(t) <= w) return t;
    let c = t;
    while (c.length > 1 && pdf.getTextWidth(`${c}...`) > w) c = c.slice(0, -1);
    return `${c}...`;
  };
  const T = (s: string, x: number, y: number, o: TOpts = {}) => {
    font(o.size ?? 8, o.bold, o.color ?? C.ink);
    let t = clean(s);
    if (o.w) t = fitText(t, o.w);
    pdf.text(t, x, y, { align: o.align ?? "left" });
  };
  const width = (s: string, size: number, bold = false) => { font(size, bold); return pdf.getTextWidth(clean(s)); };
  const lines = (s: string, w: number, size: number, bold = false) => {
    font(size, bold);
    return pdf.splitTextToSize(clean(s), w) as string[];
  };
  const fill = (c: RGB) => pdf.setFillColor(...c);
  const stroke = (c: RGB, w = 0.25) => { pdf.setDrawColor(...c); pdf.setLineWidth(w); };
  const box = (x: number, y: number, w: number, h: number, bg: RGB, border?: RGB, r = 2.2) => {
    fill(bg);
    if (border) { stroke(border); pdf.roundedRect(x, y, w, h, r, r, "FD"); } else pdf.roundedRect(x, y, w, h, r, r, "F");
  };
  const chip = (x: number, y: number, label: string, tone: Tone | [RGB, RGB], size = 7) => {
    const [fg, bg] = Array.isArray(tone) ? tone : TONE[tone];
    const w = width(label, size, true) + 5;
    fill(bg); pdf.roundedRect(x, y - size * 0.36 - 1.2, w, size * 0.36 + 2.6, 1.6, 1.6, "F");
    T(label, x + 2.5, y, { size, bold: true, color: fg });
    return w;
  };
  const dot = (x: number, y: number, r: number, c: RGB, ring?: RGB) => {
    fill(c);
    if (ring) { stroke(ring, 0.6); pdf.circle(x, y, r, "FD"); } else pdf.circle(x, y, r, "F");
  };
  const tick = (x: number, y: number, c: RGB = C.white) => {
    stroke(c, 0.5); pdf.line(x - 1, y, x - 0.3, y + 0.8); pdf.line(x - 0.3, y + 0.8, x + 1.1, y - 0.8);
  };
  const arrow = (x1: number, y: number, x2: number, c: RGB, w = 0.4) => {
    stroke(c, w); pdf.line(x1, y, x2 - 1.2, y);
    fill(c); pdf.triangle(x2, y, x2 - 1.8, y - 1.1, x2 - 1.8, y + 1.1, "F");
  };
  const dashed = (x1: number, y1: number, x2: number, y2: number, c: RGB, w = 0.2, dash: [number, number] = [0.8, 0.8]) => {
    stroke(c, w); pdf.setLineDashPattern(dash, 0); pdf.line(x1, y1, x2, y2); pdf.setLineDashPattern([], 0);
  };

  // ------------------------------------------------ pages
  const chrome = () => {
    fill(C.brand); pdf.rect(0, 0, W, 2.2, "F");
    T("CANAAN GLOBAL INTERNATIONAL", M, 9.5, { size: 6.5, bold: true, color: C.muted });
    T(header, W - M, 9.5, { size: 6.5, color: C.muted, align: "right" });
    stroke(C.line); pdf.line(M, 12, W - M, 12);
  };
  const addPage = () => { pdf.addPage(); chrome(); at.y = TOP; };
  const room = (h: number) => {
    if (at.y + h <= BOTTOM) return;
    addPage();
    if (at.pageTitle) { T(`${at.pageTitle} (continued)`, M, at.y, { size: 9, bold: true, color: C.muted }); at.y += 6; }
  };
  /** A numbered section heading: a fresh page, unless `inline` and `need` mm fit here. */
  const section = (title: string, subtitle: string, inline = false, need = 40) => {
    at.secNo += 1;
    if (!inline || at.y + need > BOTTOM) addPage(); else at.y += 6;
    at.pageTitle = title;
    dot(M + 4, at.y + 1.2, 4, C.brand);
    T(String(at.secNo), M + 4, at.y + 2.6, { size: 9, bold: true, color: C.white, align: "center" });
    T(title, M + 11, at.y + 3, { size: 14, bold: true, color: C.ink });
    at.y += 8;
    for (const l of lines(subtitle, FULL - 11, 8)) { T(l, M + 11, at.y, { size: 8, color: C.muted }); at.y += 3.8; }
    at.y += 3;
  };
  const sub = (label: string, color: RGB = C.brand, right?: string) => {
    room(26);   // never a heading alone at the foot of a page
    const L = label.toUpperCase();
    T(L, M, at.y + 2, { size: 7.5, bold: true, color });
    const rw = right ? width(right, 7, true) + 3 : 0;
    stroke(C.line); pdf.line(M + width(L, 7.5, true) + 3, at.y + 1, W - M - rw, at.y + 1);
    if (right) T(right, W - M, at.y + 2, { size: 7, bold: true, color: C.muted, align: "right" });
    at.y += 6.5;
  };
  const note = (s: string, color: RGB = C.muted, size = 7.5) => {
    for (const l of lines(s, FULL, size)) { room(4); T(l, M, at.y, { size, color }); at.y += size * 0.45; }
    at.y += 1.5;
  };
  const emptyState = (s: string) => {
    room(12);
    box(M, at.y, FULL, 10, C.soft, C.line);
    T(s, M + FULL / 2, at.y + 6.2, { size: 8, color: C.muted, align: "center", w: FULL - 6 });
    at.y += 14;
  };
  const banner = (s: string, tone: Tone, right?: string) => {
    const [fg, bg] = TONE[tone];
    const ls = lines(s, FULL - (right ? 50 : 10), 8.5, true);
    const h = 6 + ls.length * 3.8;
    room(h + 4);
    box(M, at.y, FULL, h, bg);
    fill(fg); pdf.roundedRect(M, at.y, 1.6, h, 0.8, 0.8, "F");
    ls.forEach((l, i) => T(l, M + 5, at.y + 5.4 + i * 3.8, { size: 8.5, bold: true, color: fg }));
    if (right) T(right, W - M - 4, at.y + 5.4, { size: 8.5, bold: true, color: fg, align: "right" });
    at.y += h + 4;
  };

  /** A plain table that flows over pages. */
  function table<R>(rows: R[], cols: Col<R>[], total?: string[], totalColor?: RGB) {
    const sum = cols.reduce((s, c) => s + c.w, 0);
    const ws = cols.map((c) => (c.w * FULL) / sum);
    const ax = (x: number, i: number, a: "left" | "right" | "center") => (a === "right" ? x + ws[i] - 2 : a === "center" ? x + ws[i] / 2 : x + 2);
    const head = () => {
      fill(C.brandTint); pdf.roundedRect(M, at.y, FULL, 6.5, 1.5, 1.5, "F");
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        T(c.h.toUpperCase(), ax(x, i, a), at.y + 4.3, { size: 6.2, bold: true, color: C.brand, align: a, w: ws[i] - 3 });
        x += ws[i];
      });
      at.y += 7.5;
    };
    room(Math.min(8 + rows.length * 6.2 + (total ? 8 : 0), 70)); head();
    rows.forEach((r, ri) => {
      if (at.y + 6.2 > BOTTOM) { addPage(); head(); }
      const bg = cols[0].bg?.(r);
      if (bg) { fill(bg); pdf.rect(M, at.y - 1, FULL, 6.2, "F"); } else if (ri % 2) { fill(C.soft); pdf.rect(M, at.y - 1, FULL, 6.2, "F"); }
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        T(c.v(r), ax(x, i, a), at.y + 3.2, { size: 7.5, bold: c.b?.(r), color: c.c?.(r) ?? C.body, align: a, w: ws[i] - 3 });
        x += ws[i];
      });
      at.y += 6.2;
    });
    if (total) {
      room(8);
      stroke(C.brand, 0.4); pdf.line(M, at.y - 0.6, W - M, at.y - 0.6);
      let x = M;
      cols.forEach((c, i) => {
        const a = c.a ?? "left";
        if (total[i]) T(total[i], ax(x, i, a), at.y + 3.6, { size: 7.8, bold: true, color: i === total.length - 1 && totalColor ? totalColor : C.ink, align: a, w: a === "left" ? FULL : ws[i] - 3 });
        x += ws[i];
      });
      at.y += 7;
    }
    at.y += 3;
  }

  /** Horizontal bars to compare a few figures. */
  const bars = (items: { label: string; value: number | null; color: RGB; text?: string }[]) => {
    const max = Math.max(1, ...items.map((i) => Math.abs(i.value ?? 0)));
    const lw = 44, bw = FULL - lw - 30;
    for (const it of items) {
      room(8);
      T(it.label, M, at.y + 3.6, { size: 7.5, color: C.body, w: lw - 2 });
      fill(C.greyTint); pdf.roundedRect(M + lw, at.y, bw, 5, 1.2, 1.2, "F");
      if (it.value) { fill(it.color); pdf.roundedRect(M + lw, at.y, Math.max(2, (bw * Math.abs(it.value)) / max), 5, 1.2, 1.2, "F"); }
      T(it.text ?? (it.value != null ? n0(it.value) : "-"), W - M, at.y + 3.8, { size: 8, bold: true, color: C.ink, align: "right" });
      at.y += 7.5;
    }
    at.y += 3;
  };

  /** Small figure tiles in a row. */
  const tiles = (items: { label: string; value: string; tone?: Tone; hint?: string }[], h = 18) => {
    room(h + 3);
    const gapX = 3, w = (FULL - gapX * (items.length - 1)) / items.length;
    items.forEach((t, i) => {
      const x = M + i * (w + gapX);
      const [fg, bg] = t.tone ? TONE[t.tone] : [C.ink, C.soft];
      box(x, at.y, w, h, t.tone ? bg : C.soft, t.tone ? undefined : C.line);
      T(t.label.toUpperCase(), x + 3, at.y + 5, { size: 6, bold: true, color: t.tone ? fg : C.muted, w: w - 6 });
      T(t.value, x + 3, at.y + 11.5, { size: 12, bold: true, color: t.tone ? fg : C.ink, w: w - 6 });
      if (t.hint) T(t.hint, x + 3, at.y + 15.8, { size: 6.3, color: t.tone ? fg : C.muted, w: w - 6 });
    });
    at.y += h + 4;
  };

  /** The footer on every page. */
  const footer = (left: string) => {
    const total = pdf.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
      pdf.setPage(i);
      stroke(C.line); pdf.line(M, H - 11, W - M, H - 11);
      T(left, M, H - 6.5, { size: 6.3, color: C.faint });
      T(`${i} / ${total}`, W - M, H - 6.5, { size: 7, bold: true, color: C.muted, align: "right" });
    }
  };

  return { pdf, W, H, M, FULL, TOP, BOTTOM, at, font, fitText, T, width, lines, fill, stroke, box, chip, dot, tick, arrow, dashed,
    chrome, addPage, room, section, sub, note, emptyState, banner, table, bars, tiles, footer };
}
export type OverviewKit = ReturnType<typeof overviewKit>;
