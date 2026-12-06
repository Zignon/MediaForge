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
  mp4_h264: { container: 'mp4', videoCodec: 'h264', encoder: 'auto', qualityMode: 'quality', quality: 22, resolution: 'source', audioCodec: 'aac', audioBitrate: 0, audioMixdown: 'auto', speed: 'balanced' },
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
const FIELDS = ['container', 'videoCodec', 'encoder', 'hwDecode', 'quality', 'bitrateKbps', 'resolution', 'fps', 'audioSelection', 'audioCodec', 'audioBitrate', 'audioMixdown', 'subtitles', 'stripMetadata', 'suffix', 'concurrency', 'openFolderWhenDone'];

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
  $('audioMixdownRow').classList.toggle('hidden', ['copy', 'none'].includes(s.audioCodec));
  $('audioSelection').disabled = s.audioCodec === 'none';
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
      renderPreviewInfo(); renderAudioPanel();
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
    Object.assign(state.settings, p); await window.forge.updateSettings(p); applySettingsToUI(); renderPreviewInfo(); renderAudioPanel();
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
  const meta = i ? `${i.video.width}×${i.video.height} · ${(i.video.codec || '').toUpperCase()} · ${i.video.fps} fps · ${fmtTime(i.duration)} · ${fmtBytes(i.size)}${i.audio.length ? ` · ${i.audio.length} audio` : ''}${Array.isArray(j.audioTracks) ? ` · ${j.audioTracks.length} custom audio out` : ''}${i.subtitles ? ` · ${i.subtitles} subs` : ''}` : (j.status === 'probing' ? 'Reading media info…' : '');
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
  if (!j.info) { $('previewImg').removeAttribute('src'); $('previewOverlay').textContent = 'Reading media info…'; $('previewInfo').innerHTML = ''; $('audioRows').innerHTML = ''; return; }
  $('previewOverlay').textContent = '';
  const dur = j.info.duration || 0;
  state.previewPos = Math.min(dur * 0.1, 5); // skip black intros
  $('previewScrub').value = dur ? Math.round(state.previewPos / dur * 1000) : 0;
  renderPreviewInfo(); renderAudioPanel();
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
  const plan = audioPlan(j);
  const acodec = !plan.length ? 'no audio' : plan.map((t) => `${t.codec === 'copy' ? (j.info.audio[t.source].codec || '').toUpperCase() : t.codec.toUpperCase()} ${chLabel(t.outCh)}`).join(' + ');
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


// ---------- audio tracks ----------
const AUDIO_CODECS = [['aac', 'AAC'], ['ac3', 'AC-3 (Dolby)'], ['eac3', 'E-AC-3'], ['mp3', 'MP3'], ['opus', 'Opus'], ['flac', 'FLAC'], ['copy', 'Passthrough (copy)']];
const MIXDOWNS = [['auto', 'Auto'], ['source', 'Same as source'], ['mono', 'Mono'], ['stereo', 'Stereo'], ['5.1', '5.1 channels'], ['7.1', '7.1 channels']];
const BITRATES = [0, 64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768];
const CODEC_MAX_CH = { aac: 8, ac3: 6, eac3: 6, mp3: 2, opus: 8, flac: 8 };
const MIX_CH = { mono: 1, stereo: 2, '5.1': 6, '7.1': 8 };
const chLabel = (n) => n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`;
const LANG = { eng: 'English', spa: 'Spanish', fre: 'French', fra: 'French', ger: 'German', deu: 'German', ita: 'Italian', por: 'Portuguese', jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', rus: 'Russian', hin: 'Hindi', ara: 'Arabic', dut: 'Dutch', nld: 'Dutch', swe: 'Swedish', pol: 'Polish', tur: 'Turkish', und: 'Unknown' };
const sourceLabel = (a) => `${a.index + 1} ${LANG[a.lang] || a.lang || 'Unknown'}${a.title ? ` “${a.title}”` : ''} (${(a.codec || '').toUpperCase()}, ${chLabel(a.channels || 2)}${a.bitrate ? `, ${Math.round(a.bitrate / 1000)} kbps` : ''})`;

function defaultBitrate(codec, ch) {
  const c = Math.max(1, ch || 2);
  switch (codec) { case 'aac': return c <= 1 ? 96 : c <= 2 ? 160 : c <= 6 ? 384 : 512; case 'opus': return c <= 1 ? 64 : c <= 2 ? 128 : c <= 6 ? 320 : 450; case 'mp3': return c <= 1 ? 128 : 192; case 'ac3': return c <= 2 ? 192 : 640; case 'eac3': return c <= 2 ? 224 : 768; default: return 0; }
}
// Mirror of the main-process resolver, for display purposes.
function audioPlan(j) {
  if (!j || !j.info || !j.info.audio.length) return [];
  const s = state.settings; const container = state.containers[s.container] || { audio: [] };
  let tracks;
  if (Array.isArray(j.audioTracks)) tracks = j.audioTracks.filter((t) => j.info.audio[t.source]);
  else { if (s.audioCodec === 'none') return []; tracks = (s.audioSelection === 'all' ? j.info.audio.map((_, i) => i) : [0]).map((i) => ({ source: i, codec: s.audioCodec, bitrate: s.audioBitrate, mixdown: s.audioMixdown })); }
  return tracks.map((t) => {
    const src = j.info.audio[t.source]; const srcCh = src.channels || 2;
    let codec = t.codec; if (!container.audio.includes(codec)) codec = container.audio.find((c) => c !== 'none' && c !== 'copy') || 'aac';
    let mix = t.mixdown || 'auto'; if (mix === 'auto') mix = ['aac', 'opus', 'mp3'].includes(codec) ? 'stereo' : 'source';
    const outCh = codec === 'copy' ? srcCh : Math.min(mix === 'source' ? srcCh : (MIX_CH[mix] || srcCh), srcCh, CODEC_MAX_CH[codec] || 8);
    const bitrate = codec === 'copy' || codec === 'flac' ? 0 : (Number(t.bitrate) || defaultBitrate(codec, outCh));
    return { source: t.source, codec, outCh, bitrate, mixdown: t.mixdown || 'auto', requested: t, srcCh, codecChanged: codec !== t.codec, capped: codec !== 'copy' && mix !== 'source' && (MIX_CH[mix] || srcCh) > outCh };
  });
}

function currentTracks(j) {
  // Editable copy: per-file override if present, else the defaults materialised.
  if (Array.isArray(j.audioTracks)) return j.audioTracks.map((t) => ({ ...t }));
  return audioPlan(j).map((t) => ({ source: t.source, codec: t.requested.codec, bitrate: t.requested.bitrate || 0, mixdown: t.requested.mixdown || 'auto' }));
}

async function saveTracks(j, tracks) {
  j.audioTracks = tracks;
  const updated = await window.forge.setAudioTracks(j.id, tracks);
  if (updated) { state.jobs.set(updated.id, updated); jobEl(updated); }
  renderAudioPanel(); renderPreviewInfo();
}

function renderAudioPanel() {
  const j = state.jobs.get(state.previewId); const rows = $('audioRows'); if (!rows) return;
  rows.innerHTML = '';
  if (!j || !j.info) { $('audioTabCount').textContent = ''; return; }
  const custom = Array.isArray(j.audioTracks);
  const plan = audioPlan(j);
  $('audioTabCount').textContent = plan.length ? String(plan.length) : '';
  $('audioMode').innerHTML = !j.info.audio.length ? 'This file has no audio.' : custom
    ? `<b>Custom</b> tracks for this file · ${j.info.audio.length} source track${j.info.audio.length === 1 ? '' : 's'}`
    : `Using <b>defaults</b> (${state.settings.audioSelection === 'all' ? 'all tracks' : 'first track'} → ${state.settings.audioCodec === 'none' ? 'no audio' : state.settings.audioCodec.toUpperCase()}). Edit a row to customise this file.`;
  $('audioEmpty').classList.toggle('hidden', plan.length > 0 || !j.info.audio.length);
  $('audioAdd').disabled = $('audioAddAll').disabled = !j.info.audio.length;
  $('audioReset').disabled = !custom;
  const container = state.containers[state.settings.container] || { audio: [] };
  const tracks = currentTracks(j);
  const sel = (opts, val, cls = '') => `<select class="select ${cls}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(val) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  plan.forEach((p, i) => {
    const t = tracks[i]; const src = j.info.audio[p.source];
    const tr = document.createElement('tr'); tr.className = 'track'; tr.dataset.i = i;
    const codecOpts = AUDIO_CODECS.filter(([v]) => container.audio.includes(v));
    const brOpts = BITRATES.map((b) => [b, b ? `${b} kbps` : `Auto (${defaultBitrate(p.codec, p.outCh)})`]);
    const noBr = p.codec === 'copy' || p.codec === 'flac';
    const mixOpts = MIXDOWNS.filter(([v]) => v === 'auto' || v === 'source' || (MIX_CH[v] <= (src.channels || 2)));
    tr.innerHTML = `
      <td class="src">${sel(j.info.audio.map((a) => [a.index, sourceLabel(a)]), p.source, 'f-source')}</td>
      <td>${sel(codecOpts, p.codec, 'f-codec')}</td>
      <td>${noBr ? '<span class="muted">—</span>' : sel(brOpts, t.bitrate || 0, 'f-bitrate')}</td>
      <td>${p.codec === 'copy' ? `<span class="muted">${chLabel(p.srcCh)}</span>` : sel(mixOpts, t.mixdown || 'auto', 'f-mixdown')}</td>
      <td class="rm"><button title="Remove this track">✕</button></td>`;
    rows.appendChild(tr);
    const notes = [];
    if (p.codecChanged) notes.push(`${t.codec.toUpperCase()} isn't supported in ${state.settings.container.toUpperCase()} — ${p.codec.toUpperCase()} will be used.`);
    if (p.capped) notes.push(`Source has ${chLabel(p.srcCh)}; output will be ${chLabel(p.outCh)} (no upmixing).`);
    if (p.codec !== 'copy' && (CODEC_MAX_CH[p.codec] || 8) < p.srcCh && p.mixdown === 'source') notes.push(`${p.codec.toUpperCase()} supports at most ${chLabel(CODEC_MAX_CH[p.codec])}.`);
    if (notes.length) { const nr = document.createElement('tr'); nr.innerHTML = `<td colspan="5" class="note">${notes.map(esc).join(' ')}</td>`; rows.appendChild(nr); }
  });
}

function bindAudio() {
  for (const b of document.querySelectorAll('.preview-tabs button')) b.addEventListener('click', () => showPreviewTab(b.dataset.tab));
  $('audioRows').addEventListener('change', async (e) => {
    const tr = e.target.closest('tr.track'); if (!tr) return;
    const j = state.jobs.get(state.previewId); if (!j) return;
    const tracks = currentTracks(j); const t = tracks[Number(tr.dataset.i)]; if (!t) return;
    const el = e.target;
    if (el.classList.contains('f-source')) { t.source = Number(el.value); }
    else if (el.classList.contains('f-codec')) { t.codec = el.value; t.bitrate = 0; }
    else if (el.classList.contains('f-bitrate')) { t.bitrate = Number(el.value); }
    else if (el.classList.contains('f-mixdown')) { t.mixdown = el.value; }
    await saveTracks(j, tracks);
  });
  $('audioRows').addEventListener('click', async (e) => {
    const b = e.target.closest('.rm button'); if (!b) return;
    const j = state.jobs.get(state.previewId); if (!j) return;
    const tracks = currentTracks(j); tracks.splice(Number(b.closest('tr').dataset.i), 1);
    await saveTracks(j, tracks);
  });
  $('audioAdd').addEventListener('click', async () => {
    const j = state.jobs.get(state.previewId); if (!j || !j.info.audio.length) return;
    const tracks = currentTracks(j);
    const last = tracks[tracks.length - 1];
    const s = state.settings;
    // HandBrake-style: a second row for the same source defaults to a surround passthrough when the source is surround.
    const src = j.info.audio[last ? last.source : 0];
    const next = last && (src.channels || 2) > 2 && last.codec !== 'copy' && last.codec !== 'ac3'
      ? { source: last.source, codec: 'ac3', bitrate: 640, mixdown: '5.1' }
      : { source: last ? Math.min(last.source + 1, j.info.audio.length - 1) : 0, codec: s.audioCodec === 'none' ? 'aac' : s.audioCodec, bitrate: s.audioBitrate || 0, mixdown: s.audioMixdown || 'auto' };
    tracks.push(next);
    await saveTracks(j, tracks);
  });
  $('audioAddAll').addEventListener('click', async () => {
    const j = state.jobs.get(state.previewId); if (!j) return;
    const s = state.settings; const codec = s.audioCodec === 'none' ? 'aac' : s.audioCodec;
    await saveTracks(j, j.info.audio.map((a) => ({ source: a.index, codec, bitrate: s.audioBitrate || 0, mixdown: s.audioMixdown || 'auto' })));
  });
  $('audioReset').addEventListener('click', async () => { const j = state.jobs.get(state.previewId); if (j) await saveTracks(j, null); });
}

function showPreviewTab(tab) {
  for (const b of document.querySelectorAll('.preview-tabs button')) b.classList.toggle('on', b.dataset.tab === tab);
  const audio = tab === 'audio';
  for (const id of ['previewStage', 'previewStrip', 'previewInfo']) $(id).classList.toggle('hidden', audio);
  $('previewStage').parentElement.querySelector('.preview-controls').classList.toggle('hidden', audio);
  $('audioPanel').classList.toggle('hidden', !audio);
  if (audio) renderAudioPanel();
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
  bindSettings(); bindQueue(); bindModals(); bindPreview(); bindAudio();
  applySettingsToUI(); renderQueue(); renderHardwareChip();
  window.forge.onJobUpdate((j) => { const wasReady = !!(state.jobs.get(j.id) || {}).info; state.jobs.set(j.id, j); jobEl(j); if (state.previewId === j.id && !wasReady && j.info) selectPreview(j.id, true); else if (state.previewId === j.id) { renderPreviewInfo(); renderAudioPanel(); } $('emptyState').classList.add('hidden'); $('queueCount').textContent = state.jobs.size; updateActionBar(); });
  window.forge.onJobRemoved((id) => { if (state.previewId === id) closePreview(); state.jobs.delete(id); const el = document.querySelector(`.job[data-id="${id}"]`); if (el) el.remove(); renderQueue(); });
  window.forge.onQueueIdle(() => { state.running = false; updateActionBar(); });
  window.forge.onHardwareProgress((msg) => { if (!state.hardware) $('hwText').textContent = msg; });
  if (!state.hardware) detectHardware();
})();
