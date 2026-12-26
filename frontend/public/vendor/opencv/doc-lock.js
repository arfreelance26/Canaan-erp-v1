/*
 * Snap To Fill's lock (2026-12-26): follows ONE paper over time and says when to
 * take its photo. Runs in doc-detect.worker.js on top of doc-finder.js.
 *
 *   Choosing. Candidates are remembered from look to look with an average score.
 *   One is taken only after it's been seen a few times and is more likely a paper
 *   than not. Early on the lock still changes its mind; the further it has come,
 *   the more another paper must beat it by.
 *
 *   Following. Points printed on the paper are followed from frame to frame
 *   (optical flow, checked both ways) and one movement is fitted to them that
 *   ignores strays (RANSAC homography). It carries the corners along even with a
 *   hand over an edge; the sides that show are then settled on the real edges.
 *   Searching the whole picture is needed only every few frames.
 *
 *   Knowing it. A small flattened picture of the paper (its face), compared block
 *   by block, says whether it's still the same paper, whether something covers
 *   it, and, after a photo, whether a new paper has been put there.
 *
 *   Taking it. The wait only runs while the paper is still, uncovered and seen;
 *   a short wobble slows it instead of starting again; the photo waits for a
 *   moment as sharp as the best ones lately.
 *
 *   var lock = docLock.create(cv);
 *   lock.step(imageData, kind, now, canTake) -> { phase, progress, corners (0..1), ok, reason, sure, notFoundLong, capture, soon, searched }
 *   lock.captured(ok)   the photo asked for was saved (or not)
 *   lock.newStep()      another kind of paper now; one just photographed must still go first
 *   lock.reset()        start afresh
 */
(function (root) {
  "use strict";
  var F = typeof module === "object" && module.exports ? require("./doc-finder.js") : root.docFinder;
  var T = {
    LOCK_MS: 1500,
    COUNT_MS: 1000,
    PICK: 0.5,
    PICK_N: 3,
    STILL: 5.5,
    DRIFT: 2.3,
    LOST_MS: 550,
    GONE_MS: 1200,
    TIP_MS: 3000,
    TW: 40,
    TH: 56,
  };
  function maxd(a, b) {
    var m = 0;
    for (var i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
    return m;
  }
  function mid(q) {
    return [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4];
  }
  function app(h, p) {
    var w = h[6] * p[0] + h[7] * p[1] + h[8];
    return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w];
  }
  function shrink(q, k) {
    var c = mid(q);
    return q.map(function (p) {
      return [c[0] + (p[0] - c[0]) * k, c[1] + (p[1] - c[1]) * k];
    });
  }
  /** The paper's face, flattened small: what it looks like, whatever the angle. */
  function face(cv, gray, q, lit) {
    var a = cv.matFromArray(4, 1, cv.CV_32FC2, [].concat.apply([], shrink(q, 0.94))),
      b = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, T.TW, 0, T.TW, T.TH, 0, T.TH]),
      M = cv.getPerspectiveTransform(a, b),
      o = new cv.Mat();
    cv.warpPerspective(gray, o, M, new cv.Size(T.TW, T.TH), cv.INTER_AREA, cv.BORDER_REPLICATE, new cv.Scalar());
    var d = Float32Array.from(o.data);
    d.lit = lit || 128;
    a.delete();
    b.delete();
    M.delete();
    o.delete();
    return d;
  }
  /** How alike two faces are, block by block (8x8): the share of blocks that match. Light changes don't
   *  matter; a hand over some blocks only costs those. flat blocks compare by brightness step only. */
  function alike(a, b) {
    var B = 8,
      nx = T.TW / B,
      ny = T.TH / B,
      good = 0,
      n = 0,
      ma = a.lit,
      mb = b.lit;
    for (var y = 0; y < ny; y++)
      for (var x = 0; x < nx; x++) {
        var best = -1,
          w = 0.4;
        for (var dy = -1; dy <= 1; dy++)
          for (var dx = -1; dx <= 1; dx++) {
            var sa = 0,
              sb = 0,
              aa = 0,
              bb = 0,
              ab = 0,
              c = 0;
            for (var v = 0; v < B; v++)
              for (var u = 0; u < B; u++) {
                var X = x * B + u,
                  Y = y * B + v,
                  X2 = X + dx,
                  Y2 = Y + dy;
                if (X2 < 0 || Y2 < 0 || X2 >= T.TW || Y2 >= T.TH) continue;
                var p = a[Y * T.TW + X],
                  q = b[Y2 * T.TW + X2];
                sa += p;
                sb += q;
                aa += p * p;
                bb += q * q;
                ab += p * q;
                c++;
              }
            var va = aa / c - (sa * sa) / c / c,
              vb = bb / c - (sb * sb) / c / c,
              r;
            if (va >= 30) w = 1;
            if (va < 30 && vb < 30) r = Math.abs(sa / c / ma - sb / c / mb) < 0.24 ? 1 : 0;
            else if (va < 14 || vb < 14) r = 0;
            else r = (ab / c - (sa * sb) / c / c) / Math.sqrt(va * vb);
            if (r > best) best = r;
          }
        n += w;
        if (best > 0.55) good += w;
      }
    return good / n;
  }
  /** Slide each side of q onto its real edge nearby. Sides with too little to hold on to (a hand, no contrast) stay. */
  function snap(f, q, R0) {
    var c = mid(q),
      sup = [],
      L = q.map(function (p, i) {
        var r = q[(i + 1) % 4],
          l = F.dist(p, r) || 1,
          ux = (r[0] - p[0]) / l,
          uy = (r[1] - p[1]) / l,
          nx = -uy,
          ny = ux;
        if ((c[0] - p[0]) * nx + (c[1] - p[1]) * ny > 0) {
          nx = -nx;
          ny = -ny;
        }
        var n = 26,
          pts = [];
        for (var k = 0; k < n; k++) {
          var t = 0.04 + (0.92 * k) / (n - 1),
            x = p[0] + ux * l * t,
            y = p[1] + uy * l * t,
            pr = [],
            top = 0;
          for (var d = -R0; d <= R0; d++) {
            var a = F.spot(f, x + nx * (d - 2), y + ny * (d - 2)),
              b = F.spot(f, x + nx * (d + 2), y + ny * (d + 2)),
              v = a && b ? Math.abs(a[0] - b[0]) + 1.5 * (Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) : 0;
            pr.push(v);
            if (v > top) top = v;
          }
          if (top < 11) continue;
          for (var e = 1; e < pr.length - 1; e++)
            if (pr[e] >= 11 && pr[e] >= top * 0.4 && pr[e] >= pr[e - 1] && pr[e] > pr[e + 1]) {
              var den = pr[e - 1] - 2 * pr[e] + pr[e + 1];
              pts.push({
                k: k,
                t: t,
                d: e - R0 + (den ? Math.max(-0.5, Math.min(0.5, (0.5 * (pr[e - 1] - pr[e + 1])) / den)) : 0),
              });
            }
        }
        var best = null;
        for (var g = 0; g < pts.length; g++)
          for (var h = g + 1; h < pts.length; h++) {
            if (pts[h].t - pts[g].t < 0.4) continue;
            var sl = (pts[h].d - pts[g].d) / (pts[h].t - pts[g].t),
              ba = pts[g].d - sl * pts[g].t;
            if (Math.abs(ba) > R0 || Math.abs(ba + sl) > R0) continue;
            var s = 0;
            for (var m = 0; m < pts.length; m++) if (Math.abs(pts[m].d - ba - sl * pts[m].t) <= 1) s++;
            s -= 0.35 * (Math.abs(ba) + Math.abs(ba + sl));
            if (!best || s > best.s) best = { s: s, ba: ba, sl: sl };
          }
        if (!best) {
          sup.push(0);
          return [p, r];
        }
        var on = pts.filter(function (o) {
            return Math.abs(o.d - best.ba - best.sl * o.t) <= 1.3;
          }),
          rows = {};
        on.forEach(function (o) {
          rows[o.k] = 1;
        });
        var share = Object.keys(rows).length / n;
        sup.push(share);
        if (share < 0.45) return [p, r];
        var st = 0,
          sd = 0,
          stt = 0,
          std = 0,
          N = on.length;
        on.forEach(function (o) {
          st += o.t;
          sd += o.d;
          stt += o.t * o.t;
          std += o.t * o.d;
        });
        var s2 = (N * std - st * sd) / Math.max(1e-6, N * stt - st * st),
          b2 = (sd - s2 * st) / N;
        return [
          [p[0] + nx * b2, p[1] + ny * b2],
          [r[0] + nx * (b2 + s2), r[1] + ny * (b2 + s2)],
        ];
      });
    var out = [0, 1, 2, 3].map(function (i) {
      var a = L[(i + 3) % 4],
        b = L[i];
      return F.cross(a[0].concat(a[1]), b[0].concat(b[1]));
    });
    if (
      out.some(function (o, i) {
        return !o || F.dist(o, q[i]) > R0 * 1.8;
      }) ||
      !F.cornersSquare(out)
    )
      return { q: q, sup: sup, moved: false };
    return { q: out, sup: sup, moved: true };
  }
  /** How many sides have an edge right there. */
  function sides(s) {
    return s.sup.filter(function (v) {
      return v >= 0.45;
    }).length;
  }
  function sharpness(cv, gray, q) {
    var xs = q.map(function (p) {
        return p[0];
      }),
      ys = q.map(function (p) {
        return p[1];
      }),
      x0 = Math.max(0, Math.min.apply(null, xs) | 0),
      y0 = Math.max(0, Math.min.apply(null, ys) | 0),
      x1 = Math.min(gray.cols, Math.max.apply(null, xs) | 0),
      y1 = Math.min(gray.rows, Math.max.apply(null, ys) | 0);
    if (x1 - x0 < 12 || y1 - y0 < 12) return 0;
    var r = gray.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0)),
      l = new cv.Mat(),
      m = new cv.Mat(),
      s = new cv.Mat();
    cv.Laplacian(r, l, cv.CV_16S);
    cv.meanStdDev(l, m, s);
    var v = s.data64F[0];
    r.delete();
    l.delete();
    m.delete();
    s.delete();
    return v;
  }
  function create(cv, opts) {
    var S = Object.assign({}, T, opts || {});
    var prev = null,
      tgt = null,
      hyps = [],
      n = 0,
      phase = "search",
      prog = 0,
      count = 0,
      over = 0,
      last = 0,
      searchSince = null,
      photo = null,
      goneAt = 0,
      room = F.room(),
      tip = { reason: "none", q: null, n: 0 },
      idn = 1,
      camStill = 0,
      bad = 0,
      quiet = null,
      size = null,
      taken = null,
      lit = 128,
      tick = 9;
    function clearT() {
      if (tgt) tgt = null;
    }
    function reset() {
      clearT();
      hyps = [];
      phase = "search";
      prog = count = over = 0;
      searchSince = null;
      photo = null;
      goneAt = 0;
      room = F.room();
      tip = { reason: "none", q: null, n: 0 };
      if (prev) {
        prev.delete();
        prev = null;
      }
    }
    /** Where the picture's points went since the last frame: inside the paper, and in all. */
    function flow(gray) {
      if (!prev) return null;
      var c = new cv.Mat(),
        mask = new cv.Mat();
      var few = tgt ? 150 : 70;
      // Points on the paper matter most; a few outside tell how the camera itself moves.
      if (tgt && !camStill) {
        var xs = tgt.q.map(function (p) {
            return p[0];
          }),
          ys = tgt.q.map(function (p) {
            return p[1];
          }),
          pad = 26;
        mask.create(prev.rows, prev.cols, cv.CV_8UC1);
        mask.setTo(new cv.Scalar(0));
        var x0 = Math.max(0, (Math.min.apply(null, xs) - pad) | 0),
          y0 = Math.max(0, (Math.min.apply(null, ys) - pad) | 0),
          rr = mask.roi(
            new cv.Rect(
              x0,
              y0,
              Math.max(1, (Math.min(prev.cols, Math.max.apply(null, xs) + pad) - x0) | 0),
              Math.max(1, (Math.min(prev.rows, Math.max.apply(null, ys) + pad) - y0) | 0),
            ),
          );
        rr.setTo(new cv.Scalar(255));
        rr.delete();
      }
      cv.goodFeaturesToTrack(prev, c, few, 0.006, 6, mask, 5);
      mask.delete();
      if (c.rows < 6) {
        c.delete();
        return null;
      }
      var nx = new cv.Mat(),
        st = new cv.Mat(),
        er = new cv.Mat(),
        bk = new cv.Mat(),
        st2 = new cv.Mat(),
        win = new cv.Size(17, 17),
        crit = new cv.TermCriteria(cv.TermCriteria_EPS + cv.TermCriteria_COUNT, 18, 0.03);
      cv.calcOpticalFlowPyrLK(prev, gray, c, nx, st, er, win, 3, crit);
      cv.calcOpticalFlowPyrLK(gray, prev, nx, bk, st2, er, win, 3, crit);
      var a = [],
        b = [],
        ia = [],
        ib = [],
        C = c.data32F,
        Nx = nx.data32F,
        B = bk.data32F,
        big = tgt && shrink(tgt.q, 0.97);
      for (var i = 0; i < c.rows; i++) {
        if (!st.data[i] || !st2.data[i] || Math.hypot(C[i * 2] - B[i * 2], C[i * 2 + 1] - B[i * 2 + 1]) > 0.8) continue;
        var p = [C[i * 2], C[i * 2 + 1]],
          q = [Nx[i * 2], Nx[i * 2 + 1]];
        if (big && F.insideQuad(big, p[0], p[1])) {
          ia.push(p);
          ib.push(q);
        } else {
          a.push(p);
          b.push(q);
        }
      }
      [c, nx, st, er, bk, st2].forEach(function (m) {
        m.delete();
      });
      return { inn: solve(ia, ib), out: solve(a, b), ni: ia.length };
    }
    function solve(a, b) {
      if (a.length < 4) return null;
      var dx = F.median(
          a.map(function (p, i) {
            return b[i][0] - p[0];
          }),
        ),
        dy = F.median(
          a.map(function (p, i) {
            return b[i][1] - p[1];
          }),
        );
      var shift = [1, 0, dx, 0, 1, dy, 0, 0, 1];
      if (a.length < 10) return { h: shift, n: a.length, weak: true };
      // An affine fit first (steady on small papers); the full perspective only when it explains clearly more.
      var A = cv.matFromArray(a.length, 1, cv.CV_32FC2, [].concat.apply([], a)),
        B = cv.matFromArray(b.length, 1, cv.CV_32FC2, [].concat.apply([], b)),
        mk = new cv.Mat(),
        H = cv.findHomography(A, B, cv.RANSAC, 1.6, mk, 400, 0.99),
        h = null,
        k = 0;
      if (H.rows === 3) {
        h = Array.from(H.data64F);
        for (var i = 0; i < mk.rows; i++) if (mk.data[i]) k++;
      }
      [A, B, mk, H].forEach(function (m) {
        m.delete();
      });
      if (!h || k < 8 || k < a.length * 0.4) return { h: shift, n: k, weak: true };
      return { h: h, n: k, share: k / a.length };
    }
    function sane(q, p, W, H) {
      if (
        !q.every(function (v) {
          return isFinite(v[0]) && isFinite(v[1]);
        }) ||
        !F.cornersSquare(q)
      )
        return false;
      var a = F.polyArea(q),
        b = F.polyArea(p);
      return a > b * 0.75 && a < b * 1.33;
    }
    function look1(f, q, kind) {
      var j = F.fit(f, q, kind);
      return j ? F.judge(f, j) : null;
    }
    /** The working picture changed size (a slower or faster pace): carry everything over. */
    function rescale(by) {
      var f = function (p) {
        return [p[0] * by, p[1] * by];
      };
      if (tgt) tgt.q = tgt.q.map(f);
      hyps.forEach(function (y) {
        y.q = y.q.map(f);
      });
      tip = { reason: "none", q: null, n: 0 };
      room = F.room();
      camStill = 0;
      quiet = null;
      if (prev) prev.delete();
      prev = null;
    }
    /** Nothing was found and the picture hasn't changed since: no need to search it again just yet. */
    function unchanged(gray, now) {
      var d = gray.data,
        i,
        sum = 0,
        c = 0;
      if (quiet && quiet.v.length === Math.ceil(d.length / 29) && now - quiet.at < 1500) {
        for (i = 0; i < d.length; i += 29) sum += Math.abs(d[i] - quiet.v[c++]);
        if (sum / c < 2.2) return true;
      }
      return false;
    }
    function remember(gray, now) {
      var d = gray.data,
        v = new Uint8Array(Math.ceil(d.length / 29)),
        c = 0;
      for (var i = 0; i < d.length; i += 29) v[c++] = d[i];
      quiet = { v: v, at: now };
    }
    function step(img, kind, now, canTake) {
      var f = null;
      if (size && (size[0] !== img.width || size[1] !== img.height)) {
        // The same view, larger or smaller; or the camera turned: start again.
        if (Math.abs(img.width / size[0] - img.height / size[1]) < 0.03) rescale(img.width / size[0]);
        else reset();
      }
      size = [img.width, img.height];
      try {
        f = F.look(cv, img, true);
        return look(img, f, kind, now, canTake);
      } finally {
        if (f) F.done(f); // whatever happens, nothing is left behind in OpenCV's memory
      }
    }
    function look(img, f, kind, now, canTake) {
      n++;
      var W = img.width,
        H = img.height,
        k = Math.max(W, H) / 480,
        dt = last ? Math.min(700, now - last) : 110;
      last = now;
      if (searchSince === null) searchSince = now;
      var was = lit,
        speed = 0,
        occ = false,
        i;
      if (!tgt && !photo && !hyps.length && tip.n !== 1 && unchanged(f.gray, now)) {
        return {
          phase: "search",
          progress: 0,
          corners:
            tip.n >= 2 && tip.q
              ? tip.q.map(function (p) {
                  return [p[0] / W, p[1] / H];
                })
              : null,
          ok: false,
          reason: tip.n >= 2 ? tip.reason : "none", // as last time: nothing has changed
          notFoundLong: !(tip.n >= 2 && tip.q) && now - searchSince > S.TIP_MS,
          capture: null,
          sure: false,
          searched: false,
        };
      }
      lit = Math.max(20, cv.mean(f.gray)[0]);
      // A lamp flickering or the camera adjusting: even the last picture out to this one before following points.
      if (prev && Math.abs(lit / was - 1) > 0.02) prev.convertTo(prev, -1, lit / was, 0);
      var fl = flow(f.gray);
      // The room behind (a still camera only): what's in front of it stands out.
      camStill =
        fl && fl.out && Math.hypot(fl.out.h[2], fl.out.h[5]) < 0.8 && Math.abs(fl.out.h[0] - 1) < 0.01 ? camStill + 1 : 0;
      if (!camStill && fl && fl.out && ++bad > 4) {
        room = F.room();
        bad = 0;
      }
      if (camStill) bad = 0;
      var need = !tgt || tick >= (phase === "clear" ? 5 : 3) || tgt.shaky > 0 || (prog < 400 && tick >= 2),
        G = fl && fl.out && !fl.out.weak ? fl.out.h : null;
      if (need) {
        F.edges(cv, f);
        if (camStill > 3) f.fg = F.roomCompare(cv, room, f);
      }
      // 1. Carry the paper along, then settle it on its edges.
      if (tgt) {
        var m = fl && fl.inn && !(fl.inn.weak && fl.inn.n < 4) ? fl.inn : null,
          h = m ? m.h : G,
          pq = h
            ? tgt.q.map(function (p) {
                return app(h, p);
              })
            : tgt.q;
        if (!sane(pq, tgt.q)) {
          pq = tgt.q;
          if (m) tgt.shaky = 3;
        }
        // The edges have the last word on whether it moved at all. Thin ruled lines
        // break into dashes in a small picture, and the dashes slide about by
        // themselves; the points on them then say a still paper is moving. If its
        // edges are still where it was, it stayed there.
        if (need && !f.cL) F.clean(cv, f);
        var s = snap(f, pq, 5),
          went = maxd(pq, tgt.q),
          to = pq;
        if (went > 0.7 * k && went < 14 * k) {
          var s0 = snap(f, tgt.q, 5);
          // As many sides at both places: the one its edges fit closer.
          var more = sides(s0) - sides(s);
          if (s0.moved && sides(s0) >= 3 && (more > 0 || (more === 0 && maxd(s0.q, tgt.q) < maxd(s.q, pq)))) {
            s = s0;
            pq = tgt.q;
            to = s0.q;
          }
        }
        for (i = 0; i < 4; i++) speed += Math.hypot(to[i][0] - tgt.q[i][0], to[i][1] - tgt.q[i][1]) / 4;
        speed /= k * Math.max(0.6, dt / 110);
        // A trembling hand goes to and fro; a paper being moved goes somewhere. Where to, over the last second or so:
        var a0 = mid(tgt.q),
          a1 = mid(to),
          keep = Math.exp(-dt / 700);
        tgt.go = tgt.go || [0, 0, 0.001];
        tgt.go = [tgt.go[0] * keep + (a1[0] - a0[0]) / k, tgt.go[1] * keep + (a1[1] - a0[1]) / k, tgt.go[2] * keep + dt / 110];
        tgt.drift = Math.hypot(tgt.go[0], tgt.go[1]) / Math.max(4, tgt.go[2]);
        var g = 0.55,
          nq = s.moved
            ? pq.map(function (p, j) {
                return [p[0] + (s.q[j][0] - p[0]) * g, p[1] + (s.q[j][1] - p[1]) * g];
              })
            : pq;
        tgt.sup = s.sup;
        var ff = tgt.fit;
        if (need) {
          ff = look1(f, nq, kind);
          if (nq !== pq) {
            var f0 = look1(f, pq, kind);
            if (f0 && (!ff || ff.z < f0.z - 0.25)) {
              nq = pq;
              ff = f0;
            }
          }
        }
        tgt.q = nq;
        if (need) {
          tgt.fs = tgt.fs * 0.6 + 0.4 * (ff ? ff.score : 0);
          tgt.fz = tgt.fz * 0.6 + 0.4 * (ff ? ff.z : -6);
        }
        var fc = face(cv, f.gray, nq, lit),
          al = alike(tgt.face, fc);
        tgt.fit = ff;
        tgt.al = al;
        var held = s.sup.filter(function (v) {
          return v >= 0.45;
        }).length;
        // Still there? Its face, or its edges, must say so.
        var there = al >= 0.45 || (held >= 3 && ff && ff.ev >= 0.25 && al >= 0.25);
        if (there) tgt.seen = now;
        occ = al < Math.min(0.86, (tgt.alm || 1) - 0.1);
        tgt.shaky = there && al >= 0.6 ? Math.max(0, tgt.shaky - 1) : 3;
        tgt.alm = Math.max(tgt.alm * 0.995, al);
        var young = now - tgt.since < 1100;
        // Its first picture was blurred and never matched well: take a fresh one once its edges are sure.
        if (!young && tgt.alm < 0.9 && al >= 0.55 && held >= 3 && speed < 2.5 && ff && ff.score > 0.6) {
          tgt.face = fc;
          tgt.alm = 0;
          tgt.since = now;
        }
        if ((al >= 0.8 || (young && held >= 3 && ff && ff.ev >= 0.3)) && speed < 3.5) {
          var g1 = young ? 0.3 : 0.08;
          for (i = 0; i < fc.length; i++) tgt.face[i] += (fc[i] - tgt.face[i]) * g1;
        } // slow light changes
        var c0 = mid(nq);
        if (now - tgt.seen > S.LOST_MS || c0[0] < 0 || c0[1] < 0 || c0[0] > W || c0[1] > H) {
          clearT();
          need = true;
          F.edges(cv, f);
        }
      }
      // 2. Look for papers: always while there's none, now and then after (a better outline, a better paper).
      tick++;
      var cand = null;
      if (need) {
        tick = 0;
        cand = F.propose(cv, f, kind, tgt ? [tgt.q] : []);
        // Candidates remembered between looks: where each one is, and how good it is on average.
        hyps.forEach(function (y) {
          if (G && !(tgt && y.id === tgt.id))
            y.q = y.q.map(function (p) {
              return app(G, p);
            });
          y.miss++;
          y.on = false;
        });
        cand.forEach(function (c) {
          if (c.why) return;
          var b = null,
            bd = 13 * k;
          hyps.forEach(function (y) {
            var d = maxd(y.q, c.q);
            if (!y.on && d < bd) {
              bd = d;
              b = y;
            }
          });
          if (b) {
            b.q = b.q.map(function (p, j) {
              return [p[0] * 0.4 + c.q[j][0] * 0.6, p[1] * 0.4 + c.q[j][1] * 0.6];
            });
            var g = Math.max(0.3, 1 / (b.n + 1));
            b.s += (c.score - b.s) * g;
            b.z += (c.z - b.z) * g;
            b.n++;
            b.run++;
            b.miss = 0;
            b.on = true;
            b.c = c;
          } else if (c.score > 0.12)
            hyps.push({
              q: c.q.map(function (p) {
                return p.slice();
              }),
              s: c.score,
              z: c.z,
              n: 1,
              run: 1,
              miss: 0,
              on: true,
              c: c,
            });
        });
        hyps.forEach(function (y) {
          if (!y.on) {
            y.s *= 0.8;
            y.run = 0;
          }
        });
        hyps = hyps.filter(function (y) {
          return y.s > 0.08 && y.miss < 6;
        });
        hyps.sort(function (a, b) {
          return b.s - a.s;
        });
        hyps = hyps.slice(0, 12);
        var whole = function (b) {
          hyps.forEach(function (y) {
            if (y !== b && y.on && y.n >= 2 && F.wholeOf(b.c, y.c) && y.s > b.s * 0.5 && y.c.score > 0.3 && y.z > b.z - 2.5)
              b = y;
          });
          return b;
        };
        if (!tgt) {
          var best = hyps.filter(function (y) {
            return y.on && y.n >= S.PICK_N && y.s >= S.PICK;
          })[0];
          if (best && (best.c.ev >= 0.7 || !F.cutOff(f))) take(whole(best), f, now);
        } else {
          var me = hyps.reduce(function (a, y) {
              return maxd(y.q, tgt.q) < 11 * k && (!a || y.s > a.s) ? y : a;
            }, null),
            ms = Math.max(tgt.fs, me && me.on ? me.s : 0);
          if (me && me.on && me.c.z >= (tgt.fit ? tgt.fit.z : -6) + 0.1)
            tgt.q = tgt.q.map(function (p, j) {
              return [p[0] * 0.6 + me.c.q[j][0] * 0.4, p[1] * 0.6 + me.c.q[j][1] * 0.4];
            });
          // The further the lock has come, the more it takes to change its mind.
          var loyal = phase === "count" ? 2.2 : phase === "clear" ? 1.6 : 1.12 + 0.5 * Math.min(1, prog / S.LOCK_MS),
            go = null;
          hyps.forEach(function (y) {
            if (y === me || !y.on || y.n < 3) {
              y.w = 0;
              return;
            }
            var c = mid(y.q),
              t0 = mid(tgt.q),
              same = F.insideQuad(y.q, t0[0], t0[1]) && F.insideQuad(tgt.q, c[0], c[1]) && F.dist(c, t0) < 60 * k,
              wh = tgt.fit && F.wholeOf(tgt.fit, y.c);
            var beats = wh
              ? y.s > Math.max(0.35, ms * 0.6) && y.z > tgt.fz - 2
              : tgt.fit && F.wholeOf(y.c, tgt.fit)
                ? y.s > ms * 1.8
                : same
                  ? y.s > 0.4 && y.z > Math.max(tgt.fz, me && me.on ? me.z : -9) + 0.5 + (loyal - 1.12) * 0.8
                  : y.s > ms * loyal;
            y.w = beats ? (y.w || 0) + 1 : 0;
            if (y.w >= (wh || same ? 2 : 3) && (!go || y.s > go.s)) {
              go = y;
              go.same = wh || same;
            }
          });
          if (go) {
            var was = tgt;
            take(whole(go), f, now);
            if (go.same) {
              // The same paper outlined better, or another laid right over it? After a
              // photo that matters: look whether the old one's face is still there.
              if (!photo || alike(photo.face, face(cv, f.gray, was.q, lit)) >= 0.5) {
                tgt.id = was.id;
                tgt.diff = 0;
                if (photo) {
                  photo.face = Float32Array.from(tgt.face);
                  photo.face.lit = tgt.face.lit;
                }
              }
              prog *= 0.6;
              if (phase === "count") {
                phase = "lock";
                prog = S.LOCK_MS * 0.6;
              }
            } else {
              prog = 0;
              if (phase === "count") phase = "lock";
            }
          }
        }
      }
      if (camStill > 1 && (!tgt || n % 4 === 0))
        F.roomLearn(room, f, [tgt && tgt.q], !!tgt || !!(cand && cand[0] && !cand[0].why && cand[0].score > 0.3));
      // 3. When to take it.
      var out = {
        phase: phase,
        progress: 0,
        corners: null,
        ok: !!tgt,
        reason: "",
        notFoundLong: false,
        capture: null,
        sure: false,
      };
      if (tgt) {
        searchSince = now;
        var sh = sharpness(cv, f.gray, tgt.q);
        tgt.sh = Math.max(sh, (tgt.sh || 0) * 0.985);
        tgt.sp = tgt.sp === undefined ? speed : tgt.sp * 0.6 + speed * 0.4;
        var still = tgt.sp < S.STILL && speed < S.STILL * 1.9 && tgt.drift < S.DRIFT,
          clear = !occ && tgt.al >= 0.55,
          sharp = sh >= tgt.sh * 0.8;
        out.dbg = { sp: tgt.sp, al: tgt.al, sh: sh / tgt.sh, ev: tgt.fit && tgt.fit.ev, sup: tgt.sup };
        var same = photo && (photo.id === tgt.id || alike(photo.face, face(cv, f.gray, tgt.q, lit)) >= 0.62);
        if (photo && !same) {
          tgt.diff = (tgt.diff || 0) + 1;
          if (tgt.diff >= 5) {
            photo = null;
            prog = 0;
          }
        } else tgt.diff = 0;
        goneAt = 0;
        if (taken) {
          phase = "snap"; // its photo is being saved: wait for captured()
        } else if (photo) {
          phase = "clear";
        } else if (!canTake) {
          phase = "search";
          prog = 0;
        } else {
          if (phase !== "count") {
            phase = "lock";
            if (still && clear) prog += dt;
            else prog = Math.max(0, prog - dt * (still ? 0.7 : 1.6));
            out.progress = Math.min(1, prog / S.LOCK_MS);
            if (prog >= S.LOCK_MS) {
              phase = "count";
              count = 0;
              over = 0;
            }
          } else {
            if (still && clear) {
              count += dt;
              over = Math.max(0, over - dt);
            } else {
              over += dt;
              if (over > 260) {
                phase = "lock";
                prog = S.LOCK_MS * 0.55;
                count = 0;
              }
            }
            out.progress = Math.min(1, count / S.COUNT_MS);
            if (phase === "count" && count >= S.COUNT_MS && still && clear && (sharp || count >= S.COUNT_MS + 900)) {
              var e2 = tgt.fit ? tgt.fit.ev : 0,
                hs = tgt.sup.filter(function (v) {
                  return v >= 0.45;
                }).length;
              phase = "snap";
              out.capture = { corners: null, cut: e2 >= 0.2 || hs >= 3 };
              taken = { id: tgt.id, face: Float32Array.from(tgt.face) };
              taken.face.lit = tgt.face.lit;
            }
          }
        }
        out.phase = phase;
        out.soon = phase === "count" && count >= S.COUNT_MS - 350; // keep the full pictures from now
        out.sure = !!(tgt.fit && tgt.fit.ev >= 0.3);
        out.corners = tgt.q.map(function (p) {
          return [Math.min(1, Math.max(0, p[0] / W)), Math.min(1, Math.max(0, p[1] / H))];
        });
        if (out.capture) out.capture.corners = out.corners;
      } else {
        prog = 0;
        if (photo) {
          if (!goneAt) goneAt = now;
          if (now - goneAt > S.GONE_MS) photo = null;
        }
        phase = taken ? "snap" : photo ? "clear" : "search";
        out.phase = phase;
        var t = F.trouble(f, cand);
        if (t && tip.n && tip.reason === t.why && (!t.q || !tip.q || maxd(tip.q, t.q) < 26 * k)) tip.n++;
        else tip = { reason: t ? t.why : "none", q: t && t.q, n: t ? 1 : 0 };
        if (t) tip.q = t.q;
        if (tip.n >= 2) {
          out.reason = tip.reason;
          if (tip.reason && tip.q)
            out.corners = tip.q.map(function (p) {
              return [p[0] / W, p[1] / H];
            });
        }
        out.notFoundLong = !t && now - searchSince > S.TIP_MS;
      }
      if (prev) prev.delete();
      if (!tgt && !hyps.length && cand && !(cand[0] && cand[0].score > 0.1)) remember(f.gray, now);
      else quiet = null;
      prev = f.gray;
      f.gray = null;
      out.searched = !!cand;
      return out;
    }
    function take(y, f, now) {
      tgt = {
        id: idn++,
        q: y.q.map(function (p) {
          return p.slice();
        }),
        face: face(cv, f.gray, y.q, lit),
        seen: now,
        since: now,
        shaky: 0,
        sup: [1, 1, 1, 1],
        al: 1,
        fit: y.c,
        fs: y.s,
        fz: y.z,
        alm: 0,
        drift: 0,
      };
    }
    function captured(ok) {
      photo = ok ? taken : null;
      taken = null;
      phase = photo ? "clear" : "search";
      prog = count = 0;
    }
    function newStep() {
      if (!photo) reset();
      prog = count = 0;
    }
    return {
      step: function (i, k, t, c) {
        return step(i, k, t, c === undefined ? true : c);
      },
      captured: captured,
      reset: reset,
      newStep: newStep,
    };
  }

  var api = { create: create, settings: T };
  if (typeof module === "object" && module.exports) module.exports = api;
  root.docLock = api;
})(typeof self !== "undefined" ? self : this);
