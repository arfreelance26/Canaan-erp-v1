/*
 * Snap To Fill's paper finder (third generation, 2026-12-26). Plain script,
 * loaded by doc-detect.worker.js next to OpenCV, and by the checks under Node.
 *
 * One frame in, a few candidate papers out, best first (propose):
 *   1. Print is wiped out (morphological closing), so a page, or a newspaper it
 *      lies on, becomes one even surface and only real borders are left.
 *   2. Many outlines are gathered: even areas at several brightness levels,
 *      strongly coloured areas, closed edges, and straight edges in pairs
 *      (corners are where they meet, so a finger over one doesn't matter).
 *   3. fit() measures each one's evidence side by side; judge() turns that into
 *      a score with a small learnt model (doc-model.js), trained on thousands
 *      of crowded scenes to tell the paper that's meant from everything else.
 *   4. The best ones get their sides tried elsewhere too (a white page on white
 *      pages hides an edge), and are fitted to the real edges.
 * doc-lock.js then follows one of them over time.
 *
 * Corners here are in pixels of the working picture: top-left, top-right,
 * bottom-right, bottom-left. flatten() cuts a photo out and straightens it.
 */
(function (root) {
  "use strict";
  var MODELS = typeof module === "object" && module.exports ? require("./doc-model.js") : root.docModel;
  var MAX_AREA = 0.93,
    ANGLE_MIN = 60,
    ANGLE_MAX = 120;
  var ROOM_DIFF = 25; // differs from the room by more than this: in front of it
  var ROOM_KNOWN = 4; // a spot seen agreeing this many frames is known
  var ROOM_SURE = 40; // ... and seen agreeing this many (4 s): surely the room
  var ROOM_READY = 8; // frames before the room is used
  var ROOM_MOVED = 0.45; // more of the picture than this differs: the camera moved
  var ROOM_HOLD = 30; // frames a spot where a paper was seen is left out of the room
  var ROOM_LINES = 6; // straight pieces of that outline kept, across and up-down

  function dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  }

  /** Four points as top-left, top-right, bottom-right, bottom-left. */
  function order(pts) {
    var bySum = pts.slice().sort(function (a, b) {
      return a[0] + a[1] - (b[0] + b[1]);
    });
    var byDiff = pts.slice().sort(function (a, b) {
      return a[1] - a[0] - (b[1] - b[0]);
    });
    return [bySum[0], byDiff[0], bySum[3], byDiff[3]];
  }

  function angle(p, a, b) {
    var v1 = [a[0] - p[0], a[1] - p[1]],
      v2 = [b[0] - p[0], b[1] - p[1]];
    var c = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1]) || 1);
    return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
  }

  function cornersSquare(q) {
    for (var i = 0; i < 4; i++) {
      var a = angle(q[i], q[(i + 3) % 4], q[(i + 1) % 4]);
      if (a < ANGLE_MIN || a > ANGLE_MAX) return false;
    }
    return true;
  }

  /** Opposite sides of a paper run nearly parallel (a tilted camera makes one
   *  pair lean together a little): 1 when parallel, less the more they lean. */
  function parallel(q) {
    function lean(a, b, c, d) {
      var t1 = Math.atan2(b[1] - a[1], b[0] - a[0]),
        t2 = Math.atan2(c[1] - d[1], c[0] - d[0]);
      var dt = (Math.abs(t1 - t2) * 180) / Math.PI;
      if (dt > 180) dt = 360 - dt;
      return Math.max(0.4, 1 - dt / 40);
    }
    return lean(q[0], q[1], q[2], q[3]) * lean(q[0], q[3], q[2], q[1]);
  }

  function polyArea(q) {
    var s = 0;
    for (var i = 0; i < 4; i++) {
      var j = (i + 1) % 4;
      s += q[i][0] * q[j][1] - q[j][0] * q[i][1];
    }
    return Math.abs(s) / 2;
  }

  /** Long side over short side. */
  function ratio(q) {
    var w = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2;
    var h = (dist(q[0], q[3]) + dist(q[1], q[2])) / 2;
    return Math.max(w, h) / Math.max(1, Math.min(w, h));
  }

  /** Paper-shaped for the step: a page, a tall pump slip, or any bill. */
  function shapeFits(q, kind) {
    var r = ratio(q);
    if (kind === "sheet") return r >= 1.05 && r <= 2.0;
    if (kind === "diesel") return r >= 1.2 && r <= 5.0;
    return r <= 5.0;
  }

  /** g lies along e: close to its line all the way, and mostly overlapping it. */
  function alongside(g, e) {
    var ln = lineLen(e) || 1,
      ux = (e[2] - e[0]) / ln,
      uy = (e[3] - e[1]) / ln;
    var d1 = Math.abs((g[0] - e[0]) * uy - (g[1] - e[1]) * ux),
      d2 = Math.abs((g[2] - e[0]) * uy - (g[3] - e[1]) * ux);
    if (Math.max(d1, d2) > 3) return false;
    var t1 = (g[0] - e[0]) * ux + (g[1] - e[1]) * uy,
      t2 = (g[2] - e[0]) * ux + (g[3] - e[1]) * uy;
    var lo = Math.max(0, Math.min(t1, t2)),
      hi = Math.min(ln, Math.max(t1, t2));
    return hi - lo >= 0.7 * Math.abs(t2 - t1);
  }

  function lineLen(g) {
    return Math.hypot(g[2] - g[0], g[3] - g[1]);
  }

  /** Pieces of one straight edge (broken by print, a finger or glare) joined into one line. */
  function mergeLines(list) {
    var L = list.map(function (g) {
      return g.slice();
    });
    var ang = function (g) {
      var a = Math.atan2(g[3] - g[1], g[2] - g[0]) % Math.PI;
      return a < 0 ? a + Math.PI : a;
    };
    // Longest first, so short pieces join on to the long lines.
    L.sort(function (a, b) {
      return lineLen(b) - lineLen(a);
    });
    var changed = true;
    while (changed) {
      changed = false;
      for (var i = 0; i < L.length; i++) {
        for (var j = i + 1; j < L.length; j++) {
          var p = L[i],
            q = L[j];
          var da = Math.abs(ang(p) - ang(q));
          da = Math.min(da, Math.PI - da);
          if (da > (5 * Math.PI) / 180) continue;
          var ln = lineLen(p),
            ux = (p[2] - p[0]) / ln,
            uy = (p[3] - p[1]) / ln;
          var d1 = Math.abs((q[0] - p[0]) * uy - (q[1] - p[1]) * ux);
          var d2 = Math.abs((q[2] - p[0]) * uy - (q[3] - p[1]) * ux);
          var t2 = (q[0] - p[0]) * ux + (q[1] - p[1]) * uy,
            t3 = (q[2] - p[0]) * ux + (q[3] - p[1]) * uy;
          var gap = Math.max(0, Math.min(t2, t3) - ln, -Math.max(t2, t3));
          if (gap > 60) continue;
          // A slightly tilted edge drifts off the line over a long gap.
          if (Math.max(d1, d2) > 2.5 + 0.035 * gap) continue;
          var t0 = Math.min(0, t2, t3),
            t1 = Math.max(ln, t2, t3);
          L[i] = [p[0] + ux * t0, p[1] + uy * t0, p[0] + ux * t1, p[1] + uy * t1];
          L.splice(j, 1);
          j = i; // look again from just after the grown line
          changed = true;
        }
      }
    }
    return L;
  }

  function cross(a, b) {
    var x1 = a[0],
      y1 = a[1],
      x2 = a[2],
      y2 = a[3],
      x3 = b[0],
      y3 = b[1],
      x4 = b[2],
      y4 = b[3];
    var d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(d) < 1e-6) return null;
    var e = x1 * y2 - y1 * x2,
      f = x3 * y4 - y3 * x4;
    return [(e * (x3 - x4) - (x1 - x2) * f) / d, (e * (y3 - y4) - (y1 - y2) * f) / d];
  }

  function median(a) {
    var s = a.slice().sort(function (x, y) {
      return x - y;
    });
    return s[s.length >> 1];
  }

  function insideQuad(q, x, y) {
    var c = false;
    for (var i = 0, j = 3; i < 4; j = i++) {
      var xi = q[i][0],
        yi = q[i][1],
        xj = q[j][0],
        yj = q[j][1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  /** Four-cornered outlines from closed shapes in the edge picture (a clean paper on a table). */
  function outlineQuads(cv, f, minArea) {
    var bw = new cv.Mat(),
      contours = new cv.MatVector(),
      hier = new cv.Mat(),
      out = [];
    var k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    var frame = f.W * f.H;
    try {
      cv.dilate(f.edges, bw, k);
      cv.findContours(bw, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (var i = 0; i < contours.size(); i++) {
        var c = contours.get(i),
          area = cv.contourArea(c);
        if (area >= frame * minArea && area <= frame * MAX_AREA) {
          var hull = new cv.Mat();
          cv.convexHull(c, hull, false, true);
          var peri = cv.arcLength(hull, true),
            eps = [0.02, 0.03, 0.045, 0.06];
          for (var e = 0; e < eps.length; e++) {
            var ap = new cv.Mat();
            cv.approxPolyDP(hull, ap, eps[e] * peri, true);
            if (ap.rows === 4) {
              var d = ap.data32S;
              out.push(
                order([
                  [d[0], d[1]],
                  [d[2], d[3]],
                  [d[4], d[5]],
                  [d[6], d[7]],
                ]),
              );
              ap.delete();
              break;
            }
            ap.delete();
          }
          hull.delete();
        }
        c.delete();
      }
    } finally {
      bw.delete();
      contours.delete();
      hier.delete();
      k.delete();
    }
    return out;
  }

  /** Outlines of strongly coloured papers (a yellow booklet, a pink bill) from
   *  their colour alone: the main colours in the middle of the picture, each
   *  one's area with the print on it filled in, and its four corners. Lines
   *  from things around the paper can't pull these off. */
  function colourQuads(cv, f, minArea) {
    var W = f.W,
      H = f.H,
      n = W * H,
      count = new Uint32Array(1024),
      out = [];
    for (var y = Math.round(H * 0.15); y < H * 0.85; y += 2)
      for (var x = Math.round(W * 0.15); x < W * 0.85; x += 2) {
        var i = y * W + x,
          a = f.A[i],
          b = f.B[i];
        if (f.L[i] >= 70 && Math.hypot(a - 128, b - 128) >= 20) count[(a >> 3) * 32 + (b >> 3)]++;
      }
    var used = [];
    for (var round = 0; round < 3; round++) {
      var top = -1;
      for (var c = 0; c < 1024; c++) {
        if (count[c] < ((n * 0.49) / 4) * 0.04 || (top >= 0 && count[c] <= count[top])) continue;
        if (
          used.some(function (u) {
            return Math.abs((u >> 5) - (c >> 5)) <= 2 && Math.abs((u & 31) - (c & 31)) <= 2;
          })
        )
          continue;
        top = c;
      }
      if (top < 0) break;
      used.push(top);
      var ma = (top >> 5) * 8 + 4,
        mb = (top & 31) * 8 + 4,
        px = new Uint8Array(n);
      for (i = 0; i < n; i++) if (Math.abs(f.A[i] - ma) + Math.abs(f.B[i] - mb) < 26 && f.L[i] >= 55) px[i] = 255;
      var m = cv.matFromArray(H, W, cv.CV_8UC1, px),
        contours = new cv.MatVector(),
        hier = new cv.Mat();
      var k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)),
        k7 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(7, 7));
      try {
        cv.morphologyEx(m, m, cv.MORPH_CLOSE, k7);
        cv.morphologyEx(m, m, cv.MORPH_OPEN, k5);
        cv.findContours(m, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
        for (var z = 0; z < contours.size(); z++) {
          var ct = contours.get(z),
            area = cv.contourArea(ct);
          if (area >= n * minArea && area <= n * MAX_AREA) {
            var hull = new cv.Mat();
            cv.convexHull(ct, hull, false, true);
            // A paper fills its own outline; a patterned cloth doesn't.
            if (area >= cv.contourArea(hull) * 0.85) {
              var peri = cv.arcLength(hull, true),
                eps = [0.015, 0.02, 0.03, 0.045, 0.06];
              for (var e = 0; e < eps.length; e++) {
                var ap = new cv.Mat();
                cv.approxPolyDP(hull, ap, eps[e] * peri, true);
                var four = ap.rows === 4;
                if (four) {
                  var d = ap.data32S;
                  out.push(
                    order([
                      [d[0], d[1]],
                      [d[2], d[3]],
                      [d[4], d[5]],
                      [d[6], d[7]],
                    ]),
                  );
                }
                ap.delete();
                if (four) break;
              }
            }
            hull.delete();
          }
          ct.delete();
        }
      } finally {
        m.delete();
        contours.delete();
        hier.delete();
        k5.delete();
        k7.delete();
      }
    }
    return out;
  }

  /** The colour of a spot, averaged over 3 x 3 so camera grain doesn't count; null off the picture. */
  function spot(f, x, y) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 1 || y < 1 || x >= f.W - 1 || y >= f.H - 1) return null;
    var l = 0,
      a = 0,
      b = 0;
    for (var j = -1; j <= 1; j++)
      for (var i = -1; i <= 1; i++) {
        var k = (y + j) * f.W + x + i;
        l += f.L[k];
        a += f.A[k];
        b += f.B[k];
      }
    return [l / 9, a / 9, b / 9];
  }

  /** How different two spots look, colour counting more than brightness; -1 off the picture. */
  function apart(f, x1, y1, x2, y2) {
    var p = spot(f, x1, y1),
      q = spot(f, x2, y2);
    return p && q ? Math.abs(p[0] - q[0]) + 1.5 * (Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])) : -1;
  }

  /** Slides each side onto the real edge: look a few pixels either way for the
   *  strongest change at many points along it, and fit one straight line
   *  through the points that agree (print and fingers don't). */
  function refine(f, q) {
    var cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
      cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    var lines = q.map(function (p, i) {
      var r = q[(i + 1) % 4],
        ln = dist(p, r) || 1,
        ux = (r[0] - p[0]) / ln,
        uy = (r[1] - p[1]) / ln,
        nx = -uy,
        ny = ux;
      if ((cx - p[0]) * nx + (cy - p[1]) * ny > 0) {
        nx = -nx;
        ny = -ny;
      }
      var N = 36,
        R = 8,
        pts = [];
      for (var k = 0; k < N; k++) {
        var t = 0.03 + (0.94 * k) / (N - 1),
          x = p[0] + ux * ln * t,
          y = p[1] + uy * ln * t,
          prof = [],
          top = 0;
        for (var d = -R; d <= R; d++) {
          var a = apart(f, x + nx * (d - 2), y + ny * (d - 2), x + nx * (d + 2), y + ny * (d + 2));
          prof.push(a);
          if (a > top) top = a;
        }
        if (top < 14) continue;
        // Every clear peak, not only the strongest: print near the edge may be stronger.
        for (var e = 1; e < prof.length - 1; e++) {
          if (prof[e] < 14 || prof[e] < top * 0.45 || prof[e] < prof[e - 1] || prof[e] <= prof[e + 1]) continue;
          var den = prof[e - 1] - 2 * prof[e] + prof[e + 1],
            sub = den ? (0.5 * (prof[e - 1] - prof[e + 1])) / den : 0;
          pts.push({ k: k, t: t, d: e - R + Math.max(-0.5, Math.min(0.5, sub)), w: Math.min(1, prof[e] / 50) });
        }
      }
      var best = null;
      for (var g = 0; g < pts.length; g++)
        for (var h = g + 1; h < pts.length; h++) {
          if (pts[h].t - pts[g].t < 0.35) continue;
          var sl = (pts[h].d - pts[g].d) / (pts[h].t - pts[g].t),
            ba = pts[g].d - sl * pts[g].t;
          if (Math.abs(ba) > R || Math.abs(ba + sl) > R) continue;
          var sum = 0;
          for (var m = 0; m < pts.length; m++) if (Math.abs(pts[m].d - ba - sl * pts[m].t) <= 1.2) sum += 0.5 + 0.5 * pts[m].w;
          if (!best || sum > best.sum) best = { sum: sum, ba: ba, sl: sl };
        }
      if (!best) return p.concat(r);
      var on = pts.filter(function (o) {
          return Math.abs(o.d - best.ba - best.sl * o.t) <= 1.5;
        }),
        rows = {};
      on.forEach(function (o) {
        rows[o.k] = 1;
      });
      if (Object.keys(rows).length < N * 0.4) return p.concat(r);
      var st = 0,
        sd = 0,
        stt = 0,
        std = 0,
        c = on.length;
      on.forEach(function (o) {
        st += o.t;
        sd += o.d;
        stt += o.t * o.t;
        std += o.t * o.d;
      });
      var s2 = (c * std - st * sd) / Math.max(1e-6, c * stt - st * st),
        b2 = (sd - s2 * st) / c;
      return [p[0] + nx * b2, p[1] + ny * b2, r[0] + nx * (b2 + s2), r[1] + ny * (b2 + s2)];
    });
    var out = [0, 1, 2, 3].map(function (i) {
      return cross(lines[(i + 3) % 4], lines[i]);
    });
    if (
      out.some(function (o, i) {
        return !o || dist(o, q[i]) > 14;
      }) ||
      !cornersSquare(out)
    )
      return q;
    return out;
  }

  function room() {
    return {
      L: null,
      A: null,
      B: null,
      n: null,
      keep: null,
      prev: null,
      still: null,
      frames: 0,
      ok: false,
      moved: 0,
      off: 0,
      empty: [],
      seenEmpty: false,
    };
  }

  function roomDiff(r, f, i, off) {
    return Math.abs(f.L[i] - off - r.L[i]) + 1.5 * (Math.abs(f.A[i] - r.A[i]) + Math.abs(f.B[i] - r.B[i]));
  }

  /** The camera's brightness may have changed since: the typical difference. */
  function roomOffset(r, f) {
    var d = [];
    for (var i = 0; i < f.L.length; i += 37) if (r.n[i] >= ROOM_KNOWN) d.push(f.L[i] - r.L[i]);
    return d.length > 50 ? median(d) : 0;
  }

  /** What's in front of the room: 255 in front, 0 room, 128 not known. */
  function roomCompare(cv, r, f) {
    if (!r || !r.ok || !r.L || r.L.length !== f.L.length) return null;
    var off = roomOffset(r, f),
      n = f.L.length,
      fg = new Uint8Array(n);
    for (var i = 0; i < n; i++) fg[i] = r.n[i] < ROOM_KNOWN ? 128 : roomDiff(r, f, i, off) > ROOM_DIFF ? 255 : 0;
    f.solid = r.n;
    // Clean it: a camera shaking by a pixel or two leaves thin slivers along
    // every edge in the room; opening removes them, closing fills specks.
    var m = cv.matFromArray(
      f.H,
      f.W,
      cv.CV_8UC1,
      fg.map(function (v) {
        return v === 255 ? 255 : 0;
      }),
    );
    var k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)),
      k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    var e = new cv.Mat(),
      near = new cv.Mat();
    try {
      cv.morphologyEx(m, m, cv.MORPH_OPEN, k5);
      cv.morphologyEx(m, m, cv.MORPH_CLOSE, k5);
      var md = m.data;
      for (i = 0; i < n; i++) if (fg[i] !== 128) fg[i] = md[i];
      // Its outline joins the picture's own edges.
      cv.Canny(m, e, 50, 150, 3, false);
      cv.bitwise_or(f.edges, e, f.edges);
      f.roomEdges = e.clone();
      cv.dilate(f.edges, near, k3);
      f.near = new Uint8Array(near.data);
    } finally {
      m.delete();
      k5.delete();
      k3.delete();
      e.delete();
      near.delete();
    }
    return fg;
  }

  /** Learn the room from this frame, leaving out where papers were found.
   *  paperSeen: a paper was found in this frame. */
  function roomLearn(r, f, quads, paperSeen) {
    var n = f.L.length,
      W = f.W,
      i;
    if (!r.L || r.L.length !== n) {
      r.L = Float32Array.from(f.L);
      r.A = Float32Array.from(f.A);
      r.B = Float32Array.from(f.B);
      r.n = new Uint8Array(n);
      r.keep = new Uint8Array(n);
      r.prev = Uint8Array.from(f.L);
      r.still = new Uint8Array(n);
      r.frames = 0;
      r.ok = false;
      r.moved = 0;
      r.empty = [];
      r.seenEmpty = false;
    }
    // The room is trusted only once it's been seen with no paper in it (most
    // of a second's frames): a card held up since the camera started would
    // otherwise be partly learnt as the room.
    r.empty.push(!paperSeen);
    if (r.empty.length > 12) r.empty.shift();
    if (!r.seenEmpty && r.empty.length >= 12 && r.empty.filter(Boolean).length >= ROOM_READY) r.seenEmpty = true;
    // Where a paper was seen lately isn't learnt: a card held up from the
    // start, missed now and then, mustn't become part of the room.
    var skip = r.keep;
    for (i = 0; i < n; i++) if (skip[i]) skip[i]--;
    quads.forEach(function (q) {
      if (!q) return;
      var cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
        cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
      var e = q.map(function (p) {
        return [cx + (p[0] - cx) * 1.06, cy + (p[1] - cy) * 1.06];
      });
      var x0 = Math.max(0, Math.floor(Math.min(e[0][0], e[1][0], e[2][0], e[3][0]))),
        x1 = Math.min(W - 1, Math.ceil(Math.max(e[0][0], e[1][0], e[2][0], e[3][0])));
      var y0 = Math.max(0, Math.floor(Math.min(e[0][1], e[1][1], e[2][1], e[3][1]))),
        y1 = Math.min(f.H - 1, Math.ceil(Math.max(e[0][1], e[1][1], e[2][1], e[3][1])));
      for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) if (insideQuad(e, x, y)) skip[y * W + x] = ROOM_HOLD;
    });
    var off = roomOffset(r, f),
      known = 0,
      differ = 0,
      prev = r.prev,
      still = r.still,
      last = r.lastOff || 0;
    for (i = 0; i < n; i++) {
      // How long this spot has looked the same, frame to frame.
      if (Math.abs(f.L[i] - off - (prev[i] - last)) < 10) {
        if (still[i] < 255) still[i]++;
      } else still[i] = 0;
      prev[i] = f.L[i];
      if (skip[i]) continue;
      var d = roomDiff(r, f, i, off);
      if (r.n[i] >= ROOM_KNOWN && i % 7 === 0) {
        known++;
        if (d > ROOM_DIFF) differ++;
      }
      // Agrees: learn. Differs, away from any paper, but has stayed the same
      // for half a second: the light changed (a cloud over the window), so
      // catch up quickly. Differs and keeps changing: someone walking by;
      // hardly learnt, so the spot they leave doesn't look new.
      var a = d <= ROOM_DIFF ? 0.1 : r.n[i] < ROOM_KNOWN ? 0.5 : still[i] >= 5 ? 0.2 : 0.005;
      r.L[i] += a * (f.L[i] - off - r.L[i]);
      r.A[i] += a * (f.A[i] - r.A[i]);
      r.B[i] += a * (f.B[i] - r.B[i]);
      if (d <= ROOM_DIFF && r.n[i] < 255) r.n[i]++;
    }
    r.lastOff = off;
    // Most of the picture differs, frame after frame: the camera itself moved.
    if (known > 200 && differ / known > ROOM_MOVED) {
      if (++r.moved >= 3) {
        r.L = null;
        r.ok = false;
        r.seenEmpty = false;
        return;
      }
    } else r.moved = 0;
    r.frames++;
    r.ok = r.seenEmpty && r.frames >= ROOM_READY && known > 200;
  }

  /** A paper's true height / width, seen at an angle (after Zhang & He's
   *  whiteboard scanning): its corners in the picture and a usual camera's
   *  angle of view give its real shape. px: corners in pixels. */
  function trueRatio(px, W, H) {
    var F = 0.85 * Math.max(W, H); // phones about 0.8, webcams about 0.9
    var m = [px[0], px[1], px[3], px[2]].map(function (p) {
      return [(p[0] - W / 2) / F, (p[1] - H / 2) / F, 1];
    });
    var x3 = function (a, b) {
      return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    };
    var dot = function (a, b) {
      return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    };
    var c14 = x3(m[0], m[3]);
    var k2 = dot(c14, m[2]) / dot(x3(m[1], m[3]), m[2]),
      k3 = dot(c14, m[1]) / dot(x3(m[2], m[3]), m[1]);
    var len = function (k, p) {
      return Math.hypot(k * p[0] - m[0][0], k * p[1] - m[0][1], k - 1);
    };
    var r = len(k3, m[2]) / len(k2, m[1]);
    return isFinite(r) && r > 0.1 && r < 10 ? r : 0;
  }

  /** exact: corners placed by hand, cut right there. */
  /** view: imageData is only a part of the picture (x, y, and the whole one's W, H), to save memory. */
  function flatten(cv, imageData, corners, maxSide, exact, view) {
    var W = view ? view.W : imageData.width,
      H = view ? view.H : imageData.height,
      vx = view ? view.x : 0,
      vy = view ? view.y : 0;
    // A hair outside the found edge, so the paper's border isn't trimmed off.
    var cx = 0,
      cy = 0,
      out = exact ? 1 : 1.01;
    corners.forEach(function (p) {
      cx += p[0] / 4;
      cy += p[1] / 4;
    });
    var px = corners.map(function (p) {
      return [Math.min(W, Math.max(0, (cx + (p[0] - cx) * out) * W)), Math.min(H, Math.max(0, (cy + (p[1] - cy) * out) * H))];
    });
    var w = Math.max(dist(px[0], px[1]), dist(px[3], px[2]));
    var h = Math.max(dist(px[0], px[3]), dist(px[1], px[2]));
    // The true proportions, not the widest side by the tallest; only ever
    // stretched, so no detail is lost, and never by much (a bad corner).
    var real = trueRatio(px, W, H);
    if (real && real / (h / w) > 0.6 && real / (h / w) < 1.7) {
      if (real > h / w) h = w * real;
      else w = h / real;
    }
    var scale = Math.min(1, maxSide / Math.max(w, h));
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
    var src = cv.matFromImageData(imageData),
      dst = new cv.Mat();
    var from = cv.matFromArray(4, 1, cv.CV_32FC2, [
      px[0][0] - vx,
      px[0][1] - vy,
      px[1][0] - vx,
      px[1][1] - vy,
      px[2][0] - vx,
      px[2][1] - vy,
      px[3][0] - vx,
      px[3][1] - vy,
    ]);
    var to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
    var M = cv.getPerspectiveTransform(from, to);
    try {
      cv.warpPerspective(src, dst, M, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
      return { width: w, height: h, data: new Uint8ClampedArray(dst.data) };
    } finally {
      src.delete();
      dst.delete();
      from.delete();
      to.delete();
      M.delete();
    }
  }

  var MIN_AREA = { sheet: 0.1, diesel: 0.05, other: 0.05 },
    EDGE = 0.02;
  function at(f, a, x, y) {
    x = (x + 0.5) | 0;
    y = (y + 0.5) | 0;
    return x < 0 || y < 0 || x >= f.W || y >= f.H ? -1 : a[y * f.W + x];
  }
  /** Edges with a bar set from the picture itself; one pass of gradients. */
  function canny(cv, ch, out, share, floor) {
    var gx = new cv.Mat(),
      gy = new cv.Mat();
    cv.Sobel(ch, gx, cv.CV_16S, 1, 0);
    cv.Sobel(ch, gy, cv.CV_16S, 0, 1);
    var a = gx.data16S,
      b = gy.data16S,
      h = new Uint32Array(600),
      n = 0;
    for (var i = 1; i < a.length; i += 3) {
      var m = Math.abs(a[i]) + Math.abs(b[i]);
      h[Math.min(599, m >> 1)]++;
      n++;
    }
    var run = 0,
      hi = 0;
    for (i = 0; i < 600; i++) {
      run += h[i];
      if (run >= n * share) {
        hi = i * 2;
        break;
      }
    }
    hi = Math.max(floor || 36, Math.min(260, hi));
    cv.Canny1(gx, gy, out, hi * 0.4, hi, false);
    gx.delete();
    gy.delete();
  }
  function look(cv, img, light) {
    var W = img.width,
      H = img.height,
      src = cv.matFromImageData(img),
      rgb = new cv.Mat(),
      lab = new cv.Mat(),
      ch = new cv.MatVector(),
      e = new cv.Mat(),
      near = new cv.Mat(),
      k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    cv.GaussianBlur(rgb, rgb, new cv.Size(5, 5), 0);
    cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    cv.split(lab, ch);
    var L = ch.get(0),
      A = ch.get(1),
      B = ch.get(2);
    if (!light) {
      canny(cv, L, e, 0.92);
      cv.dilate(e, near, k3);
    }
    var f = {
      W: W,
      H: H,
      edges: light ? null : e,
      near: light ? null : new Uint8Array(near.data),
      L: new Uint8Array(L.data),
      A: new Uint8Array(A.data),
      B: new Uint8Array(B.data),
      fg: null,
      gray: L,
      rgb: rgb,
    };
    src.delete();
    lab.delete();
    ch.delete();
    A.delete();
    B.delete();
    near.delete();
    k3.delete();
    if (light) e.delete();
    return f;
  }
  /* ---- The eye ----------------------------------------------------------
   * A very small neural network (doc-eye.onnx, about 120,000 numbers, run by
   * OpenCV itself in some milliseconds) that looks at the whole picture and
   * paints where the paper that's meant is, and its border. It knows what a
   * paper among other things looks like; the exact corners still come from the
   * real edges. Without it (it couldn't be loaded) the finder works on
   * measurements alone.
   */
  var EYE = null,
    EYE_W = 192,
    EYE_H = 96,
    EYE_SHAPE = 16 / 9;
  function loadEye(cv, bytes) {
    cv.FS_createDataFile("/", "doc-eye.onnx", bytes, true, false, false);
    EYE = cv.readNet("/doc-eye.onnx");
  }
  /** f.eye: how likely each spot is on the paper (m) and on its border (b), 0..1, on a coarse grid. */
  function see(cv, f) {
    if (!EYE || f.eye || !f.rgb) return;
    var tall = f.H > f.W,
      small = new cv.Mat(),
      blob = null,
      out = null;
    // The network only knows pictures lying down: an upright one is turned (mirrored) first.
    // It also expects them 16:9; one of another shape (4:3, square) gets its edges drawn out, not squashed.
    var long = Math.max(f.W, f.H),
      short = Math.min(f.W, f.H),
      sl = Math.min(1, long / short / EYE_SHAPE),
      ss = Math.min(1, (short * EYE_SHAPE) / long),
      nl = Math.max(8, Math.round(EYE_W * sl)),
      ns = Math.max(8, Math.round(EYE_H * ss)),
      pl = (EYE_W - nl) >> 1,
      ps = (EYE_H - ns) >> 1;
    cv.resize(f.rgb, small, tall ? new cv.Size(ns, nl) : new cv.Size(nl, ns), 0, 0, cv.INTER_AREA);
    if (tall) cv.transpose(small, small);
    if (pl || ps)
      cv.copyMakeBorder(small, small, ps, EYE_H - ns - ps, pl, EYE_W - nl - pl, cv.BORDER_REPLICATE, new cv.Scalar(0, 0, 0, 0));
    try {
      blob = cv.blobFromImage(small, 1 / 255, new cv.Size(EYE_W, EYE_H), new cv.Scalar(0, 0, 0, 0), false, false, cv.CV_32F);
      EYE.setInput(blob);
      out = EYE.forward();
      var w = EYE_W / 2,
        h = EYE_H / 2,
        n = w * h,
        d = out.data32F,
        m = new Float32Array(n),
        b = new Float32Array(n),
        sum = 0,
        top = 0,
        real = 0;
      // x0..x1, y0..y1: the part of the grid that is the picture.
      var x0 = pl / 2,
        x1 = (pl + nl) / 2,
        y0 = ps / 2,
        y1 = (ps + ns) / 2;
      for (var y = 0; y < h; y++)
        for (var x = 0; x < w; x++) {
          var i = y * w + x;
          m[i] = 1 / (1 + Math.exp(-d[i]));
          b[i] = 1 / (1 + Math.exp(-d[n + i]));
          if (x + 0.5 < x0 || x + 0.5 > x1 || y + 0.5 < y0 || y + 0.5 > y1) continue;
          real++;
          sum += m[i];
          if (m[i] > top) top = m[i];
        }
      f.eye = { w: w, h: h, tall: tall, m: m, b: b, share: sum / real, top: top, x0: x0, x1: x1, y0: y0, y1: y1 };
    } finally {
      small.delete();
      if (blob) blob.delete();
      if (out) out.delete();
    }
  }
  /** The eye's answer at a spot of the working picture, between grid points. */
  function seen(f, map, x, y) {
    var e = f.eye,
      u = e.x0 + (e.tall ? y / f.H : x / f.W) * (e.x1 - e.x0) - 0.5,
      v = e.y0 + (e.tall ? x / f.W : y / f.H) * (e.y1 - e.y0) - 0.5;
    u = Math.max(0, Math.min(e.w - 1.001, u));
    v = Math.max(0, Math.min(e.h - 1.001, v));
    var i = u | 0,
      j = v | 0,
      a = u - i,
      b = v - j,
      k = j * e.w + i;
    return (map[k] * (1 - a) + map[k + 1] * a) * (1 - b) + (map[k + e.w] * (1 - a) + map[k + e.w + 1] * a) * b;
  }
  /** The painted area as four corners. */
  function eyeQuads(cv, f) {
    var e = f.eye,
      out = [];
    if (!e || e.top < 0.3) return out;
    var p = cv.matFromArray(e.h, e.w, cv.CV_32FC1, e.m),
      big = new cv.Mat(),
      bw = new cv.Mat(),
      bw8 = new cv.Mat(),
      K = 3;
    cv.resize(p, big, new cv.Size(e.w * K, e.h * K), 0, 0, cv.INTER_LINEAR);
    [0.5, 0.3, 0.7].forEach(function (th) {
      if (e.top < th) return;
      cv.threshold(big, bw, th, 255, cv.THRESH_BINARY);
      bw.convertTo(bw8, cv.CV_8U);
      var cs = new cv.MatVector(),
        hr = new cv.Mat(),
        qs = [];
      cv.findContours(bw8, cs, hr, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      for (var i = 0; i < cs.size(); i++) {
        var c = cs.get(i),
          a = cv.contourArea(c);
        if (a > e.w * e.h * K * K * 0.03) quadOf(cv, c, a, qs);
        c.delete();
      }
      cs.delete();
      hr.delete();
      qs.forEach(function (q) {
        out.push(
          order(
            q.map(function (t) {
              var u = ((t[0] + 0.5) / K - e.x0) / (e.x1 - e.x0),
                v = ((t[1] + 0.5) / K - e.y0) / (e.y1 - e.y0);
              return e.tall ? [v * f.W, u * f.H] : [u * f.W, v * f.H];
            }),
          ),
        );
      });
    });
    [p, big, bw, bw8].forEach(function (x) {
      x.delete();
    });
    return out;
  }
  /** The eye sees the paper running off the picture. */
  function cutOff(f) {
    var e = f.eye,
      rim = 0,
      i;
    if (!e || e.top <= 0.6 || e.share <= 0.05) return false;
    for (i = 0; i < 40; i++) {
      var t = (i + 0.5) / 40;
      rim += (seen(f, e.m, t * f.W, 1) > 0.5) + (seen(f, e.m, t * f.W, f.H - 1) > 0.5);
      rim += (seen(f, e.m, 1, t * f.H) > 0.5) + (seen(f, e.m, f.W - 1, t * f.H) > 0.5);
    }
    return rim / 160 > 0.04;
  }
  /** A paper can't be used as it is: why, and where. cand: this frame's outlines. Null: no paper to speak of. */
  function trouble(f, cand) {
    var e = f.eye,
      best = null;
    (cand || []).forEach(function (c) {
      var good = e ? c.eye && c.eye[4] >= 0.45 : c.ev >= 0.35;
      if (good && (!best || c.ev > best.ev)) best = c;
    });
    if (cutOff(f)) return { why: "edge", q: best && best.why === "edge" ? best.q : null };
    if (!best) return null;
    if (best.why) return { why: best.why, q: best.q };
    // Fine but for its place: too far to one side to be sure it's the one meant.
    var cx = (best.q[0][0] + best.q[2][0]) / 2 / f.W - 0.5,
      cy = (best.q[0][1] + best.q[2][1]) / 2 / f.H - 0.5;
    return Math.hypot(cx, cy) > 0.22 ? { why: "shape", q: best.q } : null;
  }
  /** How well an outline agrees with the eye: what's inside, just outside, how much of the paint it holds, its border. */
  function agree(f, q) {
    if (!f.eye) return [0, 0, 0, 0, 0, 0, 0];
    var ins = 0,
      n = 0,
      i,
      k;
    for (i = 0; i < 9; i++)
      for (k = 0; k < 9; k++) {
        var u = (i + 0.5) / 9,
          v = (k + 0.5) / 9;
        ins += seen(
          f,
          f.eye.m,
          (1 - v) * ((1 - u) * q[0][0] + u * q[1][0]) + v * ((1 - u) * q[3][0] + u * q[2][0]),
          (1 - v) * ((1 - u) * q[0][1] + u * q[1][1]) + v * ((1 - u) * q[3][1] + u * q[2][1]),
        );
        n++;
      }
    ins /= n;
    var cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
      cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4,
      far = Math.max(f.W, f.H) * 0.022,
      outer = 0,
      worst = 1,
      best = 0,
      leak = 0;
    for (i = 0; i < 4; i++) {
      var p = q[i],
        r = q[(i + 1) % 4],
        l = dist(p, r) || 1,
        nx = -(r[1] - p[1]) / l,
        ny = (r[0] - p[0]) / l,
        side = 0,
        o = 0;
      if ((cx - p[0]) * nx + (cy - p[1]) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      for (k = 0; k < 9; k++) {
        var t = 0.08 + (0.84 * k) / 8,
          x = p[0] + (r[0] - p[0]) * t,
          y = p[1] + (r[1] - p[1]) * t;
        side += seen(f, f.eye.b, x, y) / 9;
        o += seen(f, f.eye.m, x - nx * far, y - ny * far) / 9;
      }
      outer += o / 4;
      leak = Math.max(leak, o);
      best += side / 4;
      worst = Math.min(worst, side);
    }
    var area = polyArea(q) / (f.W * f.H),
      held = Math.min(1.2, (ins * area) / Math.max(0.01, f.eye.share)),
      both = (ins * area) / Math.max(0.01, area + f.eye.share - ins * area);
    return [ins, outer, leak, held, both, best, worst];
  }
  /** The edges, for a frame first looked at lightly. */
  function edges(cv, f) {
    if (f.edges) return;
    var e = new cv.Mat(),
      near = new cv.Mat(),
      k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    canny(cv, f.gray, e, 0.92);
    cv.dilate(e, near, k3);
    f.edges = e;
    f.near = new Uint8Array(near.data);
    near.delete();
    k3.delete();
  }
  /** The picture with print wiped out: closing fills dark text and thin lines on light paper. */
  function clean(cv, f) {
    var L = cv.matFromArray(f.H, f.W, cv.CV_8UC1, f.L),
      A = cv.matFromArray(f.H, f.W, cv.CV_8UC1, f.A),
      B = cv.matFromArray(f.H, f.W, cv.CV_8UC1, f.B);
    var k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(11, 11)),
      k5 = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5)),
      k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)),
      e = new cv.Mat(),
      e2 = new cv.Mat(),
      near = new cv.Mat();
    cv.morphologyEx(L, L, cv.MORPH_CLOSE, k);
    cv.morphologyEx(L, L, cv.MORPH_OPEN, k5);
    cv.blur(A, A, new cv.Size(5, 5));
    cv.blur(B, B, new cv.Size(5, 5));
    canny(cv, L, e, 0.93);
    canny(cv, A, e2, 0.95, 20);
    cv.bitwise_or(e, e2, e);
    canny(cv, B, e2, 0.95, 20);
    cv.bitwise_or(e, e2, e);
    cv.dilate(e, near, k3);
    f.cL = new Uint8Array(L.data);
    f.cA = new Uint8Array(A.data);
    f.cB = new Uint8Array(B.data);
    f.cEdges = e;
    f.cNear = new Uint8Array(near.data);
    f.mL = L;
    A.delete();
    B.delete();
    k.delete();
    k5.delete();
    k3.delete();
    e2.delete();
    near.delete();
  }
  function lum(f) {
    if (f.p95) return;
    var h = new Uint32Array(256),
      n = f.L.length;
    for (var i = 0; i < n; i += 3) h[f.cL[i]]++;
    var r = 0;
    f.p20 = 0;
    f.p95 = 255;
    for (i = 0; i < 256; i++) {
      r += h[i] * 3;
      if (!f.p20 && r >= n * 0.2) f.p20 = i;
      if (r >= n * 0.95) {
        f.p95 = i;
        break;
      }
    }
  }
  /** Quads from light regions at several brightness levels (the paper is one even blob once print is gone). */
  function levelQuads(cv, f) {
    lum(f);
    var out = [],
      bw = new cv.Mat(),
      n = f.W * f.H,
      LV = 9;
    for (var s = 0; s < LV; s++) {
      var th = f.p20 + (f.p95 - f.p20) * (0.12 + (0.85 * s) / (LV - 1));
      cv.threshold(f.mL, bw, th, 255, cv.THRESH_BINARY);
      var cs = new cv.MatVector(),
        h = new cv.Mat();
      cv.findContours(bw, cs, h, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (var i = 0; i < cs.size(); i++) {
        var c = cs.get(i),
          a = cv.contourArea(c);
        if (a > n * 0.035 && a < n * 0.92) quadOf(cv, c, a, out);
        c.delete();
      }
      cs.delete();
      h.delete();
    }
    bw.delete();
    return out;
  }
  function quadOf(cv, c, a, out) {
    var hull = new cv.Mat();
    cv.convexHull(c, hull, false, true);
    if (a >= cv.contourArea(hull) * 0.82) {
      var peri = cv.arcLength(hull, true),
        eps = [0.015, 0.025, 0.04, 0.06];
      for (var e = 0; e < 4; e++) {
        var ap = new cv.Mat();
        cv.approxPolyDP(hull, ap, eps[e] * peri, true);
        var ok = ap.rows === 4;
        if (ok) {
          var d = ap.data32S;
          out.push(
            order([
              [d[0], d[1]],
              [d[2], d[3]],
              [d[4], d[5]],
              [d[6], d[7]],
            ]),
          );
        }
        ap.delete();
        if (ok) break;
      }
    }
    hull.delete();
  }
  /** Longest straight edges of an edge picture, across and up-down. */
  function lines(cv, f, edges, keep) {
    var cs = new cv.MatVector(),
      h = new cv.Mat(),
      hz = [],
      vt = [],
      all = [];
    cv.findContours(edges, cs, h, cv.RETR_LIST, cv.CHAIN_APPROX_NONE);
    for (var i = 0; i < cs.size(); i++) {
      var c = cs.get(i);
      if (c.rows >= 30) {
        var ap = new cv.Mat();
        cv.approxPolyDP(c, ap, 1.8, false);
        var d = ap.data32S;
        for (var j = 0; j + 1 < ap.rows; j++) {
          var g = [d[j * 2], d[j * 2 + 1], d[j * 2 + 2], d[j * 2 + 3]];
          g.l = lineLen(g);
          if (g.l >= 13) all.push(g);
        }
        ap.delete();
      }
      c.delete();
    }
    cs.delete();
    h.delete();
    all.sort(function (a, b) {
      return b.l - a.l;
    });
    all = all.slice(0, 140);
    all.forEach(function (g) {
      (Math.abs(g[2] - g[0]) >= Math.abs(g[3] - g[1]) ? hz : vt).push(g);
    });
    function pick(l) {
      return mergeLines(l)
        .map(function (g) {
          g.l = lineLen(g);
          return g;
        })
        .filter(function (g) {
          return g.l >= 24;
        })
        .sort(function (a, b) {
          return b.l * cent(f, b) - a.l * cent(f, a);
        })
        .slice(0, keep);
    }
    return { hz: pick(hz), vt: pick(vt) };
  }
  function cent(f, g) {
    var mx = (g[0] + g[2]) / 2 / f.W - 0.5,
      my = (g[1] + g[3]) / 2 / f.H - 0.5;
    return 1.25 - Math.min(1, Math.hypot(mx, my) * 1.3);
  }
  function covers(g, p, q) {
    var l = dist(p, q) || 1,
      ux = (q[0] - p[0]) / l,
      uy = (q[1] - p[1]) / l,
      a = (g[0] - p[0]) * ux + (g[1] - p[1]) * uy,
      b = (g[2] - p[0]) * ux + (g[3] - p[1]) * uy;
    return Math.max(0, Math.min(l, Math.max(a, b)) - Math.max(0, Math.min(a, b))) / l;
  }
  function linePairs(f, L, out) {
    var W = f.W,
      H = f.H,
      hz = L.hz,
      vt = L.vt;
    for (var a = 0; a < hz.length; a++)
      for (var b = a + 1; b < hz.length; b++) {
        var t = hz[a],
          o = hz[b];
        if (t[1] + t[3] > o[1] + o[3]) {
          var x = t;
          t = o;
          o = x;
        }
        if ((o[1] + o[3] - t[1] - t[3]) / 2 < H * 0.12) continue;
        for (var c = 0; c < vt.length; c++)
          for (var d = c + 1; d < vt.length; d++) {
            var l = vt[c],
              r = vt[d];
            if (l[0] + l[2] > r[0] + r[2]) {
              x = l;
              l = r;
              r = x;
            }
            if ((r[0] + r[2] - l[0] - l[2]) / 2 < W * 0.09) continue;
            var q = [cross(t, l), cross(t, r), cross(o, r), cross(o, l)];
            if (!q[0] || !q[1] || !q[2] || !q[3]) continue;
            var bad = false;
            for (var i = 0; i < 4; i++) if (q[i][0] < -3 || q[i][1] < -3 || q[i][0] > W + 3 || q[i][1] > H + 3) bad = true;
            if (bad) continue;
            var cv4 = [covers(t, q[0], q[1]), covers(r, q[1], q[2]), covers(o, q[3], q[2]), covers(l, q[0], q[3])].sort();
            if (cv4[0] < 0.12 || cv4[1] < 0.35 || cv4[0] + cv4[1] + cv4[2] + cv4[3] < 2.2) continue;
            out.push(q);
          }
      }
  }
  /** Paper evidence for one outline. Sides: an edge there, on which something changes. Rim: just inside,
   *  one even colour all round (a blank margin); just outside, something else. */
  var N = 16,
    IN = 5,
    OUT = 5,
    M = N * 4,
    iL = new Uint8Array(M),
    iA = new Uint8Array(M),
    iB = new Uint8Array(M),
    oL = new Uint8Array(M),
    oA = new Uint8Array(M),
    oB = new Uint8Array(M),
    TMP = new Uint8Array(M);
  function med(a, n) {
    for (var i = 0; i < n; i++) TMP[i] = a[i];
    var s = TMP.subarray(0, n);
    s.sort();
    return s[n >> 1];
  }
  function medr(a, s, e) {
    if (e <= s) return 0;
    var t = TMP.subarray(0, e - s);
    t.set(a.subarray(s, e));
    t.sort();
    return t[(e - s) >> 1];
  }
  function fit(f, q, kind) {
    var W = f.W,
      H = f.H,
      area = polyArea(q) / (W * H);
    if (area < 0.035 || area > 0.93 || !cornersSquare(q)) return null;
    var cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
      cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4,
      e = [0, 0, 0, 0],
      weak = 0,
      n = 0,
      from = [0, 0, 0, 0, 0],
      cL = f.cL,
      cA = f.cA,
      cB = f.cB,
      cN = f.cNear,
      nr = f.near,
      fg = f.fg,
      inF = 0,
      knF = 0;
    for (var i = 0; i < 4; i++) {
      var p = q[i],
        r = q[(i + 1) % 4],
        l = dist(p, r) || 1,
        nx = -(r[1] - p[1]) / l,
        ny = (r[0] - p[0]) / l;
      if ((cx - p[0]) * nx + (cy - p[1]) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      var hit = 0,
        seen = 0;
      for (var k = 0; k < N; k++) {
        var t = 0.05 + (0.9 * k) / (N - 1),
          x = p[0] + (r[0] - p[0]) * t,
          y = p[1] + (r[1] - p[1]) * t,
          x1 = (x + nx * IN + 0.5) | 0,
          y1 = (y + ny * IN + 0.5) | 0,
          x2 = (x - nx * OUT + 0.5) | 0,
          y2 = (y - ny * OUT + 0.5) | 0;
        if (x1 < 0 || y1 < 0 || x1 >= W || y1 >= H || x2 < 0 || y2 < 0 || x2 >= W || y2 >= H) continue;
        var u = y1 * W + x1,
          v = y2 * W + x2,
          w = ((y + 0.5) | 0) * W + ((x + 0.5) | 0);
        iL[n] = cL[u];
        iA[n] = cA[u];
        iB[n] = cB[u];
        oL[n] = cL[v];
        oA[n] = cA[v];
        oB[n] = cB[v];
        n++;
        seen++;
        if (fg && fg[u] !== 128) {
          knF++;
          if (fg[u] === 255) inF++;
        }
        if (fg && fg[u] === 255 && fg[v] === 0) {
          hit++;
          continue;
        }
        if ((cN[w] || nr[w]) && Math.abs(cL[u] - cL[v]) + 1.5 * (Math.abs(cA[u] - cA[v]) + Math.abs(cB[u] - cB[v])) >= 12) hit++;
      }
      from[i + 1] = n;
      e[i] = seen < N / 2 ? 0 : hit / N;
      if (e[i] < 0.3 && ++weak > 1) return null;
    }
    if (n < N * 3) return null;
    var mL = med(iL, n),
      mA = med(iA, n),
      mB = med(iB, n),
      even = 0,
      other = 0,
      light = 0;
    // Side by side: its margin is the paper's own colour (or, a coloured spine or flowers, at least one
    // even colour); and beyond it something else. The same paper beyond: that's a printed line, not its edge.
    var sideE = [0, 0, 0, 0],
      sideO = [0, 0, 0, 0],
      sideU = [0, 0, 0, 0],
      carry = 1;
    for (i = 0; i < 4; i++) {
      var a = from[i],
        z = from[i + 1],
        c = z - a || 1,
        sL = medr(iL, a, z),
        sA = medr(iA, a, z),
        sB = medr(iB, a, z),
        ev1 = 0,
        un = 0,
        ot = 0;
      for (k = a; k < z; k++) {
        if (Math.abs(iL[k] - mL) * 0.7 + 1.6 * (Math.abs(iA[k] - mA) + Math.abs(iB[k] - mB)) < 24) ev1++;
        if (Math.abs(iL[k] - sL) * 0.7 + 1.6 * (Math.abs(iA[k] - sA) + Math.abs(iB[k] - sB)) < 20) un++;
        if (
          Math.abs(oL[k] - iL[k]) * 0.8 + 1.6 * (Math.abs(oA[k] - iA[k]) + Math.abs(oB[k] - iB[k])) > 13 &&
          Math.abs(oL[k] - mL) * 0.8 + 1.6 * (Math.abs(oA[k] - mA) + Math.abs(oB[k] - mB)) > 13
        )
          ot++;
        if (iL[k] > oL[k] + 5) light++;
      }
      sideE[i] = ev1 / c;
      sideU[i] = un / c;
      sideO[i] = ot / c;
      even += Math.max(ev1 / c, (0.8 * un) / c) / 4;
      other += ot / c / 4;
      carry *= 0.4 + 0.6 * Math.min(1, ot / c / 0.55);
    }
    light /= n;
    lum(f);
    // Paper is light, or a strong colour; phones, keyboards and bags are dark.
    var col = Math.hypot(mA - 128, mB - 128),
      bright = Math.max(0, Math.min(1, (mL - f.p20 * 0.6 - 25) / Math.max(30, (f.p95 - f.p20) * 0.65))),
      paper = Math.max(bright, mL > 75 ? Math.min(1, col / 38) * 0.95 : 0);
    var geo = Math.pow(Math.max(0.06, e[0]) * Math.max(0.06, e[1]) * Math.max(0.06, e[2]) * Math.max(0.06, e[3]), 0.25);
    var ev = geo * (0.25 + 0.75 * even) * carry * (0.35 + 0.65 * paper) * (0.7 + 0.3 * Math.min(1, light / 0.6)) * parallel(q);
    if (knF > N * 2 && inF < knF * 0.4) ev *= 0.35; // its inside is the room itself
    var far = Math.hypot(cx / W - 0.5, cy / H - 0.5),
      rel = Math.pow(Math.min(1, area / 0.35), 0.45) * (1 - 0.9 * Math.min(0.6, far)),
      why = "";
    if (
      q.some(function (p) {
        return p[0] < W * EDGE || p[1] < H * EDGE || p[0] > W * (1 - EDGE) || p[1] > H * (1 - EDGE);
      })
    )
      why = "edge";
    else if (area < (MIN_AREA[kind] || 0.05)) why = "small";
    else if (!shapeFits(q, kind) || far > 0.42) why = "shape";
    return {
      q: q,
      ev: ev,
      rel: rel,
      score: ev * rel,
      why: why,
      e: e,
      even: even,
      other: other,
      paper: paper,
      light: light,
      area: area,
      sideE: sideE,
      sideO: sideO,
      sideU: sideU,
      col: [mL, mA, mB],
    };
  }
  /** b is a's paper seen whole: a sits inside it, three sides shared, and the
   *  fourth side of b lies further out (a printed heading band or a coloured
   *  spine was cut off a). */
  function wholeOf(a, b) {
    if (b.area < a.area * 1.04 || b.area > a.area * 1.75) return false;
    var share = 0,
      out = 0;
    for (var i = 0; i < 4; i++) {
      var p = a.q[i],
        r = a.q[(i + 1) % 4],
        s = b.q[i],
        t = b.q[(i + 1) % 4],
        l = dist(s, t) || 1,
        d1 = ((p[0] - s[0]) * (t[1] - s[1]) - (p[1] - s[1]) * (t[0] - s[0])) / l,
        d2 = ((r[0] - s[0]) * (t[1] - s[1]) - (r[1] - s[1]) * (t[0] - s[0])) / l;
      if (Math.max(Math.abs(d1), Math.abs(d2)) < 6) share++;
      else if (d1 < -3 && d2 < -3) out++;
    } // clockwise corners: inside is negative
    return share === 3 && out === 1;
  }
  /** ... and the extra strip is paper: its far margin is the paper's own colour, or one even colour. */
  function stripOk(a, b) {
    var i,
      w = -1,
      m = 0;
    for (i = 0; i < 4; i++) {
      var d = dist(a.q[i], b.q[i]) + dist(a.q[(i + 1) % 4], b.q[(i + 1) % 4]);
      if (d > m) {
        m = d;
        w = i;
      }
    }
    return b.e[w] >= 0.7 && b.sideO[w] >= 0.6 && (b.sideE[w] >= 0.75 || b.sideU[w] >= 0.85);
  }
  /** The parts of b's sides beyond a are real edges too (the band ends where the paper ends). */
  function bandEnds(f, a, b) {
    var hit = 0,
      n = 0;
    for (var i = 0; i < 4; i++) {
      var s = b.q[i],
        t = b.q[(i + 1) % 4],
        p = a.q[i],
        r = a.q[(i + 1) % 4];
      [
        [s, p],
        [t, r],
      ].forEach(function (g) {
        var l = dist(g[0], g[1]);
        if (l < 6) return;
        // only pieces lying along this side
        var L = dist(s, t) || 1,
          off = Math.abs((g[1][0] - s[0]) * (t[1] - s[1]) - (g[1][1] - s[1]) * (t[0] - s[0])) / L;
        if (off > 6) return;
        var m = Math.max(3, Math.round(l / 3)),
          nx = -(t[1] - s[1]) / L,
          ny = (t[0] - s[0]) / L;
        for (var k = 0; k < m; k++) {
          var u = (k + 0.5) / m,
            x = g[0][0] + (g[1][0] - g[0][0]) * u,
            y = g[0][1] + (g[1][1] - g[0][1]) * u,
            A = spot(f, x + nx * 4, y + ny * 4),
            B = spot(f, x - nx * 4, y - ny * 4);
          n++;
          if (A && B && Math.abs(A[0] - B[0]) + 1.5 * (Math.abs(A[1] - B[1]) + Math.abs(A[2] - B[2])) >= 14) hit++;
        }
      });
    }
    return n ? hit / n : 0;
  }
  /** What the scoring model looks at: sorted per-side evidence, the face's evenness, what lies further
   *  out, and whether the shape spans two different things. All 0..1-ish, no positions of particular scenes. */
  var GX = 9,
    GY = 11,
    gl = new Uint8Array(GX * GY),
    ga = new Uint8Array(GX * GY),
    gb = new Uint8Array(GX * GY);
  function features(f, j) {
    var q = j.q,
      W = f.W,
      H = f.H,
      n = 0,
      i,
      x,
      y,
      c = j.col,
      v = [];
    for (y = 0; y < GY; y++)
      for (x = 0; x < GX; x++) {
        var u = (x + 0.5) / GX,
          t = (y + 0.5) / GY,
          px = (1 - t) * ((1 - u) * q[0][0] + u * q[1][0]) + t * ((1 - u) * q[3][0] + u * q[2][0]),
          py = (1 - t) * ((1 - u) * q[0][1] + u * q[1][1]) + t * ((1 - u) * q[3][1] + u * q[2][1]);
        var X = Math.max(0, Math.min(W - 1, (px + 0.5) | 0)),
          Y = Math.max(0, Math.min(H - 1, (py + 0.5) | 0)),
          k = Y * W + X;
        gl[n] = f.cL[k];
        ga[n] = f.cA[k];
        gb[n] = f.cB[k];
        n++;
      }
    function d(a, b) {
      return Math.abs(gl[a] - gl[b]) * 0.7 + 1.6 * (Math.abs(ga[a] - ga[b]) + Math.abs(gb[a] - gb[b]));
    }
    var same = 0;
    for (i = 0; i < n; i++)
      if (Math.abs(gl[i] - c[0]) * 0.7 + 1.6 * (Math.abs(ga[i] - c[1]) + Math.abs(gb[i] - c[2])) < 24) same++;
    // the strongest break right across the face, each way, and how far from the nearest side
    function breaks(rows) {
      var A = rows ? GY : GX,
        B = rows ? GX : GY,
        best = 0,
        at0 = 0,
        sum = 0;
      for (var a = 0; a + 1 < A; a++) {
        var h = 0;
        for (var b = 0; b < B; b++) {
          var p = rows ? a * GX + b : b * GX + a,
            r = rows ? p + GX : p + 1;
          if (d(p, r) > 14) h++;
        }
        h /= B;
        sum += h;
        if (h > best) {
          best = h;
          at0 = Math.min(a + 1, A - a - 1) / A;
        }
      }
      return [best, at0 * 2, sum / (A - 1)];
    }
    var br = breaks(true),
      bc = breaks(false);
    // further out than the rim: the same paper going on?
    var cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
      cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4,
      on = [],
      dk = [],
      inF = 0,
      kn = 0,
      roomSide = [];
    for (i = 0; i < 4; i++) {
      var p = q[i],
        r = q[(i + 1) % 4],
        l = dist(p, r) || 1,
        nx = -(r[1] - p[1]) / l,
        ny = (r[0] - p[0]) / l;
      if ((cx - p[0]) * nx + (cy - p[1]) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      var s1 = 0,
        m = 0,
        dd = 0,
        rs = 0,
        rk = 0;
      for (k = 0; k < 10; k++) {
        t = (k + 0.5) / 10;
        var bx = p[0] + (r[0] - p[0]) * t,
          by = p[1] + (r[1] - p[1]) * t;
        [10, 17].forEach(function (o) {
          var a = at(f, f.cL, bx - nx * o, by - ny * o);
          if (a < 0) return;
          m++;
          if (
            Math.abs(a - c[0]) * 0.7 +
              1.6 *
                (Math.abs(at(f, f.cA, bx - nx * o, by - ny * o) - c[1]) +
                  Math.abs(at(f, f.cB, bx - nx * o, by - ny * o) - c[2])) <
            20
          )
            s1++;
        });
        var o5 = at(f, f.L, bx - nx * 4, by - ny * 4),
          i5 = at(f, f.L, bx + nx * 4, by + ny * 4);
        if (o5 >= 0 && i5 >= 0) dd += (i5 - o5) / 10;
        if (f.fg) {
          var g = at(f, f.fg, bx + nx * 6, by + ny * 6),
            h2 = at(f, f.fg, bx - nx * 6, by - ny * 6);
          if (g >= 0 && g !== 128) {
            kn++;
            if (g === 255) inF++;
          }
          if (g === 255 && h2 >= 0 && h2 !== 128) {
            rk++;
            if (h2 === 0) rs++;
          }
        }
      }
      on.push(m ? s1 / m : 0);
      dk.push(Math.max(-1, Math.min(1, dd / 60)));
      roomSide.push(rk ? rs / rk : 0);
    }
    function up(a) {
      return a.slice().sort(function (a, b) {
        return a - b;
      });
    }
    v = v.concat(up(j.e), up(j.sideE), up(j.sideO), up(j.sideU), up(on), up(dk));
    // the weakest side's own story, together
    var w = 0;
    for (i = 1; i < 4; i++) if (j.e[i] + j.sideO[i] < j.e[w] + j.sideO[w]) w = i;
    v.push(j.e[w], j.sideE[w], j.sideO[w], j.sideU[w], on[w]);
    var ar = ratio(q),
      far = Math.hypot(cx / W - 0.5, cy / H - 0.5);
    v.push(
      same / n,
      br[0],
      br[1],
      br[2],
      bc[0],
      bc[1],
      bc[2],
      j.paper,
      j.light,
      j.area,
      Math.sqrt(j.area),
      far,
      parallel(q),
      Math.min(1, (ar - 1) / 2),
      Math.min(1, Math.hypot(c[1] - 128, c[2] - 128) / 50),
      c[0] / 255,
      (c[0] - f.p20) / Math.max(30, f.p95 - f.p20),
      j.ev,
      f.fg ? 1 : 0,
      kn ? inF / kn : 0,
      kn ? up(roomSide)[1] : 0,
      j.even,
    );
    return v.concat(j.eye || (j.eye = agree(f, q)), f.eye ? f.eye.top : 0);
  }
  /** One small network: numbers in, one out. */
  function answer(model, v) {
    var a = [],
      i,
      k;
    for (i = 0; i < model.mu.length; i++) a.push((v[i] - model.mu[i]) / model.sd[i]);
    for (var l = 0; l < 3; l++) {
      var w = model.w[l][0],
        b = model.w[l][1],
        o = [];
      for (i = 0; i < b.length; i++) {
        var s = b[i],
          r = w[i];
        for (k = 0; k < a.length; k++) s += r[k] * a[k];
        o.push(l < 2 ? Math.tanh(s) : s);
      }
      a = o;
    }
    return a[0];
  }
  /**
   * The learnt score: how surely this outline is the paper meant, 0..1 (0.5: as
   * likely as none). Two judges: one goes by what the eye sees and the
   * measurements, the other by the measurements alone. Neither can overrule the
   * other completely: an eye painting a little too much doesn't sink a paper with
   * perfect edges, and perfect edges don't make a paper of a tablet.
   */
  function judge(f, j) {
    var v = features(f, j),
      clip = function (z) {
        return Math.max(-3, Math.min(6, z));
      },
      plain = answer(MODELS.plain, v);
    j.z = f.eye ? 0.6 * clip(answer(MODELS.eye, v)) + 0.4 * clip(plain) : plain;
    j.hand = j.score;
    j.score = 1 / (1 + Math.exp(-j.z));
    if (f.fg && v[47] < 0.35 && v[46]) j.score *= 0.3;
    return j;
  }
  function iouish(a, b) {
    var m = 0;
    for (var i = 0; i < 4; i++) m = Math.max(m, dist(a[i], b[i]));
    return m;
  }
  /** Other places a side could be: slide it in and out and keep where something changes all along it. */
  function slides(f, q, i) {
    var p = q[i],
      r = q[(i + 1) % 4],
      o = q[(i + 3) % 4],
      t = q[(i + 2) % 4],
      W = f.W,
      H = f.H,
      ls = dist(p, o) || 1,
      rs = dist(r, t) || 1,
      L = (ls + rs) / 2,
      out = [],
      pr = [],
      K = 13;
    // both ends move along the neighbouring sides, so the shape stays true to its angle of view
    var from = -Math.round(L * 0.38),
      to = Math.round(L * 0.45);
    for (var d = from; d <= to; d += 2) {
      var a = d / L,
        p1 = [p[0] + (p[0] - o[0]) * a, p[1] + (p[1] - o[1]) * a],
        r1 = [r[0] + (r[0] - t[0]) * a, r[1] + (r[1] - t[1]) * a],
        l = dist(p1, r1) || 1,
        nx = -(r1[1] - p1[1]) / l,
        ny = (r1[0] - p1[0]) / l,
        sum = 0,
        hit = 0,
        n = 0;
      for (var k = 0; k < K; k++) {
        var u = 0.06 + (0.88 * k) / (K - 1),
          x = p1[0] + (r1[0] - p1[0]) * u,
          y = p1[1] + (r1[1] - p1[1]) * u,
          X = (x + nx * 3 + 0.5) | 0,
          Y = (y + ny * 3 + 0.5) | 0,
          X2 = (x - nx * 3 + 0.5) | 0,
          Y2 = (y - ny * 3 + 0.5) | 0;
        if (X < 0 || Y < 0 || X >= W || Y >= H || X2 < 0 || Y2 < 0 || X2 >= W || Y2 >= H) continue;
        var g = Y * W + X,
          h = Y2 * W + X2,
          v = Math.abs(f.L[g] - f.L[h]) + 1.5 * (Math.abs(f.A[g] - f.A[h]) + Math.abs(f.B[g] - f.B[h]));
        n++;
        sum += Math.min(30, v);
        if (v >= 7) hit++;
      }
      pr.push(n < K * 0.7 ? 0 : (hit / n) * (0.4 + sum / n / 30));
    }
    for (k = 1; k + 1 < pr.length; k++)
      if (pr[k] >= 0.42 && pr[k] >= pr[k - 1] && pr[k] > pr[k + 1] && Math.abs(from + k * 2) > 4)
        out.push([pr[k], (from + k * 2) / L]);
    out.sort(function (a, b) {
      return b[0] - a[0];
    });
    return out.slice(0, 4).map(function (c) {
      var a = c[1],
        n = q.slice();
      n[i] = [p[0] + (p[0] - o[0]) * a, p[1] + (p[1] - o[1]) * a];
      n[(i + 1) % 4] = [r[0] + (r[0] - t[0]) * a, r[1] + (r[1] - t[1]) * a];
      return n;
    });
  }
  function propose(cv, f, kind, extra, many) {
    edges(cv, f);
    if (!f.cL) clean(cv, f);
    see(cv, f);
    var raw = [];
    eyeQuads(cv, f).forEach(function (q) {
      raw.push(q, refine(f, q));
    });
    levelQuads(cv, f).forEach(function (q) {
      raw.push(q);
    });
    colourQuads(cv, f, 0.03).forEach(function (q) {
      raw.push(q);
    });
    var keep = f.edges;
    f.edges = f.cEdges;
    outlineQuads(cv, f, 0.035).forEach(function (q) {
      raw.push(q);
    });
    f.edges = keep;
    outlineQuads(cv, f, 0.035).forEach(function (q) {
      raw.push(q);
    });
    var L1 = lines(cv, f, f.cEdges, 12),
      L2 = lines(cv, f, f.edges, 8);
    if (f.roomEdges) {
      var L3 = lines(cv, f, f.roomEdges, 5);
      L1.hz = L1.hz.concat(L3.hz);
      L1.vt = L1.vt.concat(L3.vt);
    }
    function add(a, b) {
      return a.concat(
        b.filter(function (g) {
          return !a.some(function (h) {
            return alongside(g, h);
          });
        }),
      );
    }
    linePairs(f, { hz: add(L1.hz, L2.hz), vt: add(L1.vt, L2.vt) }, raw);
    (extra || []).forEach(function (q) {
      raw.push(q);
    });
    var c = [];
    raw.forEach(function (q) {
      var j = fit(f, q, kind);
      if (j) c.push(j);
    });
    if (f.eye)
      c.forEach(function (x) {
        x.eye = agree(f, x.q);
        x.score *= 0.15 + x.eye[4];
      });
    c.sort(function (a, b) {
      return b.score - a.score;
    });
    // What the eye sees and the measured evidence thin the crowd; the learnt score decides; the
    // front-runners get their sides tried elsewhere too, and are fitted to their edges.
    var out = [],
      i;
    for (i = 0; i < c.length && out.length < 32; i++)
      if (
        !out.some(function (o) {
          return iouish(o.q, c[i].q) < 4;
        })
      )
        out.push(judge(f, c[i]));
    var by = function (a, b) {
      return b.score - a.score;
    };
    out.sort(by);
    for (var turn = 0; turn < 2; turn++) {
      var more = [],
        seen = 0;
      for (i = 0; i < out.length && seen < 4; i++) {
        if (out[i].tried) continue;
        out[i].tried = true;
        seen++;
        for (var sd = 0; sd < 4; sd++)
          slides(f, out[i].q, sd).forEach(function (q) {
            if (
              out.some(function (o) {
                return iouish(o.q, q) < 4;
              }) ||
              more.some(function (o) {
                return iouish(o.q, q) < 4;
              })
            )
              return;
            var r = fit(f, q, kind);
            if (r) more.push(judge(f, r));
          });
      }
      out = out.concat(more);
      out.sort(by);
    }
    var fitd = [],
      tops = [];
    for (i = 0; i < out.length && fitd.length < 5; i++) {
      if (
        tops.some(function (o) {
          return iouish(o.q, out[i].q) < 7;
        })
      )
        continue;
      tops.push(out[i]);
      if (!many && out[i].score < 0.02) break;
      var rq = refine(f, out[i].q),
        rr = fit(f, rq, kind);
      if (rr) fitd.push(judge(f, rr));
    }
    out = out.concat(fitd);
    out.sort(by);
    if (many) return out;
    var top = [];
    for (i = 0; i < out.length && top.length < 8; i++)
      if (
        !top.some(function (o) {
          return iouish(o.q, out[i].q) < 8;
        })
      )
        top.push(out[i]);
    out = top;
    out.n = raw.length;
    return out;
  }
  function done(f) {
    ["edges", "cEdges", "mL", "roomEdges", "gray", "rgb"].forEach(function (k) {
      if (f[k]) {
        f[k].delete();
        f[k] = null;
      }
    });
  }

  /**
   * One careful look at the picture about to be cut, at full working size,
   * whatever pace the camera ran at: the corners the lock gave, or better ones
   * of the same paper. corners in and out are 0..1; sure: clear enough to cut to.
   */
  function settle(cv, image, corners, kind) {
    var W = image.width,
      H = image.height,
      q = corners.map(function (p) {
        return [p[0] * W, p[1] * H];
      }),
      mx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4,
      my = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4,
      f = look(cv, image, false);
    try {
      var same = propose(cv, f, kind, [q, refine(f, q)]).filter(function (c) {
        var cx = (c.q[0][0] + c.q[1][0] + c.q[2][0] + c.q[3][0]) / 4,
          cy = (c.q[0][1] + c.q[1][1] + c.q[2][1] + c.q[3][1]) / 4;
        return insideQuad(c.q, mx, my) && insideQuad(q, cx, cy) && Math.hypot(cx - mx, cy - my) < Math.max(W, H) * 0.14;
      });
      var best = same[0];
      // Near the lock's own corners, those win a close call: they've been right for seconds.
      same.forEach(function (c) {
        if (iouish(c.q, q) < Math.max(W, H) * 0.02 && c.z > best.z - 0.8) best = c;
      });
      if (!best || best.score < 0.35) return { corners: corners, sure: false };
      return {
        corners: best.q.map(function (p) {
          return [Math.min(1, Math.max(0, p[0] / W)), Math.min(1, Math.max(0, p[1] / H))];
        }),
        sure: true,
      };
    } finally {
      done(f);
    }
  }

  var api = {
    loadEye: loadEye,
    see: see,
    trouble: trouble,
    cutOff: cutOff,
    settle: settle,
    look: look,
    edges: edges,
    clean: clean,
    propose: propose,
    fit: fit,
    judge: judge,
    done: done,
    room: room,
    roomCompare: roomCompare,
    roomLearn: roomLearn,
    wholeOf: function (a, b) {
      return wholeOf(a, b) && stripOk(a, b);
    },
    flatten: flatten,
    trueRatio: trueRatio,
    dist: dist,
    cross: cross,
    median: median,
    spot: spot,
    insideQuad: insideQuad,
    polyArea: polyArea,
    cornersSquare: cornersSquare,
    features: features,
    refine: refine,
    near: iouish,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  root.docFinder = api;
})(typeof self !== "undefined" ? self : this);
