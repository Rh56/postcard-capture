import { CardDetector, CaptureFlow } from './detector.js';
import { queue, GitHub, Uploader } from './store.js';

const APP = 'capture-3.0';
const $ = (s) => document.querySelector(s);
const AW = 160;                     // analysis long side (px)
const OUT_MAX = 3200;               // long side of saved photos (eBay zoom wants 1600+; this leaves room)
const JPEG_Q = 0.93;
const DEMO = new URLSearchParams(location.search).has('demo');

// ------------------------------------------------------------ settings
const DEF = { owner: '', repo: 'postcard-inbox', branch: 'main', token: '', box: 'A', nextSlot: 1, boxSize: 100, camera: '', rotate: 'auto', speed: 'normal', voice: true, single: false, auto: true, debug: false };
const S = Object.assign({}, DEF, JSON.parse(localStorage.getItem('pc.settings') || '{}'));
if (S.rotate === 0 || S.rotate === '0') S.rotate = 'auto';   // v1 default -> v2 auto
const save = () => localStorage.setItem('pc.settings', JSON.stringify(S));
const gh = () => new GitHub(S);
const STILL = { fast: 3, normal: 5, careful: 8 };

// ------------------------------------------------------------ sound
let ac;
function beep(freqs, dur = 0.09, gap = 0.03) {
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    let t = ac.currentTime;
    for (const f of freqs) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = f; o.type = 'sine';
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur + 0.02);
      t += dur + gap;
    }
  } catch {}
}
function say(text) {
  if (!S.voice || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.rate = 1.15; speechSynthesis.speak(u);
}

// ------------------------------------------------------------ camera
const video = $('#video');
let stream, track;
async function listCameras() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const sel = $('#set-camera');
  sel.innerHTML = devs.map((d, i) => `<option value="${d.deviceId}">${d.label || 'Camera ' + (i + 1)}</option>`).join('');
  // Prefer the plain wide "Back Camera": the virtual multi-camera devices jump to macro / ultra-wide.
  const pick = devs.find((d) => d.deviceId === S.camera) || devs.find((d) => /^back camera$/i.test(d.label)) || devs.find((d) => /back|rear|environment/i.test(d.label));
  if (pick) sel.value = pick.deviceId;
  return pick?.deviceId;
}
// Open a camera, falling back to simpler requests. iPhones change camera IDs between sessions,
// so a saved ID can be stale ("Invalid constraint"); that must never stop the app.
async function openCamera(id) {
  const size = { width: { ideal: 4032 }, height: { ideal: 3024 } };
  const tries = [...(id ? [{ ...size, deviceId: { exact: id } }] : []), { ...size, facingMode: { ideal: 'environment' } }, { facingMode: 'environment' }, true];
  let err;
  for (const v of tries) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: false, video: v }); }
    catch (e) { err = e; if (e.name === 'NotAllowedError') break; }     // permission refused: don't ask again
  }
  throw err;
}
async function startCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (DEMO) {
    const { demoStream } = await import('./demo.js');
    stream = demoStream();
  } else {
    stream = await openCamera(S.camera);
    // Labels are only readable once a camera is open: now find the plain wide back camera.
    const id = await listCameras();
    if (id && stream.getVideoTracks()[0].getSettings().deviceId !== id) {
      stream.getTracks().forEach((t) => t.stop());        // iOS runs one camera at a time
      stream = await openCamera(id);
    }
    S.camera = stream.getVideoTracks()[0].getSettings().deviceId || ''; save();
  }
  track = stream.getVideoTracks()[0];
  if (!DEMO) {   // ask for the full 12 MP sensor if iOS gave us less
    const st = track.getSettings?.() || {};
    if (Math.max(st.width || 0, st.height || 0) < 4000) { try { await track.applyConstraints({ width: { ideal: 4032 }, height: { ideal: 3024 } }); } catch {} }
  }
  video.srcObject = stream;
  await video.play();
  const caps = track.getCapabilities?.() || {};
  $('#btn-torch').hidden = !caps.torch;
  $('#res').textContent = `${video.videoWidth}×${video.videoHeight}`;
}

// ------------------------------------------------------------ frame grabbing
const small = document.createElement('canvas');
const sctx = small.getContext('2d', { willReadFrequently: true });
const full = document.createElement('canvas');
const fctx = full.getContext('2d', { willReadFrequently: true });

// Rotation that makes the image match what you see from your seat (card long side horizontal).
// Phone lying sideways, top to your left: landscape UI needs 0; if iOS thinks it is portrait, the
// picture's "up" is your left, so turn it 90 degrees counterclockwise (= 270 clockwise).
function rotation() {
  if (S.rotate !== 'auto') return ((parseInt(S.rotate, 10) % 360) + 360) % 360;
  if (!S.auto) return 0;                       // hand-held: show and save exactly what you see
  return video.videoHeight > video.videoWidth ? 270 : 0;
}

// Draw the video rotated into a canvas whose long side is `long` px.
function drawRotated(ctx, canvas, long) {
  const vw = video.videoWidth, vh = video.videoHeight, rot = rotation();
  const sw = rot % 180 ? vh : vw, sh = rot % 180 ? vw : vh;
  const k = long / Math.max(sw, sh);
  const w = Math.round(sw * k), h = Math.round(sh * k);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.save();
  ctx.translate(w / 2, h / 2); ctx.rotate(rot * Math.PI / 180);
  ctx.drawImage(video, -vw * k / 2, -vh * k / 2, vw * k, vh * k);
  ctx.restore();
  return [w, h];
}
function grabRGB() {
  const [w, h] = drawRotated(sctx, small, AW);
  return { rgb: sctx.getImageData(0, 0, w, h).data, w, h };
}

// Show the live preview in the camera's true shape (never stretched), turned like the photos.
function layoutPreview() {
  const box = $('.viewer'), rot = rotation(), vw = video.videoWidth || 4, vh = video.videoHeight || 3;
  const ar = rot % 180 ? vh / vw : vw / vh;
  const land = innerWidth > innerHeight;
  box.style.width = ''; box.style.height = '';
  const cs = getComputedStyle(document.body);
  const colW = land ? parseFloat(cs.gridTemplateColumns) : document.body.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const maxH = land ? innerHeight - 56 : innerHeight * 0.52;
  const W = Math.round(Math.min(colW, maxH * ar)), H = Math.round(W / ar);
  Object.assign(box.style, { width: W + 'px', height: H + 'px', maxHeight: 'none', maxWidth: 'none', aspectRatio: 'auto' });
  Object.assign(video.style, { width: (rot % 180 ? H : W) + 'px', height: (rot % 180 ? W : H) + 'px', left: '50%', top: '50%', transform: `translate(-50%,-50%) rotate(${rot}deg)` });
}
video.addEventListener('resize', () => running && layoutPreview());     // phone was turned

// The card outline drawn on screen: a postcard shape (5.5 x 3.5 in), centered.
const CARD_AR = 5.5 / 3.5;
function guideRect(w, h) {
  const gw = Math.min(w * 0.88, h * 0.80 * CARD_AR), gh = gw / CARD_AR;
  return { x: (w - gw) / 2, y: (h - gh) / 2, w: gw, h: gh };
}
// Only crop to a detected card when it is clearly a whole card inside the frame.
function trusted(b, w, h) {
  if (!b || b.rectFit < 0.9 || b.rectFit > 1.08 || b.aspect < 1.25 || b.aspect > 1.85) return false;
  const c = Math.cos(b.angle), n = Math.sin(b.angle), L = b.L * 0.53, H = b.S * 0.53;
  return [[L, H], [L, -H], [-L, H], [-L, -H]].every(([x, y]) => { const X = b.cx + x * c - y * n, Y = b.cy + x * n + y * c; return X >= 0 && Y >= 0 && X <= w && Y <= h; });
}
// Color fingerprint of the guide area: catches shooting the same side twice.
function colorPrint() {
  const { rgb, w, h } = grabRGB(), g = guideRect(w, h), H = new Float32Array(64); let n = 0;
  for (let y = Math.ceil(g.y); y < g.y + g.h; y++) for (let x = Math.ceil(g.x); x < g.x + g.w; x++) {
    const i = (y * w + x) * 4; H[(rgb[i] >> 6) * 16 + (rgb[i + 1] >> 6) * 4 + (rgb[i + 2] >> 6)]++; n++;
  }
  return H.map((v) => v / n);
}
const samePrint = (a, b) => a && b && a.reduce((s, v, i) => s + Math.min(v, b[i]), 0) > 0.85;
window.addEventListener('resize', () => running && layoutPreview());

// Variance of the Laplacian on a crop: higher = sharper.
function sharpness(ctx, cx, cy, size) {
  size = Math.max(16, Math.round(size));
  const x0 = Math.max(0, Math.round(cx - size / 2)), y0 = Math.max(0, Math.round(cy - size / 2));
  const d = ctx.getImageData(x0, y0, size, size).data;
  const w = size; let s = 0, s2 = 0, n = 0;
  const gray = (i) => 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  for (let y = 1; y < w - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
    const i = y * w + x;
    const l = 4 * gray(i) - gray(i - 1) - gray(i + 1) - gray(i - w) - gray(i + w);
    s += l; s2 += l * l; n++;
  }
  return s2 / n - (s / n) ** 2;
}

// Burst of 3 full-res frames, keep the sharpest, deskew + crop the card, encode JPEG.
// blob = null (manual shot, no card found): keep the whole frame.
async function shoot(blob) {
  const fullLong = Math.max(video.videoWidth, video.videoHeight);
  let best = null;
  for (let i = 0; i < 4; i++) {
    const [w, h] = drawRotated(fctx, full, fullLong);
    const k = w / small.width;
    const sh = blob ? sharpness(fctx, blob.cx * k, blob.cy * k, Math.min(500, blob.S * k * 0.6)) : sharpness(fctx, w / 2, h / 2, 500);
    if (!best || sh > best.sh) { best?.bmp.close(); best = { sh, bmp: await createImageBitmap(full), k, w, h }; }
    await new Promise((r) => setTimeout(r, 60));
  }
  const { bmp, k } = best;
  const out = document.createElement('canvas');
  const o = out.getContext('2d');
  o.imageSmoothingQuality = 'high';
  if (blob) {
    let a = blob.angle; while (a > Math.PI / 4) a -= Math.PI / 2; while (a <= -Math.PI / 4) a += Math.PI / 2;
    const longHoriz = Math.abs(Math.cos(blob.angle)) >= Math.abs(Math.sin(blob.angle));
    const pad = 1.06;   // keep a sliver of background so buyers can see the corners
    const ow = (longHoriz ? blob.L : blob.S) * k * pad, oh = (longHoriz ? blob.S : blob.L) * k * pad;
    const sc = Math.min(1, OUT_MAX / Math.max(ow, oh));
    out.width = Math.round(ow * sc); out.height = Math.round(oh * sc);
    o.translate(out.width / 2, out.height / 2); o.rotate(-a); o.scale(sc, sc);
    o.drawImage(bmp, -blob.cx * k, -blob.cy * k);
  } else {
    // Guide area plus generous room; the Mac finds the exact edges and straightens it.
    const g = guideRect(best.w, best.h), m = g.w * 0.09;
    const x0 = Math.max(0, g.x - m), y0 = Math.max(0, g.y - m), x1 = Math.min(best.w, g.x + g.w + m), y1 = Math.min(best.h, g.y + g.h + m);
    const sc = Math.min(1, OUT_MAX / Math.max(x1 - x0, y1 - y0));
    out.width = Math.round((x1 - x0) * sc); out.height = Math.round((y1 - y0) * sc);
    o.drawImage(bmp, x0, y0, x1 - x0, y1 - y0, 0, 0, out.width, out.height);
  }
  bmp.close();     // free the full-size frame now: hundreds of these would crash a phone
  const jpg = await new Promise((r) => out.toBlob(r, 'image/jpeg', JPEG_Q));
  return { jpg, w: out.width, h: out.height, sharp: Math.round(best.sh), cropped: !!blob };
}

// ------------------------------------------------------------ capture state
let det = null;
const flow = new CaptureFlow({ stillFrames: STILL[S.speed] || 5, singleSided: S.single });
let running = false, busy = false, current = null, session = 0, mode = 'calibrate';
const cardId = (slot) => `${S.box}${String(slot).padStart(3, '0')}`;
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
// A..Z, then AA, AB, ...
function nextBox(b) {
  const m = /^([A-Z]*)([A-Z])$/.exec(b);
  if (!m) return b + '2';
  return m[2] === 'Z' ? (m[1] ? nextBox(m[1]) : 'A') + 'A' : m[1] + String.fromCharCode(m[2].charCodeAt(0) + 1);
}

async function onShoot(side, r) {
  busy = true;
  if (!trusted(r.blob, small.width, small.height)) r = { ...r, blob: null };
  const flash = $('#flash'); flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
  beep([1400], 0.05);
  try {
    const shot = await shoot(r.blob);
    if (side === 'front' && !(current?.retake && !current.sides.front)) {
      if (S.nextSlot > S.boxSize) {                       // box full: roll over to the next box
        S.box = nextBox(S.box); S.nextSlot = 1; save();
        toast(`Box full. Start box ${S.box}`); say(`Box ${S.box}`);
      }
      const slot = S.nextSlot;
      current = { id: cardId(slot), box: S.box, slot, sides: {}, captured_at: stamp() };
      S.nextSlot++; save();
    }
    current.sides[side] = { w: shot.w, h: shot.h, sharpness: shot.sharp, cropped: shot.cropped };
    const base = `inbox/${current.box}/${current.id}`;
    if (!DEMO) await queue.add({ key: `${current.id}/${side}`, path: `${base}/${side}.jpg`, blob: shot.jpg, overwrite: !!current.retake });
    else (window.demoShots ||= []).push({ id: current.id, side, w: shot.w, h: shot.h, cropped: shot.cropped, url: URL.createObjectURL(shot.jpg) });
    const small = $(`#last-${side}`); if (small.src.startsWith('blob:')) URL.revokeObjectURL(small.src);
    small.src = URL.createObjectURL(shot.jpg);
    if (shot.sharp < 40) toast('That one may be blurry. Tap its small picture to check, Redo last to retake');
    $('#last-id').textContent = current.id;
    flow.shot(side, r.sig || null);
    if (!r.blob) flow.state = side === 'front' && !S.single ? 'back' : 'front';
    if (side === 'back' || S.single) {
      const meta = { id: current.id, box: current.box, slot: current.slot, captured_at: current.captured_at, sides: current.sides, single_sided: !current.sides.back, app: APP };
      if (!DEMO) await queue.add({ key: `${current.id}/card`, path: `${base}/card.json`, text: JSON.stringify(meta, null, 2), overwrite: true });
      if (!current.sides.back) $('#last-back').removeAttribute('src');
      session++;
      beep([880, 1320], 0.08); say('Next');
      current = null;
    } else {
      $('#last-back').removeAttribute('src');
      beep([660, 990], 0.08); say('Flip');
    }
    uploader.kick();
  } catch (e) { toast('Capture failed: ' + e.message); }
  busy = false;
  render();
}

let lastStatus = '';
function setStatus(key, big, small = '') {
  const sig = key + big + small;
  if (sig === lastStatus) return;
  lastStatus = sig;
  $('#big').textContent = big;
  $('#small').textContent = small;
  document.body.dataset.state = key.split(':')[0];
}
const hint = (reason) => ({ edge: 'Hand in view: let go of the card', shape: 'Hand in view: let go of the card', aspect: 'Is that a postcard?', small: 'Card too small or too far', huge: 'Too much changed: tap Recalibrate if the light moved' }[reason] || '');

let lastR = null, lastEv = null, moving = 0;
function loop() {
  if (!running) return;
  if (!S.auto && video.readyState >= 2) {
    const back = flow.state === 'back', id = back ? current?.id : cardId(S.nextSlot > S.boxSize ? 1 : S.nextSlot);
    drawGuide(back ? 'BACK of card' : 'FRONT of card');
    if (busy) setStatus('busy', 'Hold still', 'Taking the photo');
    else if (flow.paused) setStatus('paused', 'Paused', 'Tap Resume');
    else setStatus(back ? 'flip' : 'manual', back ? 'Flip it' : 'Front side', back ? `${id} back: fit corners, tap` : `${id}: fit corners, tap`);
  } else if (!busy && video.readyState >= 2) {
    const { rgb, w, h } = grabRGB();
    if (!det || det.w !== w || det.h !== h) { det = new CardDetector(w, h); mode = 'calibrate'; layoutPreview(); }
    if (mode === 'calibrate') {
      setStatus('calibrate', 'Clear the bed', 'Learning the empty table: keep hands out');
      if (det.learnBackground(rgb)) { mode = 'run'; beep([520, 780], 0.07); }
      drawOverlay(null, null);
    } else {
      const r = det.analyze(rgb);
      const ev = flow.step(r);
      lastR = r; lastEv = ev;
      // the whole picture keeps changing with no card: the phone itself is moving
      moving = r.reason === 'moved' ? moving + 1 : 0;
      drawOverlay(r, ev);
      const back = flow.state === 'back';
      const nextId = current?.retake && !current.sides.front ? current.id : cardId(S.nextSlot > S.boxSize ? 1 : S.nextSlot);
      if (moving > 12) setStatus('unsure', 'Phone moved', 'On the stand: tap Recalibrate. In your hand: tap Auto to switch to Manual');
      else if (ev.type === 'shoot') { (window.pcLog ||= []).push({ t: +(performance.now() / 1000).toFixed(2), side: ev.side, local: +(r.localMotion ?? -1).toFixed(2), aspect: +r.blob.aspect.toFixed(2), fit: +r.blob.rectFit.toFixed(2), dist: +ev.dist?.toFixed?.(2) }); onShoot(ev.side, r); }
      else if (ev.type === 'paused') setStatus('paused', 'Paused', 'Tap Resume');
      else if (ev.type === 'settling') setStatus('settling', 'Hold still', back ? `${current?.id || ''} back` : `${nextId} front`);
      else if (ev.type === 'need-flip') setStatus('flip', 'Flip it', `${current?.id || ''} front saved`);
      else if (ev.type === 'need-next') setStatus('next', 'Next card', `${$('#last-id').textContent} saved`);
      else if (ev.type === 'waiting') setStatus('ready', back ? 'Back side' : 'Place a card', back ? `${current?.id} back` : `${nextId} is next`);
      else setStatus('unsure:' + ev.reason, back ? 'Back side' : 'Place a card', hint(ev.reason));
    }
  }
  setTimeout(loop, 70);
}

// Manual shutter: tap the picture.
let lastPrint = null, forceUntil = 0, lastTap = 0;
async function manualShoot() {
  if (!running || busy || Date.now() - lastTap < 700) return;
  lastTap = Date.now();
  const side = flow.state, print = colorPrint();
  if (side === 'back' && samePrint(print, lastPrint) && Date.now() > forceUntil) {
    forceUntil = Date.now() + 5000;
    beep([300, 220], 0.12);
    return toast('That still looks like the front. Flip the card, or tap again to keep it');
  }
  forceUntil = 0;
  await onShoot(side, S.auto && lastR?.present ? lastR : { blob: null, sig: null });
  lastPrint = flow.state === 'back' ? print : null;
}
function drawGuide(label) {
  const vw = ov.clientWidth, vh = ov.clientHeight, dpr = Math.min(3, devicePixelRatio || 1);
  if (ov.width !== Math.round(vw * dpr)) { ov.width = Math.round(vw * dpr); ov.height = Math.round(vh * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0); octx.clearRect(0, 0, vw, vh);
  const g = guideRect(vw, vh), k = Math.min(28, g.h / 4), col = flow.state === 'back' ? '#5aa9ff' : '#ffffff';
  octx.fillStyle = 'rgba(0,0,0,.35)';
  octx.beginPath(); octx.rect(0, 0, vw, vh); octx.rect(g.x, g.y, g.w, g.h); octx.fill('evenodd');
  octx.strokeStyle = col; octx.lineWidth = 4; octx.lineCap = 'round';
  for (const [x, y, sx, sy] of [[g.x, g.y, 1, 1], [g.x + g.w, g.y, -1, 1], [g.x, g.y + g.h, 1, -1], [g.x + g.w, g.y + g.h, -1, -1]]) {
    octx.beginPath(); octx.moveTo(x + sx * k, y); octx.lineTo(x, y); octx.lineTo(x, y + sy * k); octx.stroke();
  }
  octx.font = '600 15px -apple-system, sans-serif'; octx.textAlign = 'center';
  const tw = octx.measureText(label).width + 22;
  octx.fillStyle = col; octx.beginPath(); octx.rect(vw / 2 - tw / 2, g.y + g.h - 34, tw, 26); octx.fill();
  octx.fillStyle = '#141414'; octx.fillText(label, vw / 2, g.y + g.h - 16);
  octx.textAlign = 'start'; octx.setTransform(1, 0, 0, 1, 0, 0);
}

const ov = $('#overlay'), octx = ov.getContext('2d');
const mc = document.createElement('canvas'), mctx = mc.getContext('2d');
function drawOverlay(r, ev) {
  const vw = ov.clientWidth, vh = ov.clientHeight;
  octx.setTransform(1, 0, 0, 1, 0, 0);
  if (ov.width !== vw || ov.height !== vh) { ov.width = vw; ov.height = vh; }
  octx.clearRect(0, 0, vw, vh);
  if (!det) return;
  const k = vw / det.w;
  if (S.debug && r?.mask) {                                       // what the detector sees, top-left
    if (mc.width !== det.w) { mc.width = det.w; mc.height = det.h; }
    const img = mctx.createImageData(det.w, det.h);
    for (let i = 0; i < r.mask.length; i++) { const on = r.mask[i]; img.data[i * 4] = on ? 61 : 0; img.data[i * 4 + 1] = on ? 220 : 0; img.data[i * 4 + 2] = on ? 132 : 0; img.data[i * 4 + 3] = on ? 255 : 120; }
    mctx.putImageData(img, 0, 0);
    octx.drawImage(mc, 6, 6, det.w * 1.2, det.h * 1.2);
    octx.fillStyle = '#fff'; octx.font = '12px ui-monospace,monospace';
    octx.fillText(`${r.reason || 'card'} motion ${r.motion?.toFixed(1)} local ${(r.localMotion ?? 0).toFixed(1)} noise ${det.noiseMean?.toFixed(1)}`, 8, det.h * 1.2 + 20);
  }
  const b = ev?.blob || (r?.present ? r.blob : null);
  if (!b) return;
  octx.save();
  octx.translate(b.cx * k, b.cy * k); octx.rotate(b.angle);
  const col = ev?.type === 'settling' ? '#ffb020' : ev?.type === 'need-flip' ? '#5aa9ff' : ev?.type === 'need-next' ? '#3ddc84' : '#ffffff';
  octx.strokeStyle = col; octx.lineWidth = 3;
  octx.strokeRect(-b.L * k / 2, -b.S * k / 2, b.L * k, b.S * k);
  if (ev?.type === 'settling') {                                   // fill bar = time until the shot
    octx.fillStyle = col; octx.fillRect(-b.L * k / 2, b.S * k / 2 + 6, b.L * k * Math.min(1, ev.progress || 0), 5);
  }
  octx.restore();
}

// ------------------------------------------------------------ UI
const uploader = new Uploader(gh, () => render());
async function render() {
  const n = await queue.count();
  $('#count').textContent = session;
  $('#pending').textContent = n;
  $('#up-state').textContent = !gh().ok ? 'Set up GitHub in Settings to upload' : uploader.error ? uploader.error : !navigator.onLine ? 'Offline: photos are safe, will upload later' : n ? 'Uploading' : 'All uploaded';
  document.body.classList.toggle('up-err', !!uploader.error || !gh().ok);
  $('#box').textContent = S.box;
  $('#btn-single').classList.toggle('on', S.single);
  $('#btn-pause').textContent = flow.paused ? 'Resume' : 'Pause';
  $('#btn-auto').textContent = S.auto ? 'Auto' : 'Manual';
  $('#btn-auto').classList.toggle('on', !S.auto);
  $('#box-slot').textContent = `${S.box} · ${Math.min(S.nextSlot - 1, S.boxSize)}/${S.boxSize}`;
}
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3500); }

async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && running) keepAwake(); });

// Never reuse a card number that is already on GitHub (e.g. after clearing Safari data).
async function skipUsedSlots() {
  if (!gh().ok) return;
  try {
    const names = await Promise.race([gh().list(`inbox/${S.box}`), new Promise((r) => setTimeout(() => r([]), 4000))]);
    const max = names.map((n) => parseInt(n.slice(S.box.length), 10)).filter((x) => !isNaN(x)).reduce((a, b) => Math.max(a, b), 0);
    if (S.nextSlot <= max) { S.nextSlot = max + 1; save(); render(); }
  } catch {}   // offline: numbering continues from the phone's own count
}

$('#btn-start').onclick = async () => {
  beep([440], 0.01);   // unlocks audio on iOS
  if (S.voice && 'speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  try {
    await startCamera();
    if (!DEMO) await skipUsedSlots();
    document.body.classList.add('running');
    layoutPreview();
    running = true; mode = 'calibrate'; det = null; keepAwake(); loop();
  } catch (e) { toast('Camera error: ' + e.message); }
};
$('#btn-pause').onclick = () => { flow.paused = !flow.paused; render(); };
$('#btn-auto').onclick = () => { S.auto = !S.auto; save(); det = null; mode = 'calibrate'; layoutPreview(); render(); toast(S.auto ? 'Auto: shoots when the card is still' : 'Manual: line the card up in the corners and tap'); };
for (const k of ['front', 'back']) $(`#last-${k}`).onclick = (e) => { $('#big-photo img').src = e.target.src; $('#big-photo').classList.add('open'); };
$('#big-photo').onclick = () => $('#big-photo').classList.remove('open');
$('.viewer').addEventListener('click', (e) => { if (e.target.id !== 'btn-start') manualShoot(); });
$('#btn-recal').onclick = () => { mode = 'calibrate'; det = null; toast('Clear the bed: relearning background'); };
$('#btn-single').onclick = () => { S.single = !S.single; save(); flow.o.singleSided = S.single; render(); toast(S.single ? 'Front only: one photo per card' : 'Front and back'); };
$('#btn-redo').onclick = () => {
  const last = current?.id || $('#last-id').textContent;
  if (!last || last === '—') return toast('Nothing to redo yet');
  const slot = current?.slot ?? parseInt(last.slice(S.box.length), 10);
  current = { id: last, box: S.box, slot, sides: {}, retake: true, captured_at: stamp() };
  flow.restart();
  toast(`Retaking ${last}: place its front`);
};
$('#btn-torch').onclick = async () => {
  const on = !$('#btn-torch').classList.contains('on');
  try { await track.applyConstraints({ advanced: [{ torch: on }] }); $('#btn-torch').classList.toggle('on', on); } catch { toast('Torch not available'); }
};

// settings sheet
const FIELDS = ['owner', 'repo', 'branch', 'token', 'box', 'nextSlot', 'boxSize', 'speed', 'rotate'];
$('#btn-settings').onclick = () => {
  for (const k of FIELDS) $(`#set-${k}`).value = S[k];
  $('#set-voice').checked = S.voice;
  $('#set-debug').checked = S.debug;
  $('#set-msg').textContent = '';
  $('#sheet').classList.add('open');
};
$('#set-close').onclick = async () => {
  for (const k of ['owner', 'repo', 'branch', 'token', 'speed']) S[k] = $(`#set-${k}`).value.trim();
  S.box = $('#set-box').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'A';
  S.nextSlot = Math.max(1, parseInt($('#set-nextSlot').value, 10) || 1);
  S.boxSize = Math.max(10, parseInt($('#set-boxSize').value, 10) || 100);
  S.rotate = $('#set-rotate').value;
  S.voice = $('#set-voice').checked;
  S.debug = $('#set-debug').checked;
  const cam = $('#set-camera').value;
  const camChanged = cam && cam !== S.camera; if (cam) S.camera = cam;
  save();
  flow.o.stillFrames = STILL[S.speed] || 5;
  $('#sheet').classList.remove('open');
  if (running) { if (camChanged) await startCamera(); mode = 'calibrate'; det = null; layoutPreview(); }
  render(); uploader.kick();
};
// Start numbering again at 001, only when nothing in this box is on GitHub or waiting on the phone.
$('#set-restart').onclick = async () => {
  const say_ = (t) => { $('#restart-msg').textContent = t; };
  const box = $('#set-box').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'A';
  say_('Checking…');
  try {
    const waiting = await queue.count();
    if (waiting) return say_(`${waiting} photo files are still waiting to upload. Let "To upload" reach 0 first.`);
    if (current) return say_('A card is half done. Shoot its back first.');
    if (gh().ok) {
      const t = await gh().test();
      if (!t.ok) return say_(`Couldn't check GitHub: ${t.msg}`);
      const r = await gh().req('GET', gh().url(`inbox/${box}`) + `?ref=${gh().branch}`);
      if (r.status !== 200 && r.status !== 404) return say_(`Couldn't check GitHub (${r.status}). Try again.`);
      const left = r.status === 200 && Array.isArray(r.json) ? r.json.length : 0;
      if (left) return say_(`Box ${box} still has ${left} card${left === 1 ? '' : 's'}. Delete them in the dashboard on your Mac, then tap this again.`);
    }
    S.box = box; S.nextSlot = 1; save();
    $('#set-nextSlot').value = 1; session = 0;
    $('#last-id').textContent = '—';
    for (const k of ['front', 'back']) $(`#last-${k}`).removeAttribute('src');
    render();
    say_(`Done. The next card is ${cardId(1)}.`);
  } catch (e) { say_('Couldn\'t check: ' + e.message); }
};
$('#set-test').onclick = async () => {
  const g = new GitHub({ owner: $('#set-owner').value.trim(), repo: $('#set-repo').value.trim(), branch: $('#set-branch').value.trim(), token: $('#set-token').value.trim() });
  $('#set-msg').textContent = 'Checking…';
  const r = await g.test();
  $('#set-msg').textContent = r.msg;
  if (r.ok) {
    // continue numbering after the highest card already uploaded in this box
    const box = ($('#set-box').value.trim() || 'A').toUpperCase();
    const ids = (await g.list(`inbox/${box}`)).map((n) => parseInt(n.slice(box.length), 10)).filter((x) => !isNaN(x));
    const max = ids.reduce((a, b) => Math.max(a, b), 0);
    if (max >= (parseInt($('#set-nextSlot').value, 10) || 1)) { $('#set-nextSlot').value = max + 1; }
    $('#set-msg').textContent += ` · box ${box}: ${ids.length} cards uploaded, next is ${box}${String(Math.max(max + 1, parseInt($('#set-nextSlot').value, 10))).padStart(3, '0')}`;
  }
};

if ('serviceWorker' in navigator && !DEMO && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
if (DEMO) { document.body.classList.add('demo'); $('#demo-note').hidden = false; }
if (!DEMO && navigator.mediaDevices?.enumerateDevices) listCameras().catch(() => {});
render();
