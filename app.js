'use strict';
/* PulseLab app.js — camera PPG (fingertip + torch).
   Comments simple English / Hinglish mein hain. Koi fake BPM nahi: sab kuch camera frames se aata hai. */

const CFG = { fs: 30, minBpm: 40, maxBpm: 180, winSec: 10, minQ: 0.55, key: 'pulselab.history.v1', max: 200 };
const $ = id => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
const median = a => { const s = [...a].sort((p, q) => p - q), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mmss = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/* ========== 1. Signal processing (pure functions) ========== */

// Uneven camera timestamps ko even 30 Hz samples mein badlo (linear interpolation)
function resample(t, v, t0, t1, fs) {
  const n = Math.max(0, Math.floor((t1 - t0) / 1000 * fs)), out = new Float32Array(n);
  if (t.length < 2) return out;
  let j = 0;
  for (let i = 0; i < n; i++) {
    const ts = t0 + i * 1000 / fs;
    while (j < t.length - 2 && t[j + 1] < ts) j++;
    const k = t[j + 1] > t[j] ? clamp((ts - t[j]) / (t[j + 1] - t[j]), 0, 1) : 0;
    out[i] = v[j] + (v[j + 1] - v[j]) * k;
  }
  return out;
}
// Centered moving average (prefix sums se fast)
function movAvg(x, w) {
  const n = x.length, p = new Float64Array(n + 1), o = new Float32Array(n), h = w >> 1;
  for (let i = 0; i < n; i++) p[i + 1] = p[i] + x[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - h), b = Math.min(n, i + h + 1); o[i] = (p[b] - p[a]) / (b - a); }
  return o;
}
// Detrend (slow drift hatao, ~1 s) + smoothing (noise hatao, ~0.13 s). Sign flip: khoon badhne par red light kam hoti hai.
function bandpass(x, fs) {
  const fast = movAvg(x, (Math.round(fs * 0.13) | 1)), slow = movAvg(x, Math.round(fs * 1.0) | 1);
  return fast.map((f, i) => slow[i] - f);
}
// BPM = autocorrelation + peak detection. Dono agree karein tabhi quality high.
function estimate(x, fs) {
  const n = x.length, lo = Math.floor(fs * 60 / CFG.maxBpm), hi = Math.ceil(fs * 60 / CFG.minBpm);
  let e0 = 0; for (const a of x) e0 += a * a;
  if (n < hi * 2 || e0 < 1e-6) return { bpm: null, q: 0 };
  const sd = Math.sqrt(e0 / n), r = new Float32Array(hi + 2);
  for (let L = lo - 1; L <= hi + 1; L++) { let s = 0; for (let i = 0; i + L < n; i++) s += x[i] * x[i + L]; r[L] = s / e0 * n / (n - L); }
  let bl = lo; for (let L = lo; L <= hi; L++) if (r[L] > r[bl]) bl = L;
  const a = r[bl - 1], b = r[bl], c = r[bl + 1], d = a - 2 * b + c;
  const bpmAc = 60 * fs / (bl + (d < 0 ? 0.5 * (a - c) / d : 0));
  const pk = [];
  for (let i = 1; i < n - 1; i++) {
    if (x[i] > x[i - 1] && x[i] >= x[i + 1] && x[i] > 0.3 * sd) {
      if (pk.length && i - pk[pk.length - 1] < lo) { if (x[i] > x[pk[pk.length - 1]]) pk[pk.length - 1] = i; } else pk.push(i);
    }
  }
  const iv = []; for (let i = 1; i < pk.length; i++) iv.push(pk[i] - pk[i - 1]);
  if (iv.length < 5) return { bpm: null, q: 0 };       // kam se kam 6 peaks chahiye
  const bpmPk = 60 * fs / median(iv), m = avg(iv), cv = Math.sqrt(avg(iv.map(v => (v - m) ** 2))) / m;
  let q = clamp(b, 0, 1);
  if (Math.abs(bpmAc - bpmPk) / bpmAc > 0.1) q *= 0.4;  // methods disagree
  if (cv > 0.25) q *= 0.6;                              // rhythm unstable
  return { bpm: (bpmAc + bpmPk) / 2, q };
}

/* ========== 2. State + camera ========== */
const S = { run: false, stream: null, track: null, t: [], v: [], finger: false, fingerSince: 0, sat: false, dark: false,
  est: [], start: 0, dur: 30, bpm: null, q: 0, amp: 1, fpsOK: true, timers: [], raf: 0, lastBeat: 0 };
const probe = document.createElement('canvas'); probe.width = probe.height = 24;
const pctx = probe.getContext('2d', { willReadFrequently: true });
const video = $('video');

function setStatus(msg, cls = '') { const s = $('status'); s.textContent = msg; s.className = 'status ' + cls; }
function setQ(q) { $('qbar').style.width = Math.round(q * 100) + '%'; $('qtxt').textContent = S.run ? (q >= CFG.minQ ? 'Good ' : q > 0.25 ? 'Weak ' : 'Poor ') + Math.round(q * 100) + '%' : '–'; }
function setBpm(b) {
  $('bpm').textContent = b ? Math.round(b) : '--';
  const h = $('heart'); h.classList.toggle('live', !!b);
  if (b) h.style.setProperty('--beat', (60 / b).toFixed(2) + 's');
}
function camError(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Camera permission denied. Allow camera access in browser settings, then press Start again.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No suitable camera found on this device.';
  if (n === 'NotReadableError') return 'Camera is busy. Close other apps using the camera and retry.';
  return 'Could not open the camera: ' + (e && e.message || n);
}

// Har video frame se average R,G,B nikalo (center crop, 24x24 mein shrink)
function sample() {
  if (!S.run || !video.videoWidth) return;
  const now = performance.now(), W = video.videoWidth, H = video.videoHeight, s = Math.min(W, H) * 0.5;
  pctx.drawImage(video, (W - s) / 2, (H - s) / 2, s, s, 0, 0, 24, 24);
  const d = pctx.getImageData(0, 0, 24, 24).data; let r = 0, g = 0, b = 0;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  const n = d.length / 4; r /= n; g /= n; b /= n;
  const fing = r > 80 && r > 1.5 * g && r > 1.5 * b;     // finger = red dominant + bright
  S.sat = r >= 252; S.dark = r < 60;
  if (!fing) { S.finger = false; S.t.length = 0; S.v.length = 0; return; }
  if (!S.finger) { S.finger = true; S.fingerSince = now; }
  if (now - S.fingerSince < 1500) return;                // pehle 1.5 s settle hone do
  S.t.push(now); S.v.push(r);
  while (S.t.length && S.t[0] < now - 15000) { S.t.shift(); S.v.shift(); }
}
function sampleLoop() {
  if (!S.run) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => { sample(); sampleLoop(); });
  else S.timers.push(setTimeout(() => { sample(); sampleLoop(); }, 33));
}

/* ========== 3. Analysis (har 1 second) ========== */
function analyze() {
  if (!S.run) return;
  const el = (performance.now() - S.start) / 1000;
  if (!S.finger) { S.bpm = null; S.q = 0; setBpm(null); setQ(0);
    setStatus(S.dark ? 'Too dark. Cover the camera AND the flashlight with your fingertip.' : 'No finger detected. Cover the camera and flashlight fully.', 'warn'); return; }
  const n = S.t.length, t1 = S.t[n - 1], t0 = t1 - CFG.winSec * 1000;
  if (n < 30 || S.t[0] > t0 + 600) { setBpm(null); setQ(0); setStatus('Finger detected. Hold still, collecting signal…'); return; }
  const span = (t1 - S.t[0]) / 1000;
  S.fpsOK = n / span >= 12;
  const x = bandpass(resample(S.t, S.v, t0, t1, CFG.fs), CFG.fs).slice(15, -15);
  const e = estimate(x, CFG.fs), ok = e.bpm && e.q >= CFG.minQ && S.fpsOK;
  S.est.push({ t: el, bpm: e.bpm, q: S.fpsOK ? e.q : 0 }); S.q = S.fpsOK ? e.q : 0; setQ(S.q);
  if (ok) {
    const rec = S.est.filter(z => z.bpm && z.q >= CFG.minQ).slice(-3).map(z => z.bpm);
    S.bpm = median(rec); setBpm(S.bpm); setStatus('Good signal. Keep still.', 'ok');
  } else {
    S.bpm = null; setBpm(null);
    setStatus(!S.fpsOK ? 'Camera frame rate is too low on this device.' : S.sat ? 'Image too bright. Press a little more lightly.' : 'Signal weak. Stay still, press gently, cover flashlight fully.', 'warn');
  }
}

/* ========== 4. Waveform canvas ========== */
const wave = $('wave'), wctx = wave.getContext('2d');
function fitCanvas(c) { const d = devicePixelRatio || 1, w = c.clientWidth, h = +c.getAttribute('height'); c.width = w * d; c.height = h * d; c.getContext('2d').setTransform(d, 0, 0, d, 0, 0); return [w, h]; }
function drawWave() {
  const [W, H] = fitCanvas(wave); wctx.clearRect(0, 0, W, H);
  wctx.strokeStyle = '#12304d'; wctx.lineWidth = 1; wctx.beginPath();
  for (let i = 0; i <= 6; i++) { const x = i * W / 6; wctx.moveTo(x, 0); wctx.lineTo(x, H); }   // 1 s grid
  for (let i = 0; i <= 4; i++) { const y = i * H / 4; wctx.moveTo(0, y); wctx.lineTo(W, y); }
  wctx.stroke();
  wctx.fillStyle = '#8aa4c2'; wctx.font = '12px system-ui'; wctx.fillText('6 s window', 8, H - 8);
  const n = S.t.length;
  if (!S.run || !S.finger || n < 45) { wctx.fillText(S.run ? 'Waiting for signal…' : 'Press Start to see the live waveform', 8, 18); return; }
  const t1 = S.t[n - 1], y = bandpass(resample(S.t, S.v, t1 - 8000, t1, CFG.fs), CFG.fs).slice(60, -4);
  if (y.length < 10) return;
  let mx = 1e-6; for (const a of y) mx = Math.max(mx, Math.abs(a));
  S.amp = S.amp * 0.9 + mx * 0.1;
  const g = wctx.createLinearGradient(0, 0, W, 0); g.addColorStop(0, '#14b8a6'); g.addColorStop(1, '#22d3ee');
  wctx.strokeStyle = g; wctx.lineWidth = 2.5; wctx.shadowColor = '#22d3ee'; wctx.shadowBlur = 8; wctx.beginPath();
  y.forEach((a, i) => { const px = i / (y.length - 1) * W, py = H / 2 - clamp(a / S.amp, -1, 1) * H * 0.42; i ? wctx.lineTo(px, py) : wctx.moveTo(px, py); });
  wctx.stroke(); wctx.shadowBlur = 0;
}
function tick() {
  if (!S.run) return;
  const el = (performance.now() - S.start) / 1000;
  $('elapsed').textContent = mmss(Math.min(el, S.dur)); $('prog').value = Math.min(100, el / S.dur * 100);
  drawWave();
  if (el >= S.dur) { finish(true); return; }
  S.raf = requestAnimationFrame(tick);
}

/* ========== 5. Start / Stop / Result ========== */
async function start() {
  if (S.run) return;
  $('summary').hidden = true; setBpm(null); setQ(0); $('prog').value = 0; $('elapsed').textContent = '00:00';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Camera needs HTTPS (or localhost) and a modern browser.', 'bad'); $('camStatus').textContent = 'Unavailable'; return; }
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 } } });
  } catch (e) { setStatus(camError(e), 'bad'); $('camStatus').textContent = 'Error'; return; }
  S.track = S.stream.getVideoTracks()[0]; video.srcObject = S.stream;
  try { await video.play(); } catch (e) { /* autoplay issue — ignore */ }
  let torch = false;
  try { const caps = S.track.getCapabilities ? S.track.getCapabilities() : {}; if (caps.torch) { await S.track.applyConstraints({ advanced: [{ torch: true }] }); torch = true; } } catch (e) { torch = false; }
  $('camStatus').textContent = 'On'; $('torchStatus').textContent = torch ? 'On' : 'Not supported';
  $('camHint').textContent = torch ? 'Cover camera and flashlight with your fingertip' : 'Torch unavailable: use a bright light behind your finger';
  Object.assign(S, { run: true, t: [], v: [], est: [], finger: false, bpm: null, q: 0, amp: 1, start: performance.now(), dur: +$('dur').value });
  $('total').textContent = mmss(S.dur); $('btnStart').disabled = true; $('btnStop').disabled = false; $('dur').disabled = true;
  setStatus('Cover the camera and flashlight with your fingertip.');
  sampleLoop(); S.timers.push(setInterval(analyze, 1000)); S.raf = requestAnimationFrame(tick);
}
function cleanup() {
  S.run = false; S.timers.forEach(id => { clearInterval(id); clearTimeout(id); }); S.timers = []; cancelAnimationFrame(S.raf);
  if (S.stream) S.stream.getTracks().forEach(t => t.stop());          // torch bhi band ho jaata hai
  S.stream = S.track = null; video.srcObject = null;
  $('camStatus').textContent = 'Off'; $('torchStatus').textContent = '–'; $('camHint').textContent = 'Camera is off';
  $('btnStart').disabled = false; $('btnStop').disabled = true; $('dur').disabled = false; setBpm(null); drawWave();
}
function finish(done) {
  const dur = S.dur, est = S.est; cleanup(); setQ(0);
  if (!done) { setStatus('Stopped. Nothing was saved.'); return; }
  const rel = est.filter(z => z.bpm && z.q >= CFG.minQ);
  const need = Math.max(5, Math.round(0.4 * (dur - CFG.winSec)));
  if (rel.length < need) { setStatus('Measurement rejected: signal quality was too low for a reliable result. Press Retry and keep your finger still.', 'bad'); return; }
  const med = median(rel.map(z => z.bpm)), kept = rel.filter(z => Math.abs(z.bpm - med) <= 0.15 * med);
  const bpms = kept.map(z => z.bpm);
  if (kept.length < need || Math.max(...bpms) - Math.min(...bpms) > 25) { setStatus('Measurement rejected: readings were unstable. Press Retry.', 'bad'); return; }
  const rec = { time: new Date().toISOString(), avg: Math.round(avg(bpms)), last: Math.round(kept[kept.length - 1].bpm), dur, q: Math.round(avg(kept.map(z => z.q)) * 100) };
  saveHistory(rec); setBpm(rec.avg); $('heart').classList.remove('live');
  setStatus('Measurement complete.', 'ok');
  const sm = $('summary'); sm.hidden = false; sm.innerHTML = '';
  const h = document.createElement('h2'); h.textContent = 'Summary'; sm.appendChild(h);
  const dl = document.createElement('dl');
  [['Average BPM', rec.avg], ['Latest BPM', rec.last], ['Duration', rec.dur + ' s'], ['Signal quality', rec.q + '%']].forEach(([k, v]) => { const a = document.createElement('dt'), b = document.createElement('dd'); a.textContent = k; b.textContent = v; dl.append(a, b); });
  const p = document.createElement('p'); p.className = 'mute'; p.textContent = 'Experimental wellness estimate. Not a medical measurement.';
  sm.append(dl, p);
}

/* ========== 6. History (localStorage only) ========== */
function loadHistory() { try { const a = JSON.parse(localStorage.getItem(CFG.key)); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function saveHistory(rec) { try { const a = loadHistory(); a.unshift(rec); localStorage.setItem(CFG.key, JSON.stringify(a.slice(0, CFG.max))); } catch (e) { /* storage full/blocked */ } renderHistory(); }
function renderHistory() {
  const a = loadHistory(), body = $('hbody'); body.innerHTML = '';
  $('hempty').hidden = a.length > 0;
  a.slice(0, 50).forEach(r => { const tr = document.createElement('tr');
    [new Date(r.time).toLocaleString(), r.avg, r.last, r.dur + ' s', r.q + '%'].forEach(v => { const td = document.createElement('td'); td.textContent = v; tr.appendChild(td); }); body.appendChild(tr); });
  const hs = $('hsum'); hs.innerHTML = '';
  if (a.length) [['Measurements', a.length], ['Mean of averages', Math.round(avg(a.map(r => r.avg)))], ['Lowest', Math.min(...a.map(r => r.avg))], ['Highest', Math.max(...a.map(r => r.avg))]]
    .forEach(([k, v]) => { const d = document.createElement('div'), b = document.createElement('b'), s = document.createElement('span'); b.textContent = v; s.textContent = k; d.append(b, s); hs.appendChild(d); });
  drawTrend(a);
}
function drawTrend(a) {
  const c = $('trend'), [W, H] = fitCanvas(c), x = c.getContext('2d'), pts = a.slice(0, 20).reverse().map(r => r.avg);
  x.clearRect(0, 0, W, H); x.fillStyle = '#8aa4c2'; x.font = '12px system-ui';
  if (pts.length < 2) { x.fillText('Trend appears after 2 measurements', 8, 20); return; }
  const lo = Math.min(...pts) - 5, hi = Math.max(...pts) + 5; x.strokeStyle = '#22d3ee'; x.lineWidth = 2; x.beginPath();
  pts.forEach((v, i) => { const px = 12 + i / (pts.length - 1) * (W - 24), py = H - 12 - (v - lo) / (hi - lo) * (H - 24); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.stroke();
  x.fillText(Math.round(hi) + ' BPM', 8, 14); x.fillText(Math.round(lo) + ' BPM', 8, H - 2);
}
function exportCsv() {
  const a = loadHistory(); if (!a.length) return;
  const rows = [['date_time_iso', 'average_bpm', 'latest_bpm', 'duration_s', 'signal_quality_pct'], ...a.map(r => [r.time, r.avg, r.last, r.dur, r.q])];
  const url = URL.createObjectURL(new Blob([rows.map(r => r.join(',')).join('\n')], { type: 'text/csv' }));
  const l = document.createElement('a'); l.href = url; l.download = 'pulselab-history.csv'; l.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ========== 7. Navigation + init ========== */
function route() {
  const id = ['measure', 'history', 'privacy', 'about'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'measure';
  if (id !== 'measure' && S.run) finish(false);
  document.querySelectorAll('[data-view]').forEach(s => s.hidden = s.id !== id);
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.hash === '#' + id));
  if (id === 'history') renderHistory(); else if (id === 'measure') drawWave();
}
$('btnStart').onclick = start;
$('btnStop').onclick = () => S.run && finish(false);
$('btnRetry').onclick = () => { if (S.run) cleanup(); $('summary').hidden = true; setStatus('Ready. Press Start.'); setBpm(null); setQ(0); $('prog').value = 0; $('elapsed').textContent = '00:00'; start(); };
$('dur').onchange = () => { $('total').textContent = mmss(+$('dur').value); };
$('btnCsv').onclick = exportCsv;
$('btnClear').onclick = () => { if (confirm('Delete all saved measurements from this device?')) { localStorage.removeItem(CFG.key); renderHistory(); } };
document.addEventListener('visibilitychange', () => { if (document.hidden && S.run) { finish(false); setStatus('Stopped because the page was hidden. Nothing was saved.', 'warn'); } });
addEventListener('hashchange', route); addEventListener('resize', () => { if (!S.run) { drawWave(); if (!$('history').hidden) renderHistory(); } });
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => {});
route();
