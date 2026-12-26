// Checks Snap To Fill's paper finder (public/vendor/opencv/doc-finder.js) and
// lock (doc-lock.js)
// on drawn test frames: finds a tilted sheet and a pump slip, refuses a cut-off,
// distant or missing paper, and straightens a sheet.
// Then on real camera pictures in scripts/doc-detect-photos/ (kept out of git:
// they show people's rooms), each also mirrored, darker, brighter and noisy.
// Each is judged by the outline the lock settles
// on over a short burst of frames (hand shake, camera noise), as staff see it.
// Last, a fake camera plays scenes through the lock, a frame every
// 110 ms as in the app, and counts the photos taken: hand shake, someone
// walking past, the window light changing, papers swapped, a paper nudged.
// Add one: <name>.rgba.gz (raw RGBA, gzipped) + <name>.json
// { width, height, kind, corners: the paper's corners as 0..1, sure?: expected }.
// Run: npm run -s check:doc-detect
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cvModule = require(join(root, "node_modules/@techstark/opencv-js/dist/opencv.js"));
const finder = require(join(root, "public/vendor/opencv/doc-finder.js"));
const locks = require(join(root, "public/vendor/opencv/doc-lock.js"));

// OpenCV's module looks like a promise but never settles as one: wait for Mat.
await new Promise((resolve, reject) => {
  const t0 = Date.now();
  const t = setInterval(() => {
    if (cvModule.Mat) { clearInterval(t); resolve(); }
    else if (Date.now() - t0 > 60000) { clearInterval(t); reject(new Error("OpenCV didn't start")); }
  }, 20);
});
const cv = cvModule;
// PART=2/6: only that share of the fake camera scenes (no pictures); PART=0/6:
// everything but the scenes. Run by check-doc-detect-all.mjs side by side.
const PART = process.env.PART ? process.env.PART.split("/").map(Number) : null;

finder.loadEye(cv, readFileSync(join(root, "public/vendor/opencv/doc-eye.onnx")));

/** What the lock says about a picture held in front of the camera for a second (frames: other ones, for a shake). */
function shown(img, kind, frames) {
  const lock = locks.create(cv);
  let st = null;
  for (let k = 0; k < 12; k++) st = lock.step(frames ? frames(k) : img, kind, k * 110, false);
  return st;
}

let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
function frame(W, H, quad) {
  const data = new Uint8ClampedArray(W * H * 4);
  const inside = (x, y) => {
    let c = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const [xi, yi] = quad[i], [xj, yj] = quad[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 60 + rand() * 20;
    if (quad.length && inside(x, y)) v = y % 14 < 2 ? 90 : 225 + rand() * 15;
    const i = (y * W + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v;
    data[i + 3] = 255;
  }
  return { width: W, height: H, data };
}

const W = 480, H = 270;
const sheet = [[190, 40], [300, 50], [292, 215], [180, 205]];
const cases = [
  ["tilted trip sheet", frame(W, H, sheet), "sheet", (r) => r.ok && Math.abs(r.corners[0][0] - 190 / W) < 0.02 && Math.abs(r.corners[2][1] - 215 / H) < 0.02],
  ["pump slip", frame(W, H, [[215, 20], [265, 20], [265, 250], [215, 250]]), "diesel", (r) => r.ok],
  ["corner cut off", frame(W, H, [[190, 0], [300, 0], [300, 200], [190, 200]]), "sheet", (r) => !r.ok && r.reason === "edge"],
  ["too far away", frame(W, H, [[230, 120], [260, 120], [260, 160], [230, 160]]), "sheet", (r) => !r.ok],
  ["nothing there", frame(W, H, []), "sheet", (r) => !r.ok && r.reason === "none"],
  // The only paper there: it's the one meant, wherever it is.
  ["off to one side", frame(W, H, [[25, 40], [125, 40], [125, 200], [25, 200]]), "sheet", (r) => r.ok],
];
let failed = 0;
for (const [name, img, kind, pass] of cases) {
  const r = shown(img, kind);
  if (!pass(r)) { failed++; console.error(`✗ ${name}: ${JSON.stringify(r)}`); }
}
const found = shown(frame(W, H, sheet), "sheet");
const flat = finder.flatten(cv, frame(1280, 720, sheet.map(([x, y]) => [(x * 1280) / W, (y * 720) / H])), found.corners, 1920);
const tall = flat.height / flat.width;
if (!(tall > 1.35 && tall < 1.65)) { failed++; console.error(`✗ straightened sheet is ${flat.width}×${flat.height}`); }

function shake(src, w, h, dx, dy) {
  const o = new Uint8ClampedArray(src.length);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(h - 1, Math.max(0, y - dy));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(w - 1, Math.max(0, x - dx)), a = (y * w + x) * 4, b = (sy * w + sx) * 4;
      o[a] = src[b] + (rand() - 0.5) * 10; o[a + 1] = src[b + 1] + (rand() - 0.5) * 10; o[a + 2] = src[b + 2] + (rand() - 0.5) * 10; o[a + 3] = 255;
    }
  }
  return o;
}

// Real pictures: a paper must be found, inside the real one, covering most of it.
let photos = 0;
const photoDir = join(root, "scripts/doc-detect-photos");
const polyArea = (q) => Math.abs(q.reduce((a, p, i) => { const n = q[(i + 1) % 4]; return a + p[0] * n[1] - n[0] * p[1]; }, 0)) / 2;
if (existsSync(photoDir) && !(PART && PART[0])) {
  for (const f of readdirSync(photoDir).filter((n) => n.endsWith(".json"))) {
    const m = JSON.parse(readFileSync(join(photoDir, f), "utf8"));
    const raw = new Uint8ClampedArray(gunzipSync(readFileSync(join(photoDir, f.replace(/\.json$/, ".rgba.gz")))));
    const { width: PW, height: PH } = m;
    const variants = {
      as_taken: [raw, false],
      mirrored: [(() => { const o = new Uint8ClampedArray(raw.length); for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) for (let c = 0; c < 4; c++) o[(y * PW + x) * 4 + c] = raw[(y * PW + (PW - 1 - x)) * 4 + c]; return o; })(), true],
      darker: [raw.map((v, i) => (i % 4 === 3 ? v : v * 0.75)), false],
      brighter: [raw.map((v, i) => (i % 4 === 3 ? v : Math.min(255, v * 1.2 + 10))), false],
      noisy: [raw.map((v, i) => (i % 4 === 3 ? v : v + (rand() - 0.5) * 24)), false],
    };
    const real = m.corners.map(([x, y]) => [x * PW, y * PH]);
    const xs = real.map((p) => p[0]), ys = real.map((p) => p[1]);
    const SLACK = m.slack ?? 12;
    for (const [name, [data, mirrored]] of Object.entries(variants)) {
      photos++;
      // A slightly shaking hand and camera grain, as in life; then the careful look before the cut.
      const r = shown(null, m.kind, (k) => { const d = shake(data, PW, PH, Math.round(Math.sin(k) * 1.6), Math.round(Math.cos(k * 0.7) * 1.6)); return { width: PW, height: PH, data: d }; });
      if (r.ok && m.sure !== false) r.corners = finder.settle(cv, { width: PW, height: PH, data }, r.corners, m.kind).corners;
      let got = r.corners && r.corners.map(([x, y]) => [(mirrored ? 1 - x : x) * PW, y * PH]);
      // A clear picture: every corner on the paper's corners (within SLACK).
      // A hard one: the outline's middle on the paper and about its size; its
      // edges may run onto glare the camera can't separate from the paper, and
      // that's fine because its photo isn't cut (not sure).
      const mid = got && [got.reduce((a, p) => a + p[0], 0) / 4, got.reduce((a, p) => a + p[1], 0) / 4];
      const inside = got && (m.sure === false
        ? mid[0] >= Math.min(...xs) && mid[0] <= Math.max(...xs) && mid[1] >= Math.min(...ys) && mid[1] <= Math.max(...ys)
        : got.every(([x, y]) => x >= Math.min(...xs) - SLACK && x <= Math.max(...xs) + SLACK && y >= Math.min(...ys) - SLACK && y <= Math.max(...ys) + SLACK));
      const cover = got ? polyArea(got) / polyArea(real) : 0;
      const sureRight = m.sure == null || !!r.sure === m.sure;
      // A hard picture only has to land on the paper: its photo isn't cut (not sure).
      if (!r.ok || !inside || cover < (m.sure === false ? 0.35 : 0.6) || cover > 1.6 || !sureRight || (m.slack && got.some((p) => !real.some((c) => Math.hypot(c[0] - p[0], c[1] - p[1]) <= m.slack)))) {
        failed++;
        console.error(`✗ ${f} (${name}): ${r.ok ? "" : "not found, "}${inside ? "" : "outside the paper, "}${sureRight ? "" : `sure should be ${m.sure}, `}covers ${Math.round(cover * 100)}% ${m.slack ? JSON.stringify(got && got.map((p) => p.map(Math.round))) : ""}`);
      }
    }
  }
}

// ---- The fake camera ----
const FW = 480, FH = 270, STEP = 110;
function fill(d, x0, y0, x1, y1, rgb) {
  for (let y = Math.max(0, y0); y < Math.min(FH, y1); y++) for (let x = Math.max(0, x0); x < Math.min(FW, x1); x++) {
    const i = (y * FW + x) * 4; d[i] = rgb[0]; d[i + 1] = rgb[1]; d[i + 2] = rgb[2];
  }
}
function grain(d, a) { for (let i = 0; i < d.length; i++) if (i % 4 !== 3) d[i] = d[i] + (rand() - 0.5) * a; }
function light(d, x0, y0, x1, y1, k) { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * FW + x) * 4; for (let c = 0; c < 3; c++) d[i + c] = d[i + c] * k; } }
/** A desk: wood-ish squares and a couple of coloured things lying about. */
function desk() {
  const d = new Uint8ClampedArray(FW * FH * 4);
  for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) {
    const i = (y * FW + x) * 4, v = 70 + (((x >> 4) + (y >> 4)) % 2) * 8 + rand() * 10;
    d[i] = v * 0.9; d[i + 1] = v * 0.8; d[i + 2] = v * 0.7; d[i + 3] = 255;
  }
  fill(d, 20, 20, 90, 60, [150, 40, 40]); fill(d, 400, 190, 470, 260, [40, 90, 150]);
  return d;
}
/** A paper with its own writing (so two papers look different). */
function drawPaper(d, q, writing) {
  const inside = (x, y) => { let c = false; for (let i = 0, j = 3; i < 4; j = i++) { const [xi, yi] = q[i], [xj, yj] = q[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const X0 = Math.min(...xs), X1 = Math.max(...xs), Y0 = Math.min(...ys), Y1 = Math.max(...ys);
  for (let y = Y0 | 0; y <= Y1; y++) for (let x = X0 | 0; x <= X1; x++) {
    if (!inside(x, y)) continue;
    const i = (y * FW + x) * 4, u = (x - X0) / (X1 - X0), w = (y - Y0) / (Y1 - Y0);
    const v = writing(u, w) ? 70 : 228 + rand() * 12;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
}
const writingA = (u, w) => (w > 0.08 && w < 0.2 && u > 0.1 && u < 0.9) || (Math.floor(w * 20) % 3 === 0 && u > 0.1 && u < 0.6 && w > 0.3 && Math.floor(w * 80) % 4 === 0);
const writingB = (u, w) => (u > 0.55 && u < 0.9 && w > 0.5 && w < 0.85) || (w > 0.25 && w < 0.3 && u > 0.1 && u < 0.5) || (u > 0.1 && u < 0.35 && w > 0.6 && w < 0.9 && Math.floor(u * 60) % 3 === 0);
const A = [[180, 35], [300, 42], [296, 232], [176, 226]], B = [[200, 40], [318, 36], [322, 228], [204, 232]];
const jig = (q) => q.map((p) => [p[0] + Math.round((rand() - 0.5) * 2), p[1] + Math.round((rand() - 0.5) * 2)]);

const heldPath = join(photoDir, "held-card-window.rgba.gz");
const held = existsSync(heldPath) ? new Uint8ClampedArray(gunzipSync(readFileSync(heldPath))) : null;
// The same room with the card and hand painted out: the camera sees it empty
// first, then the card held up (it learns the room, see doc-finder.js).
const roomPath = join(photoDir, "held-card-window.bg.rgba.gz");
const emptyRoom = held && existsSync(roomPath) ? new Uint8ClampedArray(gunzipSync(readFileSync(roomPath))) : null;
const CARD = [[221, 83], [334, 86], [337, 246], [222, 246]], HAND = [[150, 190], [262, 185], [268, 270], [150, 270]];
const inPoly = (q, x, y) => { let c = false; for (let i = 0, j = q.length - 1; i < q.length; j = i++) { const [xi, yi] = q[i], [xj, yj] = q[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
// The second card (a green back cover along its right, a green wall behind), in its own room.
const spinePath = join(photoDir, "card-green-spine.rgba.gz"), spineRoomPath = join(photoDir, "card-green-spine.bg.rgba.gz");
const spine = existsSync(spinePath) && existsSync(spineRoomPath) ? { card: new Uint8ClampedArray(gunzipSync(readFileSync(spinePath))), room: new Uint8ClampedArray(gunzipSync(readFileSync(spineRoomPath))) } : null;
const SPINE = [[265, 67], [381, 74], [382, 245], [258, 240]];
const SPINE_HAND = [[352, 136], [395, 134], [432, 175], [424, 215], [440, 270], [395, 270], [380, 210], [350, 195]];
const spineMask = spine && Uint8Array.from({ length: FW * FH }, (_, i) => (inPoly(SPINE, i % FW, (i / FW) | 0) || inPoly(SPINE_HAND, i % FW, (i / FW) | 0) ? 1 : 0));
function spineInRoom(dx, dy) {
  const o = new Uint8ClampedArray(spine.room);
  for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) {
    const sx = x - dx, sy = y - dy;
    if (sx < 0 || sy < 0 || sx >= FW || sy >= FH || !spineMask[sy * FW + sx]) continue;
    for (let c = 0; c < 3; c++) o[(y * FW + x) * 4 + c] = spine.card[(sy * FW + sx) * 4 + c];
  }
  return o;
}
const heldMask = emptyRoom && Uint8Array.from({ length: FW * FH }, (_, i) => (inPoly(CARD, i % FW, (i / FW) | 0) || inPoly(HAND, i % FW, (i / FW) | 0) ? 1 : 0));
// The room stays put; the card and hand move by dx, dy (flip: the card
// mirrored, standing in for the next bill).
function inRoom(dx, dy, flip) {
  const o = new Uint8ClampedArray(emptyRoom);
  for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) {
    const sx = x - dx, sy = y - dy;
    if (sx < 0 || sy < 0 || sx >= FW || sy >= FH || !heldMask[sy * FW + sx]) continue;
    const fx = flip && inPoly(CARD, sx, sy) ? 221 + 337 - sx : sx;
    const a = (y * FW + x) * 4, b = (sy * FW + fx) * 4;
    o[a] = held[b]; o[a + 1] = held[b + 1]; o[a + 2] = held[b + 2];
  }
  return o;
}

const bookPath = join(photoDir, "yellow-book.rgba.gz");
const book = existsSync(bookPath) ? new Uint8ClampedArray(gunzipSync(readFileSync(bookPath))) : null;

const scenes = {
  "the empty room, then the card held up against the window: a cut photo on the card's corners": emptyRoom && { kind: "diesel", frames: 75, photos: 1, cutOn: CARD, make: (t) => {
    if (t < 15) { const d = new Uint8ClampedArray(emptyRoom); grain(d, 10); return d; }
    const d = inRoom(Math.round(Math.sin(t * 0.9) * 2 + (rand() - 0.5) * 2), Math.round(Math.cos(t * 0.7) * 2 + (rand() - 0.5) * 2)); grain(d, 10); return d; } },
  "the same, someone pacing right behind the card": emptyRoom && { kind: "diesel", frames: 80, photos: 1, cutOn: CARD, near: 25 /* the corner under the thumb is a guess */, make: (t) => {
    if (t < 12) { const d = new Uint8ClampedArray(emptyRoom); grain(d, 10); return d; }
    const d = inRoom(Math.round((rand() - 0.5) * 4), Math.round((rand() - 0.5) * 4));
    if (t >= 14 && t < 45) { const px = 345 + ((t - 14) % 10) * 8; fill(d, px, 20, px + 40, 270, [50, 45, 55]); } grain(d, 10); return d; } },
  "the card, taken away, then the next card: two photos": emptyRoom && { kind: "diesel", frames: 110, photos: 2, make: (t) => {
    const d = t < 12 || (t >= 50 && t < 68) ? new Uint8ClampedArray(emptyRoom) : inRoom(Math.round((rand() - 0.5) * 4), Math.round((rand() - 0.5) * 4), t >= 68);
    grain(d, 10); return d; } },
  "the same, a very shaky hand": emptyRoom && { kind: "diesel", frames: 80, photos: 1, cutOn: CARD, make: (t) => {
    if (t < 12) { const d = new Uint8ClampedArray(emptyRoom); grain(d, 10); return d; }
    const d = inRoom(Math.round(Math.sin(t * 1.3) * 4 + (rand() - 0.5) * 3), Math.round(Math.cos(t * 1.1) * 4 + (rand() - 0.5) * 3)); grain(d, 10); return d; } },
  "card with a green spine, up from the start": spine && { kind: "diesel", frames: 50, photos: 1, cutOn: SPINE, near: 10, make: () => {
    const d = shake(spine.card, FW, FH, Math.round((rand() - 0.5) * 4), Math.round((rand() - 0.5) * 4)); grain(d, 10); return d; } },
  "card with a green spine, after the empty room": spine && { kind: "diesel", frames: 65, photos: 1, cutOn: SPINE, near: 10, make: (t) => {
    const d = t < 14 ? new Uint8ClampedArray(spine.room) : spineInRoom(Math.round((rand() - 0.5) * 4), Math.round((rand() - 0.5) * 4)); grain(d, 10); return d; } },
  "a yellow printed book, phone in a shaking hand": book && { kind: "other", w: 292, h: 480, frames: 50, photos: 1, cutOn: [[104, 122], [242, 154], [224, 367], [37, 329]], near: 10, make: (t) => {
    const d = shake(book, 292, 480, Math.round(Math.sin(t) * 2 + (rand() - 0.5) * 3), Math.round(Math.cos(t * 0.8) * 2 + (rand() - 0.5) * 3)); grain(d, 10); return d; } },
  "a yellow bill on a desk": { kind: "other", frames: 45, photos: 1, cutOn: [[180, 45], [300, 48], [297, 225], [178, 222]], near: 8, make: () => {
    const d = desk(); const q = [[180, 45], [300, 48], [297, 225], [178, 222]]; drawPaper(d, q, writingA);
    for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) if (inPoly(q, x, y)) { const i = (y * FW + x) * 4; d[i + 2] *= 0.5; d[i + 1] *= 0.92; }
    grain(d, 8); return d; } },
  "card held up against a window: hand shake, someone walks past, the light changes": held && { ifCut: CARD, kind: "diesel", frames: 70, photos: 1, make: (t) => {
    const d = shake(held, FW, FH, Math.round(Math.sin(t * 0.9) * 2 + (rand() - 0.5) * 2), Math.round(Math.cos(t * 0.7) * 2 + (rand() - 0.5) * 2));
    if (t >= 8 && t < 30) { const px = 10 + (t - 8) * 6; fill(d, px, 30, px + 45, 270, [45, 40, 50]); }
    if (t >= 34 && t < 46) light(d, 300, 0, 470, 200, 0.8);
    grain(d, 10); return d; } },
  "card held up, a very shaky hand": held && { ifCut: CARD, kind: "diesel", frames: 70, photos: 1, make: (t) => {
    const d = shake(held, FW, FH, Math.round(Math.sin(t * 1.3) * 4 + (rand() - 0.5) * 3), Math.round(Math.cos(t * 1.1) * 4 + (rand() - 0.5) * 3)); grain(d, 10); return d; } },
  "card held up under flickering tube lights": held && { ifCut: CARD, kind: "diesel", frames: 60, photos: 1, make: () => {
    const d = shake(held, FW, FH, Math.round((rand() - 0.5) * 3), Math.round((rand() - 0.5) * 3)), k = 0.9 + rand() * 0.2;
    for (let i = 0; i < d.length; i++) if (i % 4 !== 3) d[i] = d[i] * k; grain(d, 10); return d; } },
  "card held up, someone pacing right behind it": held && { ifCut: CARD, kind: "diesel", frames: 70, photos: 1, make: (t) => {
    const d = shake(held, FW, FH, Math.round((rand() - 0.5) * 3), Math.round((rand() - 0.5) * 3));
    if (t >= 5 && t < 40) { const px = 340 + ((t - 5) % 12) * 6; fill(d, px, 20, px + 40, 270, [50, 45, 55]); } grain(d, 10); return d; } },
  "a sheet on a desk, taken away, then the next": { kind: "sheet", frames: 90, photos: 2, make: (t) => {
    const d = desk(); if (t < 38) drawPaper(d, jig(A), writingA); else if (t >= 48) drawPaper(d, jig(B), writingB);
    if (t >= 12 && t < 25) fill(d, 330 + t * 3, 0, 380 + t * 3, 120, [200, 190, 60]); grain(d, 8); return d; } },
  "the next sheet slid straight over the first": { kind: "sheet", frames: 80, photos: 2, make: (t) => {
    const d = desk(); drawPaper(d, jig(t < 36 ? A : B), t < 36 ? writingA : writingB); grain(d, 8); return d; } },
  "the same sheet left there and nudged after its photo": { kind: "sheet", frames: 80, photos: 1, make: (t) => {
    const d = desk(), o = t > 40 ? Math.min(40, (t - 40) * 3) : 0; drawPaper(d, A.map((p) => [p[0] + o, p[1] + Math.round(o / 4)]), writingA); grain(d, 8); return d; } },
  "a sheet slid across, then held still (photo only after it stops)": { kind: "sheet", frames: 70, photos: 1, notBefore: 3500, make: (t) => {
    const d = desk(), o = t < 30 ? (t - 15) * 4 : 60; drawPaper(d, A.map((p) => [p[0] + o, p[1]]), writingA); grain(d, 8); return d; } },
  "the camera's brightness drifting while a sheet is held": { kind: "sheet", frames: 45, photos: 1, make: (t) => {
    const d = desk(); drawPaper(d, A, writingA); const k = 1 + 0.25 * Math.sin(t / 4); for (let i = 0; i < d.length; i++) if (i % 4 !== 3) d[i] = d[i] * k; grain(d, 8); return d; } },
  "a sheet held at a tilt": { kind: "sheet", frames: 45, photos: 1, make: () => { const d = desk(); drawPaper(d, [[170, 60], [300, 30], [318, 220], [190, 245]], writingA); grain(d, 8); return d; } },
  "a long pump slip": { kind: "diesel", frames: 45, photos: 1, make: () => { const d = desk(); drawPaper(d, [[215, 15], [268, 17], [266, 255], [213, 253]], writingB); grain(d, 8); return d; } },
  "the trip sheet left in view after its photo moves the camera on to Diesel bills: not taken again": { kind: "sheet", frames: 60, photos: 1, newStepAfterPhoto: true, make: () => { const d = desk(); drawPaper(d, jig(A), writingA); grain(d, 8); return d; } },
  "nothing held up, things moving in the room": { kind: "diesel", frames: 50, photos: 0, make: (t) => { const d = desk(); fill(d, 100 + t * 4, 50, 160 + t * 4, 200, [180, 170, 160]); grain(d, 10); return d; } },
};
// A sheet with a dark printed heading band: the outline must take in the
// band (a cut photo would lose the heading).
{
  const d = desk(); drawPaper(d, A, writingA); grain(d, 8);
  const r = shown({ width: FW, height: FH, data: d }, "sheet");
  const top = r.corners && Math.min(r.corners[0][1], r.corners[1][1]) * FH;
  if (!r.ok || !r.sure || Math.abs(top - 35) > 6) { failed++; console.error(`✗ sheet with a heading band: top found at ${top && top.toFixed(0)}, should be about 35`); }
}

// A phone held upright: a tall picture. A sheet is found whole; a long slip on
// the trip sheet step gives the "shape" tip, never a piece of the slip.
for (let k = 0; k < 6 && !(PART && PART[0]); k++) {
  const TW = 270, TH = 480, tall = (q) => { const f = frame(TW, TH, q); for (let i = 0; i < f.data.length; i++) if (i % 4 !== 3) f.data[i] += (rand() - 0.5) * 14; return f; };
  const slip = shown(tall([[78 + k, 45], [187 + k, 46], [186 + k, 420], [77 + k, 418]]), "sheet");
  if (slip.ok) { failed++; console.error(`✗ long slip on the trip sheet step, tall picture: a piece was taken ${JSON.stringify(slip.corners)}`); }
  const page = shown(tall([[33, 71 + k], [240, 74 + k], [237, 375 + k], [31, 371 + k]]), "sheet");
  if (!page.ok || Math.abs(page.corners[0][0] * TW - 33) > 5 || Math.abs(page.corners[2][1] * TH - 375 - k) > 5) { failed++; console.error("✗ a sheet in a tall picture isn't found whole"); }
}

// The cut-out has the paper's true proportions: an A4 page (1.414) seen from
// several angles, through cameras a little wider and narrower than assumed.
for (const [tiltX, tiltY, f] of [[0, 0, 0.85], [35, 0, 0.85], [-30, 20, 0.85], [25, -25, 0.78], [40, 10, 0.95]]) {
  const a = (tiltX * Math.PI) / 180, b = (tiltY * Math.PI) / 180;
  const px = [[-0.5, -0.707], [0.5, -0.707], [0.5, 0.707], [-0.5, 0.707]].map(([x, y]) => {
    const y1 = y * Math.cos(a), z1 = y * Math.sin(a), x2 = x * Math.cos(b) + z1 * Math.sin(b), z2 = 3 - x * Math.sin(b) + z1 * Math.cos(b);
    return [540 + (x2 / z2) * f * 1920, 960 + (y1 / z2) * f * 1920];
  });
  const r = finder.trueRatio(px, 1080, 1920);
  if (Math.abs(r - 1.414) > 0.07) { failed++; console.error(`✗ true proportions, tilted ${tiltX}/${tiltY}: ${r.toFixed(2)}, should be 1.41`); }
}

let played = 0;
for (const [i, [name, sc]] of Object.entries(scenes).entries()) {
  if (!sc || (PART && i % PART[1] !== PART[0] - 1)) continue;
  played++;
  seed = ((+process.env.SEED || 7) * 7919 + i * 104729) % 2147483646 + 1;
  const lock = locks.create(cv), shots = [];
  for (let f = 0; f < sc.frames; f++) {
    const picture = { width: sc.w ?? FW, height: sc.h ?? FH, data: sc.make(f) };
    const st = lock.step(picture, sc.kind, f * STEP, true);
    if (st.capture) {
      shots.push(f * STEP); lock.captured(true); if (sc.newStepAfterPhoto) lock.newStep();
      if (st.capture.cut) st.capture.corners = finder.settle(cv, picture, st.capture.corners, sc.kind).corners;   // as the worker does before cutting
      // Cut to the card: every corner within 20 px of the card's own (the
      // one under the thumb is hidden, so a little slack).
      if (sc.ifCut && st.capture.cut) {   // may be kept whole, but never cut wrongly
        const off = Math.max(...st.capture.corners.map(([x, y], i) => Math.hypot(x * FW - sc.ifCut[i][0], y * FH - sc.ifCut[i][1])));
        if (off > 25) { failed++; console.error(`✗ fake camera, ${name}: cut in the wrong place, ${off.toFixed(0)} px off`); }
      }
      if (sc.cutOn) {
        const c = st.capture.corners.map(([x, y]) => [x * (sc.w ?? FW), y * (sc.h ?? FH)]);
        const off = Math.max(...c.map((p, i) => Math.hypot(p[0] - sc.cutOn[i][0], p[1] - sc.cutOn[i][1])));
        if (!st.capture.cut || off > (sc.near ?? 20)) { failed++; console.error(`✗ fake camera, ${name}: ${st.capture.cut ? `cut, but a corner is ${off.toFixed(0)} px off: ${JSON.stringify(c.map((p) => p.map(Math.round)))}` : "the whole picture was kept, not cut"}`); }
      }
    }
  }
  if (shots.length !== sc.photos || (sc.notBefore && shots.some((t) => t < sc.notBefore))) {
    failed++;
    console.error(`✗ fake camera, ${name}: ${shots.length} photo(s), wanted ${sc.photos}${shots.length ? ` (at ${shots.map((t) => (t / 1000).toFixed(1) + " s").join(", ")})` : ""}`);
  }
}

if (failed) { console.error(`✗ ${failed} paper finder check(s) failed.`); process.exit(1); }
console.log(`✓ Paper finder checks out: ${cases.length + 1} drawn cases, ${photos} real pictures${photos ? "" : " (none here)"}, ${played} fake camera scenes.`);
process.exit(0);
