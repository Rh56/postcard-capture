import { CardDetector, CaptureFlow } from './detector.js';
import { queue, GitHub, Uploader } from './store.js';

const APP = 'capture-1.0';
const $ = (s) => document.querySelector(s);
const AW = 120;                     // analysis width (px)
const OUT_MAX = 2000;               // long side of saved photos
const DEMO = new URLSearchParams(location.search).has('demo');

// ------------------------------------------------------------ settings
const DEF = { owner: '', repo: 'postcard-inbox', branch: 'main', token: '', box: 'A', nextSlot: 1, camera: '', rotate: 0, speed: 'normal', voice: true, single: false };
const S = Object.assign({}, DEF, JSON.parse(localStorage.getItem('pc.settings') || '{}'));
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
async function startCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (DEMO) {
    const { demoStream } = await import('./demo.js');
    stream = demoStream();
  } else {
    const base = { width: { ideal: 4032 }, height: { ideal: 3024 }, aspectRatio: { ideal: 4 / 3 } };
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: S.camera ? { ...base, deviceId: { exact: S.camera } } : { ...base, facingMode: { ideal: 'environment' } } });
    const id = await listCameras();
    if (id && !S.camera && stream.getVideoTracks()[0].getSettings().deviceId !== id) { S.camera = id; save(); return startCamera(); }
  }
  track = stream.getVideoTracks()[0];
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

// Draw the video rotated by S.rotate into a canvas of width w.
function drawRotated(ctx, canvas, w) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const rot = ((S.rotate % 360) + 360) % 360;
  const sw = rot % 180 ? vh : vw, sh = rot % 180 ? vw : vh;
  const h = Math.round(w * sh / sw);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.save();
  ctx.translate(w / 2, h / 2); ctx.rotate(rot * Math.PI / 180);
  const k = w / sw;
  ctx.drawImage(video, -vw * k / 2, -vh * k / 2, vw * k, vh * k);
  ctx.restore();
  return [w, h];
}
function grabGray() {
  const [w, h] = drawRotated(sctx, small, AW);
  const d = sctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  return { g, w, h };
}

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
async function shoot(blob) {
  const fullW = S.rotate % 180 ? video.videoHeight : video.videoWidth;
  let best = null;
  for (let i = 0; i < 3; i++) {
    const [w] = drawRotated(fctx, full, fullW);
    const k = w / AW;
    const sh = sharpness(fctx, blob.cx * k, blob.cy * k, Math.min(400, blob.S * k * 0.6));
    if (!best || sh > best.sh) best = { sh, bmp: await createImageBitmap(full), k };
    await new Promise((r) => setTimeout(r, 70));
  }
  const { bmp, k } = best;
  let a = blob.angle; while (a > Math.PI / 4) a -= Math.PI / 2; while (a <= -Math.PI / 4) a += Math.PI / 2;
  const longHoriz = Math.abs(Math.cos(blob.angle)) >= Math.abs(Math.sin(blob.angle));
  const pad = 1.05;   // keep a sliver of background so buyers can see the corners
  const ow = (longHoriz ? blob.L : blob.S) * k * pad, oh = (longHoriz ? blob.S : blob.L) * k * pad;
  const sc = Math.min(1, OUT_MAX / Math.max(ow, oh));
  const out = document.createElement('canvas');
  out.width = Math.round(ow * sc); out.height = Math.round(oh * sc);
  const o = out.getContext('2d');
  o.imageSmoothingQuality = 'high';
  o.translate(out.width / 2, out.height / 2); o.rotate(-a); o.scale(sc, sc);
  o.drawImage(bmp, -blob.cx * k, -blob.cy * k);
  const jpg = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.9));
  return { jpg, w: out.width, h: out.height, sharp: Math.round(best.sh), thumb: out.toDataURL('image/jpeg', 0.6) };
}

// ------------------------------------------------------------ capture state
let det = null;
const flow = new CaptureFlow({ stillFrames: STILL[S.speed] || 5, singleSided: S.single });
let running = false, busy = false, current = null, session = 0, mode = 'calibrate';
const cardId = (slot) => `${S.box}${String(slot).padStart(3, '0')}`;
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

async function onShoot(side, r) {
  busy = true;
  const flash = $('#flash'); flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
  beep([1400], 0.05);
  try {
    const shot = await shoot(r.blob);
    if (side === 'front' && !(current?.retake && !current.sides.front)) {
      const slot = S.nextSlot;
      current = { id: cardId(slot), box: S.box, slot, sides: {}, captured_at: stamp() };
      S.nextSlot++; save();
    }
    current.sides[side] = { w: shot.w, h: shot.h, sharpness: shot.sharp };
    const base = `inbox/${current.box}/${current.id}`;
    await queue.add({ key: `${current.id}/${side}`, path: `${base}/${side}.jpg`, blob: shot.jpg, overwrite: !!current.retake });
    $(`#last-${side}`).src = shot.thumb;
    $('#last-id').textContent = current.id;
    flow.shot(side, r.sig);
    if (side === 'back' || S.single) {
      const meta = { id: current.id, box: current.box, slot: current.slot, captured_at: current.captured_at, sides: current.sides, single_sided: !current.sides.back, app: APP };
      await queue.add({ key: `${current.id}/card`, path: `${base}/card.json`, text: JSON.stringify(meta, null, 2), overwrite: true });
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
const hint = (reason) => ({ edge: 'Hand in view', shape: 'Hand in view', aspect: 'Is that a card?', huge: 'Too much changed. Tap Recalibrate if the light moved' }[reason] || '');

function loop() {
  if (!running) return;
  if (!busy && video.readyState >= 2) {
    const { g, w, h } = grabGray();
    if (!det || det.w !== w || det.h !== h) { det = new CardDetector(w, h); mode = 'calibrate'; }
    if (mode === 'calibrate') {
      setStatus('calibrate', 'Clear the bed', 'Learning the empty background');
      if (det.learnBackground(g)) { mode = 'run'; beep([520, 780], 0.07); }
    } else {
      const r = det.analyze(g);
      drawOverlay(r);
      const ev = flow.step(r);
      const back = flow.state === 'back';
      const nextId = current?.retake && !current.sides.front ? current.id : cardId(S.nextSlot);
      if (ev.type === 'shoot') { (window.pcLog ||= []).push({ t: +(performance.now() / 1000).toFixed(2), side: ev.side, motion: +r.motion.toFixed(2), local: +(r.localMotion ?? -1).toFixed(2), aspect: +r.blob.aspect.toFixed(2), fit: +r.blob.rectFit.toFixed(2), dist: +ev.dist?.toFixed?.(2) }); onShoot(ev.side, r); }
      else if (ev.type === 'paused') setStatus('paused', 'Paused', 'Tap Resume');
      else if (ev.type === 'settling') setStatus('settling', 'Hold still');
      else if (ev.type === 'need-flip') setStatus('flip', 'Flip it', `${current?.id || ''} front saved`);
      else if (ev.type === 'need-next') setStatus('next', 'Next card', `${$('#last-id').textContent} saved`);
      else if (ev.type === 'waiting') setStatus('ready', back ? 'Back side' : 'Place a card', back ? current?.id : `${nextId} is next`);
      else setStatus('unsure:' + ev.reason, back ? 'Back side' : 'Place a card', hint(ev.reason));
    }
  }
  setTimeout(loop, 80);
}

const ov = $('#overlay'), octx = ov.getContext('2d');
function drawOverlay(r) {
  const vw = ov.clientWidth, vh = ov.clientHeight;
  if (ov.width !== vw || ov.height !== vh) { ov.width = vw; ov.height = vh; }
  octx.clearRect(0, 0, vw, vh);
  const b = r.blob; if (!b || !det) return;
  const k = vw / det.w;
  octx.save();
  octx.translate(b.cx * k, b.cy * k); octx.rotate(b.angle);
  octx.strokeStyle = r.present ? '#3ddc84' : 'rgba(255,255,255,.45)'; octx.lineWidth = 3;
  octx.strokeRect(-b.L * k / 2, -b.S * k / 2, b.L * k, b.S * k);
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
}
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3500); }

async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && running) keepAwake(); });

$('#btn-start').onclick = async () => {
  beep([440], 0.01);   // unlocks audio on iOS
  if (S.voice && 'speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  try {
    await startCamera();
    document.body.classList.add('running');
    running = true; mode = 'calibrate'; det = null; keepAwake(); loop();
  } catch (e) { toast('Camera error: ' + e.message); }
};
$('#btn-pause').onclick = () => { flow.paused = !flow.paused; render(); };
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
const FIELDS = ['owner', 'repo', 'branch', 'token', 'box', 'nextSlot', 'speed', 'rotate'];
$('#btn-settings').onclick = () => {
  for (const k of FIELDS) $(`#set-${k}`).value = S[k];
  $('#set-voice').checked = S.voice;
  $('#set-msg').textContent = '';
  $('#sheet').classList.add('open');
};
$('#set-close').onclick = async () => {
  for (const k of ['owner', 'repo', 'branch', 'token', 'speed']) S[k] = $(`#set-${k}`).value.trim();
  S.box = $('#set-box').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'A';
  S.nextSlot = Math.max(1, parseInt($('#set-nextSlot').value, 10) || 1);
  S.rotate = parseInt($('#set-rotate').value, 10) || 0;
  S.voice = $('#set-voice').checked;
  const cam = $('#set-camera').value;
  const camChanged = cam && cam !== S.camera; if (cam) S.camera = cam;
  save();
  flow.o.stillFrames = STILL[S.speed] || 5;
  $('#sheet').classList.remove('open');
  if (running) { if (camChanged) await startCamera(); mode = 'calibrate'; det = null; }
  render(); uploader.kick();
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
