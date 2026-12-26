/*
 * Web Worker for Snap To Fill's camera and photo editor: everything heavy
 * happens here, off the page, so the ERP stays quick. The page sends small
 * camera frames; this follows the paper (doc-lock.js) and says what to draw and
 * when to take the photo; it also cuts, straightens and compresses the photos.
 * It's ended when the camera closes, which gives all its memory back.
 *
 * In:  { id, type: "track", bitmap | image, kind, now, canTake }   one small frame
 *      { type: "captured", ok }   the photo the lock asked for was saved (or not)
 *      { type: "step" }           a new step (still waits for a just-photographed paper to go)
 *      { type: "reset" }          start following afresh
 *      { id, type: "find", bitmap | image, kind }                  one picture, no following
 *      { id, type: "cut", bitmap, corners | null, maxSide, originalSide, quality, exact, settle }
 *             settle: the kind of paper, to check and better the corners first (doc-finder.js)
 * Out: { type: "ready" } once OpenCV has started, or { type: "failed" }
 *      { id, state, ms }          for track (see doc-lock.js); ms: how long it took
 *      { id, result }             for find: { corners, ok, sure }
 *      { id, photo, original, corners }  for cut: JPEGs; corners null = the whole picture; original only when asked
 *      { id, error }              when a job couldn't be done
 */
/* global importScripts, docFinder, docLock, OffscreenCanvas */
"use strict";

var cvReady = null, lock = null, small = null;

try {
  // ?v= : new files get past the 30-day browser cache (vendor/opencv/.htaccess).
  // OpenCV's program is a file of its own (opencv.wasm, see scripts/copy-opencv.mjs), compiled as it downloads.
  importScripts("opencv.js?v=4.12.0-2", "doc-model.js?v=3", "doc-finder.js?v=4", "doc-lock.js?v=5");
  // OpenCV's module looks like a promise but never settles as one: wait for
  // its own "started" signal instead (or for it to be up already).
  cvReady = new Promise(function (resolve, reject) {
    var waited = 0, t = 0;
    var up = function () {
      clearInterval(t);
      lock = docLock.create(self.cv);
      // The eye (see doc-finder.js). If it can't be fetched, the finder manages with measurements alone.
      fetch("doc-eye.onnx?v=2").then(function (r) { return r.ok ? r.arrayBuffer() : Promise.reject(new Error("no eye")); })
        .then(function (b) { docFinder.loadEye(self.cv, new Uint8Array(b)); })
        .catch(function () {}).then(resolve);
    };
    if (!self.cv) { reject(new Error("no OpenCV")); return; }
    if (self.cv.Mat) { up(); return; }
    t = setInterval(function () {
      waited += 50;
      if (self.cv && self.cv.Mat) up();
      else if (waited > 90000) { clearInterval(t); reject(new Error("OpenCV took too long to start")); }
    }, 50);
  });
  cvReady.then(function () { self.postMessage({ type: "ready" }); },
               function () { self.postMessage({ type: "failed" }); });
} catch (e) {
  self.postMessage({ type: "failed" });
}

/** The frame's pixels: sent as such, or read here from a small bitmap. */
function pixels(m) {
  if (m.image) return m.image;
  var b = m.bitmap;
  if (!small || small.canvas.width !== b.width || small.canvas.height !== b.height)
    small = new OffscreenCanvas(b.width, b.height).getContext("2d", { willReadFrequently: true, alpha: false });
  small.drawImage(b, 0, 0);
  b.close();
  return small.getImageData(0, 0, small.canvas.width, small.canvas.height);
}

function jpeg(source, w, h, quality) {
  var c = new OffscreenCanvas(w, h), ctx = c.getContext("2d", { alpha: false });
  if (source instanceof ImageData) ctx.putImageData(source, 0, 0);
  else ctx.drawImage(source, 0, 0, w, h);
  return c.convertToBlob({ type: "image/jpeg", quality: quality });
}
function fitted(b, side) {
  var s = Math.min(1, side / Math.max(b.width, b.height));
  return [Math.round(b.width * s), Math.round(b.height * s)];
}

/** A small copy of a full picture, to look at. */
function smallCopy(b) {
  var s = fitted(b, 480), ctx = new OffscreenCanvas(s[0], s[1]).getContext("2d", { willReadFrequently: true, alpha: false });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(b, 0, 0, s[0], s[1]);
  return ctx.getImageData(0, 0, s[0], s[1]);
}

function cut(m) {
  var b = m.bitmap, q = m.quality || 0.85, size;
  if (m.corners && m.settle) m.corners = docFinder.settle(self.cv, smallCopy(b), m.corners, m.settle).corners;
  var original = null;
  if (m.originalSide) { size = fitted(b, m.originalSide); original = jpeg(b, size[0], size[1], q); }
  if (!m.corners) {
    size = fitted(b, m.maxSide);
    return Promise.all([jpeg(b, size[0], size[1], q), original]).then(function (r) { b.close(); return r; });
  }
  // Only the paper's part of the picture is read out, not all of it.
  var W = b.width, H = b.height;
  var xs = m.corners.map(function (p) { return p[0] * W; }), ys = m.corners.map(function (p) { return p[1] * H; });
  var pad = Math.max(W, H) * 0.015 + 2;
  var x = Math.max(0, Math.floor(Math.min.apply(null, xs) - pad)), y = Math.max(0, Math.floor(Math.min.apply(null, ys) - pad));
  var w = Math.min(W, Math.ceil(Math.max.apply(null, xs) + pad)) - x, h = Math.min(H, Math.ceil(Math.max.apply(null, ys) + pad)) - y;
  var ctx = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true, alpha: false });
  ctx.drawImage(b, x, y, w, h, 0, 0, w, h);
  var flat = docFinder.flatten(self.cv, ctx.getImageData(0, 0, w, h), m.corners, m.maxSide, !!m.exact, { x: x, y: y, W: W, H: H });
  return Promise.all([jpeg(new ImageData(flat.data, flat.width, flat.height), flat.width, flat.height, q), original])
    .then(function (r) { b.close(); return r; });
}

/** The one paper in a still picture (the photo editor's Find paper). */
function findOnce(image, kind) {
  var f = docFinder.look(self.cv, image, false);
  try {
    var c = docFinder.propose(self.cv, f, kind, []).filter(function (x) { return x.why !== "edge"; })[0];
    if (!c || c.score < 0.25) return { corners: null, ok: false, sure: false };
    var at = c.q.map(function (p) { return [Math.min(1, Math.max(0, p[0] / image.width)), Math.min(1, Math.max(0, p[1] / image.height))]; });
    return { corners: at, ok: true, sure: c.score >= 0.6 };
  } finally {
    docFinder.done(f);
  }
}

self.onmessage = function (e) {
  var m = e.data || {};
  if (m.type === "reset") { if (lock) lock.reset(); return; }
  if (m.type === "step") { if (lock) lock.newStep(); return; }
  if (m.type === "captured") { if (lock) lock.captured(!!m.ok); return; }
  if (!cvReady) { self.postMessage({ id: m.id, error: "not ready" }); return; }
  cvReady.then(function () {
    if (m.type === "track") {
      var t = performance.now(), state = lock.step(pixels(m), m.kind, m.now, !!m.canTake);
      self.postMessage({ id: m.id, state: state, ms: performance.now() - t });
      return;
    }
    if (m.type === "find") { self.postMessage({ id: m.id, result: findOnce(pixels(m), m.kind) }); return; }
    if (m.type === "cut") return cut(m).then(function (r) { self.postMessage({ id: m.id, photo: r[0], original: r[1], corners: m.corners }); });
    self.postMessage({ id: m.id, error: "unknown job" });
  }).catch(function (err) {
    self.postMessage({ id: m.id, error: String((err && err.message) || err) });
  });
};
