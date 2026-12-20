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
  c.fillStyle = '#f4efe2'; c.fillRect(0, 0, w, h);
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
  c.fillStyle = '#efe8d6'; c.fillRect(0, 0, w, h);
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
  (function tick() { scene.draw((performance.now() - t0) / 1000); requestAnimationFrame(tick); })();
  return scene.canvas.captureStream(30);
}

// Deterministic scene: draw(t) renders the bed at time t (seconds). Used by the live demo and by test.html.
export function demoScene() {
  const W = 600, H = 800;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const c = cv.getContext('2d', { willReadFrequently: true });
  const CW = 300, CH = 191;
  const card = document.createElement('canvas'); card.width = CW; card.height = CH;
  const cc = card.getContext('2d');
  const T = 5.6;   // seconds per card
  function hand(x, y) {
    c.fillStyle = '#c99a7a';
    c.beginPath(); c.ellipse(x, y, 60, 90, 0.2, 0, Math.PI * 2); c.fill();
    c.fillRect(x - 40, y, 80, H);
  }
  function draw(t) {
    const idx = Math.floor(t / T), u = t - idx * T;
    const ae = u < 5.2 ? 0.92 : 1.0;    // auto exposure dips while a bright card is in view
    c.fillStyle = `rgb(${24 * ae},${24 * ae},${27 * ae})`; c.fillRect(0, 0, W, H);
    c.fillStyle = `rgb(${48 * ae},${49 * ae},${54 * ae})`;
    c.fillRect(40, 150, W - 80, 10); c.fillRect(40, 150, 10, H - 150); c.fillRect(W - 50, 150, 10, H - 150);
    const cx = W / 2, cy = H * 0.45;
    let y = cy, sx = 1, back = false, handAt = null;
    if (u < 0.7) { y = cy + (1 - u / 0.7) * 500; handAt = [cx, y + 120]; }
    else if (u < 1.1) handAt = [cx, cy + 120 + (u - 0.7) * 1500];
    else if (u < 2.4) {}
    else if (u < 3.4) { const p = u - 2.4; sx = Math.abs(Math.cos(p * Math.PI)); back = p > 0.5; handAt = [cx + 160, cy + 40]; }
    else if (u < 4.8) back = true;
    else if (u < 5.5) { back = true; y = cy + ((u - 4.8) / 0.7) * 600; handAt = [cx, y + 120]; }
    else y = 9999;
    if (y < H + 200) {
      (back ? drawBack : drawFront)(cc, CW, CH, idx);
      c.save(); c.translate(cx, y); c.rotate(0.03 * Math.sin(idx * 2.1)); c.scale(Math.max(sx, 0.02), 1);
      c.globalAlpha = 1; c.filter = `brightness(${ae})`;
      c.drawImage(card, -CW * 0.575, -CH * 0.575, CW * 1.15, CH * 1.15);
      c.restore(); c.filter = 'none';
    }
    if (handAt) hand(handAt[0], handAt[1]);
    const img = c.getImageData(0, 0, W, H), d = img.data;
    for (let i = 0; i < d.length; i += 16) { const n = (Math.random() - 0.5) * 8; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
    c.putImageData(img, 0, 0);
  }
  return { canvas: cv, draw, period: T };
}
