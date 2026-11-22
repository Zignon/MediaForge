'use strict';
const $ = (id) => document.getElementById(id);
const state = { settings: {}, jobs: new Map(), hardware: null, containers: {}, running: false, cpuCount: 4 };

const ENCODER_ORDER = {
  h264: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'],
  hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'],
  av1: ['av1_nvenc', 'av1_qsv', 'av1_amf', 'libsvtav1', 'libaom-av1'],
  vp9: ['vp9_qsv', 'libvpx-vp9'],
  mpeg2: ['mpeg2_qsv', 'mpeg2video'],
};
const PRESETS = {
  mp4_h264: { container: 'mp4', videoCodec: 'h264', encoder: 'auto', qualityMode: 'quality', quality: 22, resolution: 'source', audioCodec: 'aac', audioBitrate: 192, speed: 'balanced' },
  mp4_hevc: { container: 'mp4', videoCodec: 'hevc', encoder: 'auto', qualityMode: 'quality', quality: 24, resolution: 'source', audioCodec: 'aac', audioBitrate: 160, speed: 'balanced' },
  mkv_hevc: { container: 'mkv', videoCodec: 'hevc', encoder: 'auto', qualityMode: 'quality', quality: 20, resolution: 'source', audioCodec: 'copy', subtitles: 'keep', speed: 'quality' },
  mkv_av1: { container: 'mkv', videoCodec: 'av1', encoder: 'auto', qualityMode: 'quality', quality: 26, resolution: 'source', audioCodec: 'opus', audioBitrate: 128, speed: 'balanced' },
  webm_vp9: { container: 'webm', videoCodec: 'vp9', encoder: 'auto', qualityMode: 'quality', quality: 28, resolution: 'source', audioCodec: 'opus', audioBitrate: 128, speed: 'balanced' },
  mp4_1080: { container: 'mp4', videoCodec: 'h264', encoder: 'auto', qualityMode: 'quality', quality: 22, resolution: '1080', audioCodec: 'aac', audioBitrate: 192, speed: 'balanced' },
  remux: { container: 'mkv', videoCodec: 'copy', audioCodec: 'copy', subtitles: 'keep' },
};

// ---------- helpers ----------
const fmtBytes = (n) => { if (!n) return '—'; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; };
const fmtTime = (s) => { if (s == null || !isFinite(s)) return '—'; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- settings UI ----------
const FIELDS = ['container', 'videoCodec', 'encoder', 'hwDecode', 'quality', 'bitrateKbps', 'resolution', 'fps', 'audioCodec', 'audioBitrate', 'subtitles', 'stripMetadata', 'suffix', 'concurrency', 'openFolderWhenDone'];

function applySettingsToUI() {
  const s = state.settings;
  for (const f of FIELDS) {
    const el = $(f); if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[f]; else el.value = s[f] ?? '';
  }
  $('qualityVal').textContent = s.quality;
  renderDestination();
  for (const b of $('speedSeg').children) b.classList.toggle('on', b.dataset.v === s.speed);
  for (const b of $('qmodeSeg').children) b.classList.toggle('on', b.dataset.v === s.qualityMode);
  $('qualityRow').classList.toggle('hidden', s.qualityMode === 'bitrate');
  $('bitrateRow').classList.toggle('hidden', s.qualityMode !== 'bitrate');
  $('audioBitrateRow').classList.toggle('hidden', ['copy', 'none', 'flac'].includes(s.audioCodec));
  constrainOptions();
  rebuildEncoderList();
  renderConcurrency();
}

function renderDestination() {
  const s = state.settings;
  const custom = s.outputMode !== 'source';
  $('outputModeCustom').checked = custom;
  $('outputModeSource').checked = !custom;
  $('outputDir').textContent = s.outputDir || '';
  $('outputDir').title = s.outputDir || '';
  $('destBox').classList.toggle('off', !custom);
  $('btnOutputDir').disabled = !custom;
  $('btnOpenOutputDir').disabled = !custom;
}

// Grey out codecs/audio the chosen container cannot hold, and nudge the selection if needed.
function constrainOptions() {
  const s = state.settings;
  const c = state.containers[s.container]; if (!c) return;
  let changed = false;
  for (const o of $('videoCodec').options) o.disabled = !c.video.includes(o.value);
  if (!c.video.includes(s.videoCodec)) { s.videoCodec = c.video[0]; $('videoCodec').value = s.videoCodec; changed = true; }
  for (const o of $('audioCodec').options) o.disabled = !c.audio.includes(o.value);
  if (!c.audio.includes(s.audioCodec)) { s.audioCodec = c.audio[0]; $('audioCodec').value = s.audioCodec; changed = true; }
  if (changed) window.forge.updateSettings({ videoCodec: s.videoCodec, audioCodec: s.audioCodec });
  const encodeDisabled = s.videoCodec === 'copy';
  for (const id of ['encoder', 'hwDecode', 'quality', 'bitrateKbps', 'resolution', 'fps']) $(id).disabled = encodeDisabled;
  for (const seg of ['speedSeg', 'qmodeSeg']) for (const b of $(seg).children) b.disabled = encodeDisabled;
}

function rebuildEncoderList() {
  const s = state.settings; const sel = $('encoder'); const hw = state.hardware;
  const keep = s.encoder;
  sel.innerHTML = '<option value="auto">Auto (best available)</option>';
  const list = ENCODER_ORDER[s.videoCodec] || [];
  let bestLabel = '';
  for (const id of list) {
    const e = hw && hw.encoders[id];
    const o = document.createElement('option'); o.value = id;
    const avail = !hw ? true : !!(e && e.available);
    o.textContent = (e ? e.label : id) + (hw ? (avail ? '' : '  (unavailable)') : '');
    o.disabled = !avail; sel.appendChild(o);
    if (!bestLabel && avail && e) bestLabel = e.label;
  }
  sel.value = [...sel.options].some((o) => o.value === keep && !o.disabled) ? keep : 'auto';
  if (sel.value !== keep) { s.encoder = sel.value; window.forge.updateSettings({ encoder: sel.value }); }
  const note = $('encoderNote');
  if (s.videoCodec === 'copy') { note.textContent = 'Video stream is copied bit-for-bit; only the container changes.'; note.className = 'encoder-note'; return; }
  if (!hw) { note.textContent = 'Scanning hardware…'; note.className = 'encoder-note'; return; }
  const chosen = sel.value === 'auto' ? hw.best[s.videoCodec] : sel.value;
  const e = chosen && hw.encoders[chosen];
  if (!e) { note.textContent = 'No working encoder for this codec on this machine.'; note.className = 'encoder-note'; }
  else if (e.vendor === 'CPU') { note.textContent = `Using ${e.label} on all ${hw.cpu.cores} CPU threads. No GPU encoder for ${s.videoCodec.toUpperCase()} was found.`; note.className = 'encoder-note'; }
  else { note.textContent = `GPU encoding on ${e.label} — fast and leaves the CPU free.`; note.className = 'encoder-note hw'; }
}

function renderConcurrency() {
  const sel = $('concurrency'); const s = state.settings; const hw = state.hardware;
  const max = Math.max(1, Math.min(8, Math.ceil(state.cpuCount / 2)));
  sel.innerHTML = '';
  for (let i = 1; i <= max; i++) { const o = document.createElement('option'); o.value = i; o.textContent = i === 1 ? '1 (one file at a time)' : `${i} files at once`; sel.appendChild(o); }
  sel.value = Math.min(max, s.concurrency || 1);
  const enc = hw && s.videoCodec !== 'copy' ? hw.encoders[s.encoder === 'auto' ? hw.best[s.videoCodec] : s.encoder] : null;
  $('concurrencyHint').textContent = enc && enc.vendor !== 'CPU'
    ? 'GPU encoders already saturate the hardware; 1–2 parallel jobs is usually fastest.'
    : `Software encoders use every core (${state.cpuCount} threads). More parallel jobs mainly helps with many small files.`;
}

function bindSettings() {
  for (const f of FIELDS) {
    const el = $(f); if (!el) continue;
    el.addEventListener(el.type === 'range' ? 'input' : 'change', async () => {
      const v = el.type === 'checkbox' ? el.checked : el.type === 'number' || el.type === 'range' || f === 'concurrency' || f === 'audioBitrate' ? Number(el.value) : el.value;
      state.settings[f] = v;
      if (f === 'quality') $('qualityVal').textContent = v;
      await window.forge.updateSettings({ [f]: v });
      if (['container', 'videoCodec', 'encoder', 'audioCodec'].includes(f)) applySettingsToUI();
      renderPreviewInfo();
    });
  }
  const seg = (id, key) => { for (const b of $(id).children) b.addEventListener('click', async () => { state.settings[key] = b.dataset.v; await window.forge.updateSettings({ [key]: b.dataset.v }); applySettingsToUI(); }); };
  seg('speedSeg', 'speed'); seg('qmodeSeg', 'qualityMode');
  for (const id of ['resolution', 'fps']) $(id).addEventListener('change', renderPreviewInfo);
  $('btnOutputDir').addEventListener('click', async () => { const d = await window.forge.chooseOutputDir(); if (d) { state.settings.outputDir = d; renderDestination(); } });
  $('btnOpenOutputDir').addEventListener('click', () => window.forge.openPath(state.settings.outputDir));
  for (const id of ['outputModeCustom', 'outputModeSource']) {
    $(id).addEventListener('change', async (e) => { if (!e.target.checked) return; state.settings.outputMode = e.target.value; await window.forge.updateSettings({ outputMode: e.target.value }); renderDestination(); });
  }
  $('presetSelect').addEventListener('change', async (e) => {
    const p = PRESETS[e.target.value]; e.target.value = ''; if (!p) return;
    Object.assign(state.settings, p); await window.forge.updateSettings(p); applySettingsToUI(); renderPreviewInfo();
  });
}

// ---------- hardware ----------
function renderHardwareChip() {
  const hw = state.hardware; const dot = $('hwDot'); const txt = $('hwText');
  if (!hw) { dot.className = 'dot scan'; return; }
  if (hw.error) { dot.className = 'dot bad'; txt.textContent = hw.error; return; }
  const gpuEnc = Object.values(hw.encoders).filter((e) => e.available && e.vendor !== 'CPU');
  const vendors = [...new Set(gpuEnc.map((e) => e.vendor))];
  if (vendors.length) { dot.className = 'dot ok'; txt.textContent = `${vendors.join(' + ')} GPU encoding ready · ${hw.cpu.cores} threads`; }
  else { dot.className = 'dot cpu'; txt.textContent = `CPU encoding · ${hw.cpu.cores} threads · no GPU encoder found`; }
}

function renderHardwareModal() {
  const hw = state.hardware; const body = $('hwBody');
  if (!hw) { body.innerHTML = `<p class="muted">${esc($('hwText').textContent)}</p>`; return; }
  const rows = Object.values(hw.encoders).sort((a, b) => a.codec.localeCompare(b.codec) || (b.available - a.available))
    .map((e) => `<tr><td>${e.codec.toUpperCase()}</td><td>${esc(e.label)}</td><td><code>${esc(e.id)}</code></td><td class="${e.available ? 'ok' : 'no'}">${e.available ? '✓ Working' : esc(e.error || 'Unavailable')}</td></tr>`).join('');
  body.innerHTML = `
    <dl class="hw-grid">
      <dt>CPU</dt><dd>${esc(hw.cpu.model)} — ${hw.cpu.cores} threads</dd>
      <dt>Memory</dt><dd>${hw.memoryGB} GB</dd>
      <dt>GPU</dt><dd>${hw.gpus.length ? hw.gpus.map(esc).join('<br>') : '<span class="muted">Not reported</span>'}</dd>
      <dt>HW decoders</dt><dd>${hw.hwaccels.length ? hw.hwaccels.join(', ') : '<span class="muted">none</span>'}</dd>
      <dt>FFmpeg</dt><dd>${esc(hw.ffmpeg.version)}</dd>
    </dl>
    <table class="enc-table"><thead><tr><th>Codec</th><th>Encoder</th><th>ID</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

async function detectHardware() {
  state.hardware = null; renderHardwareChip(); $('hwText').textContent = 'Detecting hardware…';
  rebuildEncoderList();
  const info = await window.forge.detectHardware();
  state.hardware = info; renderHardwareChip(); applySettingsToUI(); renderHardwareModal(); updateActionBar();
}

// ---------- queue ----------
function jobEl(j) {
  let el = document.querySelector(`.job[data-id="${j.id}"]`);
  if (!el) { el = document.createElement('div'); el.className = 'job'; el.dataset.id = j.id; $('queueList').appendChild(el); }
  el.className = `job ${j.status}${state.previewId === j.id ? ' selected' : ''}`;
  const i = j.info;
  const meta = i ? `${i.video.width}×${i.video.height} · ${(i.video.codec || '').toUpperCase()} · ${i.video.fps} fps · ${fmtTime(i.duration)} · ${fmtBytes(i.size)}${i.audio.length ? ` · ${i.audio.length} audio` : ''}${i.subtitles ? ` · ${i.subtitles} subs` : ''}` : (j.status === 'probing' ? 'Reading media info…' : '');
  const st = j.stats || {};
  let stats = '';
  if (j.status === 'running') stats = `<div class="job-stats"><span>${st.fps ? `<b>${st.fps.toFixed(0)}</b> fps` : ''}</span><span>${st.speed ? `<b>${st.speed.toFixed(2)}×</b> realtime` : ''}</span><span>Output <b>${fmtBytes(st.size)}</b></span><span>Elapsed <b>${fmtTime(st.elapsed)}</b></span><span>ETA <b>${fmtTime(st.eta)}</b></span></div>`;
  else if (j.status === 'done') stats = `<div class="job-stats"><span>Finished in <b>${fmtTime(st.elapsed)}</b></span><span>Output <b>${fmtBytes(j.outputSize)}</b>${i && j.outputSize ? ` (${Math.round(j.outputSize / i.size * 100)}% of original)` : ''}</span><span>${esc(j.encoderId || 'copy')}</span></div>`;
  const actions = [];
  if (j.status === 'running') actions.push(`<button class="btn ghost tiny" data-act="cancel">Cancel</button>`);
  if (j.status === 'done') actions.push(`<button class="btn ghost tiny" data-act="play">Play</button><button class="btn ghost tiny" data-act="folder">Folder</button>`);
  if (j.log && j.log.length) actions.push(`<button class="btn ghost tiny" data-act="log">Log</button>`);
  if (j.status !== 'running') actions.push(`<button class="btn ghost tiny" data-act="remove" title="Remove">✕</button>`);
  el.innerHTML = `
    <div class="job-name" title="${esc(j.input)}"><span class="badge ${j.status}">${j.status}</span>&nbsp; ${esc(j.name)}</div>
    <div class="job-actions">${actions.join('')}</div>
    <div class="job-meta">${esc(meta)}</div>
    <div class="job-bar"><i style="width:${j.status === 'done' ? 100 : j.progress || 0}%"></i></div>
    ${stats}${j.error ? `<div class="job-error">⚠ ${esc(j.error)}</div>` : ''}`;
  return el;
}

function renderQueue() {
  const list = [...state.jobs.values()];
  $('emptyState').classList.toggle('hidden', list.length > 0);
  $('queueCount').textContent = list.length;
  for (const j of list) jobEl(j);
  updateActionBar();
}

function updateActionBar() {
  const list = [...state.jobs.values()];
  const queued = list.filter((j) => j.status === 'queued' || j.status === 'cancelled' || (j.status === 'failed' && j.info)).length;
  const running = list.filter((j) => j.status === 'running');
  const done = list.filter((j) => j.status === 'done').length;
  $('btnStart').disabled = state.running || queued === 0 || !state.hardware;
  $('btnStop').classList.toggle('hidden', !state.running);
  $('btnStart').classList.toggle('hidden', state.running);
  const status = $('statusText');
  if (state.running) {
    const left = list.filter((j) => j.status === 'queued').length;
    status.innerHTML = `Forging <b>${running.length}</b> file${running.length === 1 ? '' : 's'} · <b>${left}</b> waiting · <b>${done}</b> done`;
  } else if (!state.hardware) status.textContent = 'Checking what this machine can do…';
  else status.innerHTML = queued ? `<b>${queued}</b> file${queued === 1 ? '' : 's'} ready.` : (done ? `All done — <b>${done}</b> file${done === 1 ? '' : 's'} converted.` : 'Ready. Add files to begin.');
}

function bindQueue() {
  $('btnAddFiles').addEventListener('click', async () => { const js = await window.forge.openFiles(); for (const j of js) state.jobs.set(j.id, j); renderQueue(); if (js[0]) selectPreview(js[0].id); });
  $('btnAddFolder').addEventListener('click', async () => { const js = await window.forge.openFolder(); for (const j of js) state.jobs.set(j.id, j); renderQueue(); if (js[0]) selectPreview(js[0].id); });
  $('btnClear').addEventListener('click', () => window.forge.clearFinished());
  $('queueList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) { const row = e.target.closest('.job'); if (row) selectPreview(Number(row.dataset.id)); return; }
    const id = Number(b.closest('.job').dataset.id); const j = state.jobs.get(id);
    switch (b.dataset.act) {
      case 'cancel': return window.forge.cancelJob(id);
      case 'remove': if (state.previewId === id) closePreview(); return window.forge.removeJob(id);
      case 'play': return window.forge.openPath(j.output);
      case 'folder': return window.forge.showInFolder(j.output);
      case 'log': $('logTitle').textContent = j.name; $('logBody').textContent = (j.log || []).join('\n'); $('logModal').classList.remove('hidden'); return;
    }
  });
  $('btnStart').addEventListener('click', async () => { state.running = true; updateActionBar(); await window.forge.start(); });
  $('btnStop').addEventListener('click', () => window.forge.stop());

  // drag & drop
  const dz = $('dropZone');
  let depth = 0;
  dz.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; dz.classList.add('dragover'); });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  dz.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dz.classList.remove('dragover'); } });
  dz.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; dz.classList.remove('dragover');
    const paths = [...e.dataTransfer.files].map((f) => window.forge.pathForFile(f)).filter(Boolean);
    if (paths.length) { const js = await window.forge.addPaths(paths); for (const j of js) state.jobs.set(j.id, j); renderQueue(); if (js[0]) selectPreview(js[0].id); }
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => e.preventDefault());
}


// ---------- preview ----------
state.previewId = null; state.previewPos = 0; state.previewSeq = 0;
const STRIP_COUNT = 10;
const RES_H = { source: null, 2160: 2160, 1440: 1440, 1080: 1080, 720: 720, 576: 576, 480: 480, 360: 360 };

function previewDuration() { const j = state.jobs.get(state.previewId); return j && j.info ? j.info.duration : 0; }

async function selectPreview(id, force = false) {
  const j = state.jobs.get(id); if (!j) return;
  if (state.previewId === id && !force) return;
  const prev = state.previewId; state.previewId = id;
  if (prev != null) { const pe = document.querySelector(`.job[data-id="${prev}"]`); if (pe) pe.classList.remove('selected'); }
  const el = document.querySelector(`.job[data-id="${id}"]`); if (el) el.classList.add('selected');
  const box = $('preview'); box.classList.remove('hidden');
  $('previewBadge').textContent = ''; $('previewStrip').innerHTML = '';
  if (!j.info) { $('previewImg').removeAttribute('src'); $('previewOverlay').textContent = 'Reading media info…'; $('previewInfo').innerHTML = ''; return; }
  $('previewOverlay').textContent = '';
  const dur = j.info.duration || 0;
  state.previewPos = Math.min(dur * 0.1, 5); // skip black intros
  $('previewScrub').value = dur ? Math.round(state.previewPos / dur * 1000) : 0;
  renderPreviewInfo();
  await showFrame(state.previewPos);
  buildStrip(j);
}

function closePreview() {
  const prev = state.previewId; state.previewId = null; state.previewSeq++;
  if (prev != null) { const pe = document.querySelector(`.job[data-id="${prev}"]`); if (pe) pe.classList.remove('selected'); }
  $('preview').classList.add('hidden'); $('previewImg').removeAttribute('src'); $('previewStrip').innerHTML = '';
}

let frameTimer = null;
function scheduleFrame(seconds) {
  state.previewPos = seconds;
  const dur = previewDuration();
  $('previewTime').textContent = `${fmtTime(seconds)} / ${fmtTime(dur)}`;
  clearTimeout(frameTimer); frameTimer = setTimeout(() => showFrame(seconds), 120);
}

async function showFrame(seconds) {
  const id = state.previewId; if (id == null) return;
  const seq = ++state.previewSeq;
  const img = $('previewImg'); img.classList.add('loading');
  const dur = previewDuration();
  $('previewTime').textContent = `${fmtTime(seconds)} / ${fmtTime(dur)}`;
  try {
    const w = Math.min(960, Math.round($('previewStage').clientWidth * (window.devicePixelRatio || 1)));
    const r = await window.forge.previewFrame(id, seconds, w);
    if (seq !== state.previewSeq || state.previewId !== id) return;
    img.src = r.dataUrl; $('previewOverlay').textContent = '';
    const j = state.jobs.get(id);
    $('previewBadge').textContent = `${j.info.video.width}×${j.info.video.height} · ${fmtTime(r.seconds)}`;
    for (const b of $('previewStrip').children) b.classList.toggle('on', Math.abs(Number(b.dataset.t) - seconds) <= dur / STRIP_COUNT / 2);
  } catch (e) {
    if (seq === state.previewSeq) { $('previewOverlay').textContent = 'Preview unavailable: ' + (e.message || e); }
  } finally { if (seq === state.previewSeq) img.classList.remove('loading'); }
}

async function buildStrip(j) {
  const strip = $('previewStrip'); strip.innerHTML = '';
  const dur = j.info.duration || 0; if (!dur) return;
  const seq = state.previewSeq;
  const times = Array.from({ length: STRIP_COUNT }, (_, i) => dur * (i + 0.5) / STRIP_COUNT);
  for (const t of times) { const b = document.createElement('button'); b.dataset.t = t; b.title = fmtTime(t); b.addEventListener('click', () => { $('previewScrub').value = Math.round(t / dur * 1000); showFrame(t); state.previewPos = t; }); strip.appendChild(b); }
  for (const b of [...strip.children]) {
    if (state.previewId !== j.id || seq > state.previewSeq) return; // selection changed
    try { const r = await window.forge.previewFrame(j.id, Number(b.dataset.t), 240); if (state.previewId === j.id) b.style.backgroundImage = `url(${r.dataUrl})`; } catch (_) {}
  }
}

function renderPreviewInfo() {
  const j = state.jobs.get(state.previewId); const box = $('previewInfo');
  if (!j || !j.info) { if (box) box.innerHTML = ''; return; }
  const s = state.settings, v = j.info.video;
  let outW = v.width, outH = v.height;
  const cap = RES_H[s.resolution];
  if (s.videoCodec !== 'copy' && cap && v.height > cap) { outH = cap; outW = Math.round(v.width * cap / v.height / 2) * 2; }
  const outFps = s.videoCodec === 'copy' || s.fps === 'source' ? v.fps : Number(s.fps);
  const vcodec = s.videoCodec === 'copy' ? (v.codec || '').toUpperCase() : { h264: 'H.264', hevc: 'H.265', av1: 'AV1', vp9: 'VP9', mpeg2: 'MPEG-2' }[s.videoCodec];
  const a = j.info.audio[0];
  const acodec = !a ? 'no audio' : s.audioCodec === 'none' ? 'no audio' : s.audioCodec === 'copy' ? (a.codec || '').toUpperCase() : s.audioCodec.toUpperCase();
  box.innerHTML = `
    <span><b>${esc(j.name)}</b></span>
    <span>${v.width}×${v.height} ${(v.codec || '').toUpperCase()} ${v.fps} fps <span class="arrow">→</span> <b>${outW}×${outH} ${esc(vcodec)} ${outFps} fps</b></span>
    <span>${a ? `${(a.codec || '').toUpperCase()}${a.channels ? ' ' + a.channels + 'ch' : ''}` : 'no audio'} <span class="arrow">→</span> <b>${esc(acodec)}</b></span>
    <span>${esc(j.info.formatName || '')} <span class="arrow">→</span> <b>${s.container.toUpperCase()}</b></span>`;
}

function bindPreview() {
  const scrub = $('previewScrub');
  scrub.addEventListener('input', () => { const dur = previewDuration(); scheduleFrame(dur * Number(scrub.value) / 1000); });
  const step = (d) => { const dur = previewDuration(); const t = Math.max(0, Math.min(dur, state.previewPos + d)); scrub.value = dur ? Math.round(t / dur * 1000) : 0; state.previewPos = t; showFrame(t); };
  $('previewPrev').addEventListener('click', () => step(-10));
  $('previewNext').addEventListener('click', () => step(10));
  $('previewClose').addEventListener('click', closePreview);
  $('previewStage').addEventListener('wheel', (e) => { e.preventDefault(); step(e.deltaY > 0 ? 5 : -5); }, { passive: false });
  document.addEventListener('keydown', (e) => {
    if (state.previewId == null || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    if (e.key === 'ArrowLeft') step(e.shiftKey ? -60 : -5); else if (e.key === 'ArrowRight') step(e.shiftKey ? 60 : 5);
  });
  let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.previewId != null) showFrame(state.previewPos); }, 250); });
}

// ---------- modals ----------
function bindModals() {
  $('hwChip').addEventListener('click', () => { renderHardwareModal(); $('hwModal').classList.remove('hidden'); });
  $('hwClose').addEventListener('click', () => $('hwModal').classList.add('hidden'));
  $('hwRescan').addEventListener('click', detectHardware);
  $('logClose').addEventListener('click', () => $('logModal').classList.add('hidden'));
  for (const m of document.querySelectorAll('.modal')) m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') for (const m of document.querySelectorAll('.modal')) m.classList.add('hidden'); });
}

// ---------- boot ----------
(async function boot() {
  const init = await window.forge.init();
  state.settings = init.settings; state.containers = init.containers; state.hardware = init.hardware; state.cpuCount = init.cpuCount;
  for (const j of init.jobs) state.jobs.set(j.id, j);
  bindSettings(); bindQueue(); bindModals(); bindPreview();
  applySettingsToUI(); renderQueue(); renderHardwareChip();
  window.forge.onJobUpdate((j) => { const wasReady = !!(state.jobs.get(j.id) || {}).info; state.jobs.set(j.id, j); jobEl(j); if (state.previewId === j.id && !wasReady && j.info) selectPreview(j.id, true); $('emptyState').classList.add('hidden'); $('queueCount').textContent = state.jobs.size; updateActionBar(); });
  window.forge.onJobRemoved((id) => { if (state.previewId === id) closePreview(); state.jobs.delete(id); const el = document.querySelector(`.job[data-id="${id}"]`); if (el) el.remove(); renderQueue(); });
  window.forge.onQueueIdle(() => { state.running = false; updateActionBar(); });
  window.forge.onHardwareProgress((msg) => { if (!state.hardware) $('hwText').textContent = msg; });
  if (!state.hardware) detectHardware();
})();
