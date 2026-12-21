// Card detector v2. Works on small RGB frames (160x120 landscape).
//
// How it finds a card:
//  1. Calibrate: learn the empty bed from 10 frames. Per pixel: median color AND how much
//     that pixel flickers on its own (sensor noise). Noisy pixels get a higher threshold.
//  2. Each frame: undo auto-exposure / white-balance drift (per-channel gain, measured on
//     the outer ring of the frame, which is nearly always empty bed).
//  3. Changed pixels = color differs from the bed by more than that pixel's own noise.
//     Color (not just brightness) is used, so a cream card on a beige table still shows up.
//  4. Clean up (close holes, drop speckle), take the largest blob, fit a rotated rectangle.
//  5. Accept it as a card if it is card-shaped and not touching the frame edge (a hand is).
// Pure logic, no DOM, so it runs in tests.

export class CardDetector {
  constructor(w, h, opts = {}) {
    this.w = w; this.h = h; this.n = w * h;
    this.o = Object.assign({
      minThresh: 16,       // minimum color distance (sum of 3 channels) to count as changed
      noiseK: 3.5,         // threshold = noiseK x the pixel's own noise (3x3 average), if that is larger
      minArea: 0.025, maxArea: 0.8,
      minAspect: 1.08, maxAspect: 2.8,
      minRectFit: 0.78, maxRectFit: 1.15,
      calFrames: 10,
      bgLearn: 0.05,
    }, opts);
    this.bg = null; this.noise = null; this.thr = null;
    this.prev = null;
    this.mask = new Uint8Array(this.n);
    this.dist = new Float32Array(this.n);
    this.tmp = new Uint8Array(this.n);
    this.lab = new Int32Array(this.n);
    this.stack = new Int32Array(this.n);
    this.cal = [];
    this.ring = this.makeRing();
  }

  reset() { this.bg = null; this.prev = null; this.cal = []; }
  get ready() { return !!this.bg; }

  makeRing() {
    const { w, h } = this, bw = Math.max(2, Math.round(w * 0.07)), bh = Math.max(2, Math.round(h * 0.07)), r = [];
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2)
      if (y < bh || y >= h - bh || x < bw || x >= w - bw) r.push(y * w + x);
    return Int32Array.from(r);
  }

  // rgb: Uint8ClampedArray (RGBA, length 4n). Returns true once calibrated.
  learnBackground(rgb) {
    this.cal.push(Uint8ClampedArray.from(rgb));
    if (this.cal.length < this.o.calFrames) return false;
    const n = this.n, F = this.cal.length, bg = new Float32Array(n * 3), noise = new Float32Array(n);
    const v = new Float32Array(F);
    for (let i = 0; i < n; i++) {
      let dev = 0;
      for (let c = 0; c < 3; c++) {
        for (let k = 0; k < F; k++) v[k] = this.cal[k][i * 4 + c];
        v.sort();
        const med = v[F >> 1];
        bg[i * 3 + c] = med;
        let s = 0; for (let k = 0; k < F; k++) s += Math.abs(v[k] - med);
        dev += s / F;
      }
      noise[i] = dev;
    }
    // average the noise map over 3x3 so one lucky frame does not make a pixel hair-trigger
    const thr = new Float32Array(n), { w, h } = this;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue;
        m += noise[yy * w + xx]; c++;
      }
      thr[y * w + x] = Math.max(this.o.minThresh, this.o.noiseK * m / c);
    }
    this.bg = bg; this.noise = noise; this.thr = thr; this.cal = [];
    let mn = 0; for (let i = 0; i < n; i++) mn += noise[i]; this.noiseMean = mn / n;
    return true;
  }

  // Per-channel gain from the outer ring: undoes auto-exposure and white-balance drift.
  gain(rgb) {
    const k = [1, 1, 1];
    if (!this.bg) return k;
    const r = new Float32Array(this.ring.length);
    for (let c = 0; c < 3; c++) {
      let m = 0;
      for (const i of this.ring) { const b = this.bg[i * 3 + c]; if (b > 8) r[m++] = rgb[i * 4 + c] / b; }
      if (m < 10) continue;
      const s = r.subarray(0, m).sort();
      k[c] = Math.min(3, Math.max(0.33, s[m >> 1]));
    }
    return k;
  }

  analyze(rgb) {
    const { w, h, n, o } = this;
    // global motion: mean change vs the previous frame (only used to spot a moving phone)
    let motion = 99;
    if (this.prev) {
      let s = 0;
      for (let i = 0; i < n; i += 3) s += Math.abs(rgb[i * 4 + 1] - this.prev[i * 4 + 1]);
      motion = s / (n / 3);
    }
    const prev = this.prev;
    this.prev = Uint8ClampedArray.from(rgb);
    if (!this.bg) return { motion, present: false, reason: 'no-bg' };

    const k = this.gain(rgb), m = this.mask, bg = this.bg, thr = this.thr;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(rgb[i * 4] / k[0] - bg[i * 3]) + Math.abs(rgb[i * 4 + 1] / k[1] - bg[i * 3 + 1]) + Math.abs(rgb[i * 4 + 2] / k[2] - bg[i * 3 + 2]);
      this.dist[i] = d;
      m[i] = d > thr[i] ? 1 : 0; cnt += m[i];
    }
    // close (fill pinholes where card art matches the bed), then open (drop speckle)
    this.dilate(m, this.tmp); this.erode(this.tmp, m);
    this.erode(m, this.tmp); this.dilate(this.tmp, m);

    // If much of the outer ring changed, the phone itself moved: nothing below can be trusted.
    let ringHit = 0; for (const i of this.ring) if (this.dist[i] > thr[i]) ringHit++;
    const blob = this.largestBlob(m);
    const res = { motion, gain: k, present: false, blob, coverage: cnt / n, mask: m };
    const af = blob ? blob.area / n : 0;
    if (ringHit > this.ring.length * 0.4) { res.reason = 'moved'; return res; }
    res.empty = af < 0.008 && res.coverage < 0.02;
    if (res.empty && motion < 3 + this.noiseMean) this.updateBg(rgb, k);
    if (!blob || af < o.minArea) { res.reason = res.empty ? 'empty' : 'small'; return res; }
    if (af > o.maxArea) { res.reason = 'huge'; return res; }
    if (blob.x0 <= 0 || blob.y0 <= 0 || blob.x1 >= w - 1 || blob.y1 >= h - 1) { res.reason = 'edge'; return res; }
    if (blob.aspect < o.minAspect || blob.aspect > o.maxAspect) { res.reason = 'aspect'; return res; }
    if (blob.rectFit < o.minRectFit || blob.rectFit > o.maxRectFit) { res.reason = 'shape'; return res; }
    // motion inside the card's box, relative to the bed's own noise (1.0 = just noise)
    if (prev) {
      let s = 0, c = 0;
      for (let y = blob.y0; y <= blob.y1; y += 2) for (let x = blob.x0; x <= blob.x1; x += 2) {
        const i = (y * w + x) * 4; s += Math.abs(rgb[i + 1] - prev[i + 1]); c++;
      }
      res.localMotion = (s / Math.max(c, 1)) / (this.noiseMean / 3 + 1.2);
    } else res.localMotion = 99;
    res.present = true;
    res.sig = this.signature(rgb, k, blob);
    return res;
  }

  // Slow drift tracking: only pixels that clearly still look like bed are updated,
  // so a faint card can never be "learned" into the background.
  updateBg(rgb, k) {
    const a = this.o.bgLearn, bg = this.bg, d = this.dist, thr = this.thr;
    for (let i = 0; i < this.n; i++) {
      if (d[i] > thr[i] * 0.6) continue;
      for (let c = 0; c < 3; c++) bg[i * 3 + c] = bg[i * 3 + c] * (1 - a) + (rgb[i * 4 + c] / k[c]) * a;
    }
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
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      dst[i] = src[i] | (x > 0 && src[i - 1]) | (x < w - 1 && src[i + 1]) | (y > 0 && src[i - w]) | (y < h - 1 && src[i + w]);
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

    // Row-fill the component (cards are convex; picture areas that match the bed leave holes)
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

  // 16x10 normalized brightness signature inside the card's box: tells front from back.
  signature(rgb, k, b) {
    const { w } = this, GX = 16, GY = 10;
    const out = new Float32Array(GX * GY);
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
      const xa = b.x0 + Math.floor(i * bw / GX), xb = Math.max(b.x0 + Math.floor((i + 1) * bw / GX), xa + 1);
      const ya = b.y0 + Math.floor(j * bh / GY), yb = Math.max(b.y0 + Math.floor((j + 1) * bh / GY), ya + 1);
      let s = 0, c = 0;
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
        const p = (y * w + x) * 4; s += rgb[p] / k[0] + rgb[p + 1] / k[1] + rgb[p + 2] / k[2]; c++;
      }
      out[j * GX + i] = s / Math.max(c, 1) / 3;
    }
    let mean = 0; for (const v of out) mean += v; mean /= out.length;
    let sd = 0; for (const v of out) sd += (v - mean) ** 2; sd = Math.sqrt(sd / out.length) + 14;   // floor: plain backs must not amplify noise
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
// Steady = the card's outline has not moved for N frames (robust to sensor noise),
// with hysteresis: a single missed frame does not reset anything.
export class CaptureFlow {
  constructor(opts = {}) {
    this.o = Object.assign({ stillFrames: 5, diffSig: 0.5, singleSided: false, missFrames: 3, emptyFrames: 3 }, opts);
    this.state = 'front';
    this.still = 0; this.miss = 0; this.emptyRun = 0;
    this.lastSig = null;
    this.sawGap = true;
    this.paused = false;
    this.ref = null;            // outline we are timing stillness against
    this.smooth = null;         // smoothed outline, for a calm overlay
    this.lastPresent = null;
  }

  steady(b) {
    const r = this.ref;
    if (!r) return false;
    const tol = 0.012 * Math.max(b.L, 20) + 0.6;
    return Math.abs(b.cx - r.cx) < tol && Math.abs(b.cy - r.cy) < tol && Math.abs(b.L - r.L) < tol * 1.5 && Math.abs(b.S - r.S) < tol * 1.5;
  }

  smoothBlob(b) {
    if (!this.smooth || Math.hypot(b.cx - this.smooth.cx, b.cy - this.smooth.cy) > 6) { this.smooth = { ...b }; return this.smooth; }
    const a = 0.35, s = this.smooth;
    for (const k of ['cx', 'cy', 'L', 'S']) s[k] += (b[k] - s[k]) * a;
    let da = b.angle - s.angle; while (da > Math.PI / 2) da -= Math.PI; while (da < -Math.PI / 2) da += Math.PI;
    s.angle += da * a;
    return s;
  }

  step(r) {
    if (this.paused) return { type: 'paused' };
    if (!r.present) {
      this.miss++;
      this.emptyRun = r.empty ? this.emptyRun + 1 : 0;
      if (this.emptyRun >= this.o.emptyFrames) this.sawGap = true;
      if (this.miss <= this.o.missFrames && this.lastPresent) return { type: 'settling', progress: this.still / this.o.stillFrames, blob: this.smooth, held: true };
      this.still = 0; this.ref = null; this.smooth = null; this.lastPresent = null;
      return { type: r.empty ? 'waiting' : 'unsure', reason: r.reason };
    }
    this.miss = 0; this.emptyRun = 0;
    this.lastPresent = r;
    const blob = this.smoothBlob(r.blob);
    const d = sigDistance(r.sig, this.lastSig);
    if (!(this.sawGap || d > this.o.diffSig)) {
      this.still = 0; this.ref = null;
      return { type: this.state === 'back' ? 'need-flip' : 'need-next', dist: d, blob };
    }
    const calm = (r.localMotion ?? 0) < 3.0;
    if (this.steady(r.blob) && calm) this.still++;
    else { this.still = 0; this.ref = { ...r.blob }; }
    if (this.still < this.o.stillFrames) return { type: 'settling', progress: this.still / this.o.stillFrames, blob };
    this.still = 0; this.ref = null;
    return { type: 'shoot', side: this.state, dist: d, blob };
  }

  shot(side, sig) {
    this.lastSig = sig;
    this.sawGap = false;
    this.state = side === 'front' && !this.o.singleSided ? 'back' : 'front';
  }

  restart() { this.state = 'front'; this.lastSig = null; this.sawGap = true; this.still = 0; this.ref = null; }
}
