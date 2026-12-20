// Demo camera: a synthetic overhead view of the stand so the app can be tried
// (and tested) without a stand. Cards slide in by "hand", get flipped, get removed.
// Simulates sensor noise and auto-exposure swings.

function rnd(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

const TOWNS = ['Asbury Park', 'Lake George', 'Gettysburg', 'Mackinac Island', 'Route 66', 'Niagara Falls', 'Miami Beach', 'Yellowstone'];

function drawFront(c, w, h, i) {
  const r = rnd(i * 97 + 5);
  const hue = Math.floor(r() * 360);
  const g = c.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, `hsl(${hue},55%,70%)`); g.addColorStop(1, `hsl(${(hue + 40) % 360},45%,45%)`);
  c.fillStyle = '#e6d6b8'; c.fillRect(0, 0, w, h);
  const m = w * 0.05;
  c.fillStyle = g; c.fillRect(m, m, w - 2 * m, h - 2 * m);
  for (let k = 0; k < 7; k++) {
    c.fillStyle = `hsl(${Math.floor(r() * 360)},35%,${25 + r() * 30}%)`;
    const bw = (w - 2 * m) / 7, bh = (0.2 + r() * 0.45) * h;
    c.fillRect(m + k * bw, h - m - bh, bw * 0.9, bh);
  }
  c.fillStyle = '#fff8e6'; c.font = `bold ${h * 0.12}px Georgia`; c.textAlign = 'center';
  c.fillText('Greetings from', w / 2, h * 0.25);
  c.fillText(TOWNS[i % TOWNS.length], w / 2, h * 0.42);
}

function drawBack(c, w, h, i) {
  c.fillStyle = '#ddcba8'; c.fillRect(0, 0, w, h);
  c.strokeStyle = '#6b5d4a'; c.lineWidth = Math.max(1, w / 300);
  c.beginPath(); c.moveTo(w * 0.5, h * 0.18); c.lineTo(w * 0.5, h * 0.92); c.stroke();
  c.fillStyle = '#6b5d4a'; c.font = `${h * 0.09}px Georgia`; c.textAlign = 'center';
  c.fillText('POST CARD', w / 2, h * 0.12);
  for (let k = 0; k < 4; k++) { c.beginPath(); c.moveTo(w * 0.56, h * (0.5 + k * 0.11)); c.lineTo(w * 0.93, h * (0.5 + k * 0.11)); c.stroke(); }
  c.strokeRect(w * 0.8, h * 0.06, w * 0.13, h * 0.2);
  if (i % 2) {
    c.fillStyle = '#2b3a8c'; c.font = `italic ${h * 0.07}px cursive`; c.textAlign = 'left';
    for (let k = 0; k < 4; k++) c.fillText('Having a swell time here', w * 0.05, h * (0.35 + k * 0.12));
  }
}

export function demoStream() {
  const scene = demoScene();
  const t0 = performance.now();
  (function tick() { scene.draw((performance.now() - t0) / 1000 - 4); requestAnimationFrame(tick); })();   // 4 s of empty table first, for calibration
  return scene.canvas.captureStream(30);
}

// Deterministic scene: draw(t) renders the bed at time t (seconds). Used by the live demo and by test.html.
// Landscape 800x600, as the phone lies sideways. Deliberately hard: light wood table, cream cards
// that barely differ from it, heavy sensor noise, auto-exposure and white-balance drift,
// a stand that wobbles half a pixel, and a hand that lingers near the card.
export function demoScene(opts = {}) {
  const W = 800, H = 600, hard = opts.hard !== false;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const c = cv.getContext('2d', { willReadFrequently: true });
  const CW = 300, CH = 191;
  const card = document.createElement('canvas'); card.width = CW; card.height = CH;
  const cc = card.getContext('2d');
  // wood table texture, drawn once
  const bed = document.createElement('canvas'); bed.width = W + 8; bed.height = H + 8;
  const bc = bed.getContext('2d');
  const r = rnd(7);
  bc.fillStyle = hard ? '#cdb48f' : '#18181b'; bc.fillRect(0, 0, W + 8, H + 8);
  if (hard) for (let k = 0; k < 140; k++) { bc.fillStyle = `rgba(${120 + r() * 40},${85 + r() * 30},${50 + r() * 20},${0.05 + r() * 0.08})`; bc.fillRect(0, r() * (H + 8), W + 8, 1 + r() * 4); }
  bc.fillStyle = '#3a3a40'; bc.fillRect(54, 4, 12, H + 4); bc.fillRect(54, 4, W - 50, 12);    // stand rails (left + back)
  const T = 5.6;
  function hand(x, y) {
    c.fillStyle = '#c4906c';
    c.beginPath(); c.ellipse(x, y, 70, 100, 0.2, 0, Math.PI * 2); c.fill();
    c.fillRect(x - 45, y, 90, H);
  }
  function draw(t) {
    const idx = Math.floor(Math.max(t, 0) / T), u = t < 0 ? 5.58 : t - idx * T;
    const ae = (u > 0.6 && u < 5.2) ? 0.9 : 1.0;                     // exposure dips with a card in view
    const wb = 1 + 0.04 * Math.sin(t * 0.7);                          // white balance drifts
    const jx = hard ? 0.5 * Math.sin(t * 9.1) : 0, jy = hard ? 0.5 * Math.cos(t * 7.3) : 0;   // stand wobble
    c.drawImage(bed, -4 + jx, -4 + jy);
    const cx = W * 0.5, cy = H * 0.5;
    let x = cx, sx = 1, back = false, handAt = null;
    // card slides in from the right (where your hand is), hand lingers, flip, remove to the right
    if (u < 0.7) { x = cx + (1 - u / 0.7) * 520; handAt = [x + 160, cy + 60]; }
    else if (u < 1.2) handAt = [cx + 160 + (u - 0.7) * 300, cy + 80];      // hand hovers beside it, then leaves
    else if (u < 1.6) handAt = [cx + 310 + (u - 1.2) * 1200, cy + 90];
    else if (u < 2.4) {}
    else if (u < 3.4) { const p = u - 2.4; sx = Math.abs(Math.cos(p * Math.PI)); back = p > 0.5; handAt = [cx + 190, cy + 40]; }
    else if (u < 4.8) back = true;
    else if (u < 5.5) { back = true; x = cx + ((u - 4.8) / 0.7) * 700; handAt = [x + 160, cy + 60]; }
    else x = 9999;
    if (x < W + 300) {
      (back ? drawBack : drawFront)(cc, CW, CH, idx);
      c.save(); c.translate(x + jx, cy + jy); c.rotate(0.03 * Math.sin(idx * 2.1)); c.scale(Math.max(sx, 0.02), 1);
      c.drawImage(card, -CW * 0.6, -CH * 0.6, CW * 1.2, CH * 1.2);
      c.restore();
    }
    if (handAt) hand(handAt[0], handAt[1]);
    const img = c.getImageData(0, 0, W, H), d = img.data, amp = hard ? 18 : 8;
    for (let i = 0; i < d.length; i += 4) {
      const n = (Math.random() - 0.5) * amp;
      d[i] = d[i] * ae * wb + n; d[i + 1] = d[i + 1] * ae + n; d[i + 2] = d[i + 2] * ae / wb + n;
    }
    c.putImageData(img, 0, 0);
  }
  return { canvas: cv, draw, period: T, W, H };
}
