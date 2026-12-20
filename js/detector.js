// Card detector: works on small grayscale frames (e.g. 120x160).
// Background subtraction against the empty bed, exposure-gain normalization,
// largest blob -> row-filled -> second moments -> rotated rectangle.
// Pure logic, no DOM, so it can be unit-tested in Node.

export class CardDetector {
  constructor(w, h, opts = {}) {
    this.w = w; this.h = h; this.n = w * h;
    this.o = Object.assign({
      diffThresh: 22,      // gray levels after gain normalization
      minArea: 0.03,       // fraction of frame
      maxArea: 0.85,
      minAspect: 1.15, maxAspect: 2.4,
      minRectFit: 0.86, maxRectFit: 1.12,
      motionStill: 2.2,    // mean abs frame-to-frame change considered "still"
      bgLearn: 0.08,
    }, opts);
    this.bg = null;
    this.prev = null;
    this.mask = new Uint8Array(this.n);
    this.tmp = new Uint8Array(this.n);
    this.lab = new Int32Array(this.n);
    this.stack = new Int32Array(this.n);
    this.bgFrames = [];
  }

  reset() { this.bg = null; this.prev = null; this.bgFrames = []; }

  // Border ring (outer ~8%) is almost always empty bed: use it to undo auto-exposure swings.
  gain(g) {
    if (!this.bg) return 1;
    const { w, h } = this, bw = Math.max(2, Math.round(w * 0.08)), bh = Math.max(2, Math.round(h * 0.08));
    const r = [];
    for (let y = 0; y < h; y += 2) {
      const edgeY = y < bh || y >= h - bh;
      for (let x = 0; x < w; x += 2) {
        if (!edgeY && x >= bw && x < w - bw) continue;
        const b = this.bg[y * w + x];
        if (b > 6) r.push(g[y * w + x] / b);
      }
    }
    if (r.length < 10) return 1;
    r.sort((a, b) => a - b);
    return Math.min(3, Math.max(0.33, r[r.length >> 1]));
  }

  // Learn the empty bed from a few frames (per-pixel median). Returns true once ready.
  learnBackground(g) {
    this.bgFrames.push(Float32Array.from(g));
    if (this.bgFrames.length < 6) return false;
    const bg = new Float32Array(this.n);
    const vals = new Float32Array(this.bgFrames.length);
    for (let i = 0; i < this.n; i++) {
      for (let k = 0; k < this.bgFrames.length; k++) vals[k] = this.bgFrames[k][i];
      vals.sort();
      bg[i] = vals[vals.length >> 1];
    }
    this.bg = bg; this.bgFrames = [];
    return true;
  }

  analyze(g) {
    const { w, h, n, o } = this;
    let motion = 99;
    if (this.prev) {
      let s = 0;
      for (let i = 0; i < n; i += 2) s += Math.abs(g[i] - this.prev[i]);
      motion = s / (n / 2);
    }
    const prev = this.prev;
    this.prev = Float32Array.from(g);
    if (!this.bg) return { motion, present: false, reason: 'no-bg' };

    const k = this.gain(g);
    const m = this.mask;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      m[i] = Math.abs(g[i] / k - this.bg[i]) > o.diffThresh ? 1 : 0;
      cnt += m[i];
    }
    this.erode(m, this.tmp); this.dilate(this.tmp, m);   // open: drop speckle

    const blob = this.largestBlob(m);
    const res = { motion, gain: k, present: false, blob, coverage: cnt / n };
    const af = blob ? blob.area / n : 0;
    res.empty = af < 0.01 && res.coverage < 0.015;
    if (res.empty && motion < o.motionStill) this.updateBg(g, k);
    if (!blob || af < o.minArea) { res.reason = res.empty ? 'empty' : 'small'; return res; }
    if (af > o.maxArea) { res.reason = 'huge'; return res; }
    // a card must not touch the frame edge (a hand reaching in does)
    if (blob.x0 <= 0 || blob.y0 <= 0 || blob.x1 >= w - 1 || blob.y1 >= h - 1) { res.reason = 'edge'; return res; }
    if (blob.aspect < o.minAspect || blob.aspect > o.maxAspect) { res.reason = 'aspect'; return res; }
    if (blob.rectFit < o.minRectFit || blob.rectFit > o.maxRectFit) { res.reason = 'shape'; return res; }
    // motion inside the card's box: a small moving region barely moves the global mean
    if (prev) {
      let s = 0, c = 0;
      for (let y = blob.y0; y <= blob.y1; y++) for (let x = blob.x0; x <= blob.x1; x++) { s += Math.abs(g[y * w + x] - prev[y * w + x]); c++; }
      res.localMotion = s / Math.max(c, 1);
    } else res.localMotion = 99;
    res.present = true;
    res.sig = this.signature(g, k, blob);
    return res;
  }

  updateBg(g, k) {
    const a = this.o.bgLearn;
    for (let i = 0; i < this.n; i++) this.bg[i] = this.bg[i] * (1 - a) + (g[i] / k) * a;
  }

  erode(src, dst) {
    const { w, h } = this;
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      dst[i] = src[i] & src[i - 1] & src[i + 1] & src[i - w] & src[i + w];
    }
  }

  dilate(src, dst) {
    const { w, h } = this;
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      dst[i] = src[i] | src[i - 1] | src[i + 1] | src[i - w] | src[i + w];
    }
  }

  largestBlob(m) {
    const { w, h, n } = this;
    const lab = this.lab; lab.fill(0);
    const st = this.stack;
    let best = 0, bestSize = 0, cur = 0;
    for (let i = 0; i < n; i++) {
      if (!m[i] || lab[i]) continue;
      cur++;
      let sp = 0, size = 0;
      st[sp++] = i; lab[i] = cur;
      while (sp) {
        const p = st[--sp]; size++;
        const x = p % w, y = (p / w) | 0;
        if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = cur; st[sp++] = p - 1; }
        if (x < w - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = cur; st[sp++] = p + 1; }
        if (y > 0 && m[p - w] && !lab[p - w]) { lab[p - w] = cur; st[sp++] = p - w; }
        if (y < h - 1 && m[p + w] && !lab[p + w]) { lab[p + w] = cur; st[sp++] = p + w; }
      }
      if (size > bestSize) { bestSize = size; best = cur; }
    }
    if (!best || bestSize < 20) return null;

    // Row-fill the component (cards are convex; dark picture areas leave holes in the diff)
    let area = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      let a = -1, b = -1;
      const row = y * w;
      for (let x = 0; x < w; x++) if (lab[row + x] === best) { if (a < 0) a = x; b = x; }
      if (a < 0) continue;
      const len = b - a + 1;
      area += len;
      const sumx = (a + b) * len / 2;
      const sumxx = (b * (b + 1) * (2 * b + 1) - (a - 1) * a * (2 * a - 1)) / 6;
      sx += sumx; sy += y * len; sxx += sumxx; syy += y * y * len; sxy += y * sumx;
      if (a < x0) x0 = a; if (b > x1) x1 = b; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const cx = sx / area, cy = sy / area;
    const mxx = sxx / area - cx * cx + 1 / 12, myy = syy / area - cy * cy + 1 / 12, mxy = sxy / area - cx * cy;
    const tr = mxx + myy, det = mxx * myy - mxy * mxy;
    const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
    const angle = 0.5 * Math.atan2(2 * mxy, mxx - myy);   // long-axis angle, radians, from +x
    const L = Math.sqrt(12 * l1), S = Math.sqrt(12 * l2);
    return { area, cx, cy, angle, L, S, aspect: L / S, rectFit: area / (L * S), x0, y0, x1, y1 };
  }

  // 16x10 normalized appearance signature inside the card's bounding box.
  signature(g, k, b) {
    const { w } = this, GX = 16, GY = 10;
    const out = new Float32Array(GX * GY);
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
      const xa = b.x0 + Math.floor(i * bw / GX), xb = Math.max(b.x0 + Math.floor((i + 1) * bw / GX), xa + 1);
      const ya = b.y0 + Math.floor(j * bh / GY), yb = Math.max(b.y0 + Math.floor((j + 1) * bh / GY), ya + 1);
      let s = 0, c = 0;
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { s += g[y * w + x] / k; c++; }
      out[j * GX + i] = s / Math.max(c, 1);
    }
    let mean = 0; for (const v of out) mean += v; mean /= out.length;
    let sd = 0; for (const v of out) sd += (v - mean) ** 2; sd = Math.sqrt(sd / out.length) + 4;
    for (let i = 0; i < out.length; i++) out[i] = (out[i] - mean) / sd;
    return { v: out, mean };
  }
}

// Distance between two signatures: ~0.1 = same side nudged, 0.6+ = other side / other card.
export function sigDistance(a, b) {
  if (!a || !b) return 9;
  let s = 0;
  for (let i = 0; i < a.v.length; i++) s += Math.abs(a.v[i] - b.v[i]);
  return s / a.v.length + Math.abs(a.mean - b.mean) / 40;
}

// Capture flow: decides when to shoot. Feed it detector results; it returns events.
export class CaptureFlow {
  constructor(opts = {}) {
    this.o = Object.assign({ stillFrames: 5, diffSig: 0.55, singleSided: false, motionStill: 2.2 }, opts);
    this.state = 'front';       // which side we want next: front | back
    this.still = 0;
    this.lastSig = null;        // sig of the last captured side
    this.sawGap = true;         // bed was empty since the last capture
    this.paused = false;
  }

  step(r) {
    if (this.paused) return { type: 'paused' };
    if (!r.present) {
      this.still = 0;
      if (r.empty) this.sawGap = true;
      return { type: r.empty ? 'waiting' : 'unsure', reason: r.reason };
    }
    const d = sigDistance(r.sig, this.lastSig);
    if (!(this.sawGap || d > this.o.diffSig)) {
      this.still = 0;
      return { type: this.state === 'back' ? 'need-flip' : 'need-next', dist: d };
    }
    this.still = r.motion < this.o.motionStill && (r.localMotion ?? 0) < this.o.motionStill * 1.6 ? this.still + 1 : 0;
    if (this.still < this.o.stillFrames) return { type: 'settling', progress: this.still / this.o.stillFrames };
    this.still = 0;
    return { type: 'shoot', side: this.state, dist: d };
  }

  shot(side, sig) {
    this.lastSig = sig;
    this.sawGap = false;
    this.state = side === 'front' && !this.o.singleSided ? 'back' : 'front';
  }

  restart() { this.state = 'front'; this.lastSig = null; this.sawGap = true; this.still = 0; }
}
