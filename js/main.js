import { CardDetector, CaptureFlow } from './detector.js';
import { queue, GitHub, Uploader } from './store.js';

const APP = 'capture-2.0';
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

// Show the live preview turned the same way as the photos.
function layoutPreview() {
  const box = $('.viewer'), rot = rotation();
  const W = box.clientWidth, H = box.clientHeight;
  if (rot % 180) { video.style.width = H + 'px'; video.style.height = W + 'px'; }
  else { video.style.width = W + 'px'; video.style.height = H + 'px'; }
  video.style.left = '50%'; video.style.top = '50%';
  video.style.transform = `translate(-50%,-50%) rotate(${rot}deg)`;
}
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
  for (let i = 0; i < 3; i++) {
    const [w, h] = drawRotated(fctx, full, fullLong);
    const k = w / small.width;
    const sh = blob ? sharpness(fctx, blob.cx * k, blob.cy * k, Math.min(500, blob.S * k * 0.6)) : sharpness(fctx, w / 2, h / 2, 500);
    if (!best || sh > best.sh) best = { sh, bmp: await createImageBitmap(full), k, w, h };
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
    const sc = Math.min(1, OUT_MAX / Math.max(best.w, best.h));
    out.width = Math.round(best.w * sc); out.height = Math.round(best.h * sc);
    o.drawImage(bmp, 0, 0, out.width, out.height);
  }
  const jpg = await new Promise((r) => out.toBlob(r, 'image/jpeg', JPEG_Q));
  return { jpg, w: out.width, h: out.height, sharp: Math.round(best.sh), thumb: out.toDataURL('image/jpeg', 0.6), cropped: !!blob };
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
    $(`#last-${side}`).src = shot.thumb;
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
  if (!busy && video.readyState >= 2) {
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
      moving = !r.present && r.coverage > 0.25 ? moving + 1 : 0;
      drawOverlay(r, ev);
      const back = flow.state === 'back';
      const nextId = current?.retake && !current.sides.front ? current.id : cardId(S.nextSlot > S.boxSize ? 1 : S.nextSlot);
      if (!S.auto && ev.type !== 'paused') {
        setStatus('manual', back ? 'Back side' : 'Front side', `Tap the picture to shoot ${back ? current?.id + ' back' : nextId}`);
      } else if (moving > 12) setStatus('unsure', 'Phone is moving', 'Put it on the stand, or switch to Manual');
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

// Manual shutter: tap the picture. Crops to the card if one is found, else keeps the whole frame.
async function manualShoot() {
  if (!running || busy || mode !== 'run') return;
  const side = flow.state;
  const r = lastR?.present ? lastR : { blob: null, sig: null };
  await onShoot(side, r);
}

const ov = $('#overlay'), octx = ov.getContext('2d');
const mc = document.createElement('canvas'), mctx = mc.getContext('2d');
function drawOverlay(r, ev) {
  const vw = ov.clientWidth, vh = ov.clientHeight;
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
$('#btn-auto').onclick = () => { S.auto = !S.auto; save(); render(); toast(S.auto ? 'Auto: shoots when the card is still' : 'Manual: tap the picture to shoot'); };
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
