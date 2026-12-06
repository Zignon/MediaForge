'use strict';
const $ = (id) => document.getElementById(id);
const state = { settings: {}, jobs: new Map(), order: [], hardware: null, containers: {}, running: false, paused: false, cpuCount: 4, version: '', isStore: false, history: [],
  previewId: null, previewPos: 0, previewSeq: 0, scope: 'all', plan: null, planTimer: null, live: null };

const ENCODER_ORDER = {
  h264: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'], hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'],
  av1: ['av1_nvenc', 'av1_qsv', 'av1_amf', 'libsvtav1', 'libaom-av1'], vp9: ['vp9_qsv', 'libvpx-vp9'], mpeg2: ['mpeg2_qsv', 'mpeg2video'],
};
const PRESET_KEYS = ['container', 'videoCodec', 'encoder', 'hwDecode', 'speed', 'qualityMode', 'quality', 'bitrateKbps', 'twoPass', 'resolution', 'fps',
  'deinterlace', 'denoise', 'rotate', 'flipH', 'flipV', 'cropMode', 'hdrMode', 'audioSelection', 'audioCodec', 'audioBitrate', 'audioMixdown', 'audioNormalize',
  'subtitles', 'stripMetadata', 'hwBFrames', 'hwLookahead', 'hwAQ', 'swTune', 'suffix'];
const OVERRIDABLE = ['container', 'videoCodec', 'encoder', 'speed', 'qualityMode', 'quality', 'bitrateKbps', 'resolution', 'fps', 'audioSelection', 'audioCodec', 'audioBitrate',
  'audioMixdown', 'subtitles', 'deinterlace', 'denoise', 'rotate', 'flipH', 'flipV', 'cropMode', 'hdrMode', 'twoPass', 'audioNormalize', 'suffix'];
const PRESETS = {
  mp4_h264: { container: 'mp4', videoCodec: 'h264', encoder: 'auto', qualityMode: 'quality', quality: 22, resolution: 'source', audioCodec: 'aac', audioBitrate: 0, audioMixdown: 'auto', speed: 'balanced' },
  mp4_hevc: { container: 'mp4', videoCodec: 'hevc', encoder: 'auto', qualityMode: 'quality', quality: 24, resolution: 'source', audioCodec: 'aac', audioBitrate: 0, speed: 'balanced' },
  mkv_hevc: { container: 'mkv', videoCodec: 'hevc', encoder: 'auto', qualityMode: 'quality', quality: 20, resolution: 'source', audioCodec: 'copy', audioSelection: 'all', subtitles: 'keep', speed: 'quality' },
  mkv_av1: { container: 'mkv', videoCodec: 'av1', encoder: 'auto', qualityMode: 'quality', quality: 26, resolution: 'source', audioCodec: 'opus', audioBitrate: 0, speed: 'balanced' },
  webm_vp9: { container: 'webm', videoCodec: 'vp9', encoder: 'auto', qualityMode: 'quality', quality: 28, resolution: 'source', audioCodec: 'opus', audioBitrate: 0, speed: 'balanced' },
  mp4_1080: { container: 'mp4', videoCodec: 'h264', encoder: 'auto', qualityMode: 'quality', quality: 22, resolution: '1080', audioCodec: 'aac', audioBitrate: 0, speed: 'balanced' },
  remux: { container: 'mkv', videoCodec: 'copy', audioCodec: 'copy', audioSelection: 'all', subtitles: 'keep' },
};

// ---------- helpers ----------
const fmtBytes = (n) => { if (!n) return '—'; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${u[i]}`; };
const fmtTime = (s) => { if (s == null || !isFinite(s)) return '—'; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
const fmtTimeMs = (s) => { if (s == null) return ''; const base = fmtTime(Math.floor(s)); const ms = Math.round((s % 1) * 10); return ms ? `${base}.${ms}` : base; };
const parseTime = (str) => { if (!str) return null; const p = String(str).trim().split(':').map(Number); if (p.some((n) => isNaN(n))) return null; return p.reduce((a, n) => a * 60 + n, 0); };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const curJob = () => state.jobs.get(state.previewId);
const effective = (j) => ({ ...state.settings, ...((j && j.overrides) || {}) });

// ---------- settings UI ----------
const FIELDS = ['container', 'videoCodec', 'encoder', 'hwDecode', 'quality', 'bitrateKbps', 'twoPass', 'resolution', 'fps', 'deinterlace', 'denoise', 'rotate', 'flipH', 'flipV', 'cropMode', 'hdrMode',
  'audioSelection', 'audioCodec', 'audioBitrate', 'audioMixdown', 'audioNormalize', 'subtitles', 'stripMetadata', 'hwBFrames', 'hwLookahead', 'hwAQ', 'suffix', 'concurrency', 'lowPriority', 'verifyOutput',
  'afterQueue', 'openFolderWhenDone', 'notify', 'sourceAction', 'watchEnabled', 'watchAutoStart', 'checkUpdates', 'swTune'];
const NUMERIC = new Set(['quality', 'bitrateKbps', 'concurrency', 'audioBitrate', 'rotate', 'hwLookahead']);

function viewSettings() { const j = curJob(); return state.scope === 'file' && j ? effective(j) : state.settings; }

function applySettingsToUI() {
  const s = viewSettings();
  for (const f of FIELDS) {
    const el = $(f); if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!s[f]; else el.value = s[f] ?? '';
    const row = el.closest('.row'); if (row) row.classList.toggle('overridden', state.scope === 'file' && !!(curJob() && curJob().overrides && curJob().overrides[f] !== undefined));
  }
  $('qualityVal').textContent = s.quality;
  renderDestination();
  for (const b of $('speedSeg').children) b.classList.toggle('on', b.dataset.v === s.speed);
  for (const b of $('qmodeSeg').children) b.classList.toggle('on', b.dataset.v === s.qualityMode);
  $('qualityRow').classList.toggle('hidden', s.qualityMode === 'bitrate');
  $('bitrateRow').classList.toggle('hidden', s.qualityMode !== 'bitrate');
  $('twoPassRow').classList.toggle('hidden', s.qualityMode !== 'bitrate' || s.videoCodec === 'copy');
  $('audioBitrateRow').classList.toggle('hidden', ['copy', 'none', 'flac'].includes(s.audioCodec));
  $('audioMixdownRow').classList.toggle('hidden', ['copy', 'none'].includes(s.audioCodec));
  $('audioSelection').disabled = s.audioCodec === 'none';
  $('sourceMoveRow').classList.toggle('hidden', state.settings.sourceAction !== 'move');
  $('sourceMoveDir').textContent = state.settings.sourceMoveDir || '(not set)';
  $('watchDir').textContent = state.settings.watchDir || '(not set)';
  $('versionLine').textContent = `Media Forge ${state.version}${state.isStore ? ' · Microsoft Store' : ''}`;
  document.documentElement.dataset.theme = state.settings.theme === 'light' ? 'light' : 'dark';
  $('btnTheme').textContent = state.settings.theme === 'light' ? '☀' : '☾';
  constrainOptions(); rebuildEncoderList(); renderConcurrency(); renderCustomPresets(); renderScope();
}

function renderDestination() {
  const s = state.settings; const custom = s.outputMode !== 'source';
  $('outputModeCustom').checked = custom; $('outputModeSource').checked = !custom;
  $('outputDir').textContent = s.outputDir || ''; $('outputDir').title = s.outputDir || '';
  $('destBox').classList.toggle('off', !custom); $('btnOutputDir').disabled = !custom; $('btnOpenOutputDir').disabled = !custom;
}

function renderScope() {
  const j = curJob();
  $('scopeFileBtn').disabled = !j;
  if (!j && state.scope === 'file') state.scope = 'all';
  for (const b of $('scopeToggle').children) b.classList.toggle('on', b.dataset.scope === state.scope);
  const note = $('overrideNote');
  if (state.scope === 'file' && j) {
    const n = Object.keys(j.overrides || {}).length;
    note.classList.remove('hidden');
    note.innerHTML = `Editing <b>${esc(j.name)}</b> only${n ? ` · ${n} setting${n === 1 ? '' : 's'} overridden` : ''}. <a href="#" id="clearOverrides">Clear overrides</a>`;
    $('clearOverrides').addEventListener('click', async (e) => { e.preventDefault(); await window.forge.updateJob(j.id, { overrides: null }); j.overrides = null; applySettingsToUI(); refreshPlan(); });
  } else note.classList.add('hidden');
}

function constrainOptions() {
  const s = viewSettings(); const c = state.containers[s.container]; if (!c) return;
  for (const o of $('videoCodec').options) o.disabled = !c.video.includes(o.value);
  for (const o of $('audioCodec').options) o.disabled = !c.audio.includes(o.value);
  let fix = {};
  if (!c.video.includes(s.videoCodec)) fix.videoCodec = c.video[0];
  if (!c.audio.includes(s.audioCodec)) fix.audioCodec = c.audio[0];
  if (Object.keys(fix).length) { commitSettings(fix); for (const [k, v] of Object.entries(fix)) $(k).value = v; }
  const copy = s.videoCodec === 'copy';
  for (const id of ['encoder', 'hwDecode', 'quality', 'bitrateKbps', 'resolution', 'fps', 'deinterlace', 'denoise', 'rotate', 'flipH', 'flipV', 'cropMode', 'hdrMode', 'hwBFrames', 'hwLookahead', 'hwAQ', 'swTune']) $(id).disabled = copy;
  for (const seg of ['speedSeg', 'qmodeSeg']) for (const b of $(seg).children) b.disabled = copy;
}

function rebuildEncoderList() {
  const s = viewSettings(); const sel = $('encoder'); const hw = state.hardware; const keep = s.encoder;
  sel.innerHTML = '<option value="auto">Auto (best available)</option>';
  let bestLabel = '';
  for (const id of ENCODER_ORDER[s.videoCodec] || []) {
    const e = hw && hw.encoders[id]; const o = document.createElement('option'); o.value = id;
    const avail = !hw ? true : !!(e && e.available);
    o.textContent = (e ? e.label : id) + (hw ? (avail ? '' : '  (unavailable)') : ''); o.disabled = !avail; sel.appendChild(o);
    if (!bestLabel && avail && e) bestLabel = e.label;
  }
  sel.value = [...sel.options].some((o) => o.value === keep && !o.disabled) ? keep : 'auto';
  const note = $('encoderNote');
  if (s.videoCodec === 'copy') { note.textContent = 'Video stream is copied bit-for-bit; only the container changes.'; note.className = 'encoder-note'; return; }
  if (!hw) { note.textContent = 'Scanning hardware…'; note.className = 'encoder-note'; return; }
  const chosen = sel.value === 'auto' ? hw.best[s.videoCodec] : sel.value; const e = chosen && hw.encoders[chosen];
  if (!e) { note.textContent = 'No working encoder for this codec on this machine.'; note.className = 'encoder-note'; }
  else if (e.vendor === 'CPU') { note.textContent = `Using ${e.label} on all ${hw.cpu.cores} CPU threads.`; note.className = 'encoder-note'; }
  else { note.textContent = `GPU encoding on ${e.label} — fast and leaves the CPU free.`; note.className = 'encoder-note hw'; }
}

function renderConcurrency() {
  const sel = $('concurrency'); const s = state.settings; const hw = state.hardware;
  const max = Math.max(1, Math.min(8, Math.ceil(state.cpuCount / 2)));
  sel.innerHTML = '';
  for (let i = 1; i <= max; i++) { const o = document.createElement('option'); o.value = i; o.textContent = i === 1 ? '1 (one file at a time)' : `${i} files at once`; sel.appendChild(o); }
  sel.value = Math.min(max, s.concurrency || 1);
  const enc = hw && s.videoCodec !== 'copy' ? hw.encoders[s.encoder === 'auto' ? hw.best[s.videoCodec] : s.encoder] : null;
  $('concurrencyHint').textContent = enc && enc.vendor !== 'CPU' ? 'GPU encoders already saturate the hardware; 1–2 parallel jobs is usually fastest.' : `Software encoders use every core (${state.cpuCount} threads). More parallel jobs mainly helps with many small files.`;
}

// Write a settings change either globally or as a per-file override, depending on scope.
async function commitSettings(patch) {
  const j = curJob();
  if (state.scope === 'file' && j) {
    const ov = { ...(j.overrides || {}) };
    for (const [k, v] of Object.entries(patch)) { if (!OVERRIDABLE.includes(k)) { state.settings[k] = v; await window.forge.updateSettings({ [k]: v }); continue; } if (state.settings[k] === v) delete ov[k]; else ov[k] = v; }
    j.overrides = Object.keys(ov).length ? ov : null;
    await window.forge.updateJob(j.id, { overrides: j.overrides });
    jobEl(j);
  } else {
    Object.assign(state.settings, patch);
    await window.forge.updateSettings(patch);
  }
}

function bindSettings() {
  for (const f of FIELDS) {
    const el = $(f); if (!el) continue;
    el.addEventListener(el.type === 'range' ? 'input' : 'change', async () => {
      const v = el.type === 'checkbox' ? el.checked : NUMERIC.has(f) || el.type === 'number' || el.type === 'range' ? Number(el.value) : el.value;
      if (f === 'quality') $('qualityVal').textContent = v;
      await commitSettings({ [f]: v });
      applySettingsToUI(); refreshPlan(); renderAudioPanel(); renderSubsPanel();
    });
  }
  const seg = (id, key) => { for (const b of $(id).children) b.addEventListener('click', async () => { await commitSettings({ [key]: b.dataset.v }); applySettingsToUI(); refreshPlan(); }); };
  seg('speedSeg', 'speed'); seg('qmodeSeg', 'qualityMode');
  $('btnOutputDir').addEventListener('click', async () => { const d = await window.forge.chooseOutputDir(); if (d) { state.settings.outputDir = d; renderDestination(); refreshPlan(); } });
  $('btnOpenOutputDir').addEventListener('click', () => window.forge.openPath(state.settings.outputDir));
  for (const id of ['outputModeCustom', 'outputModeSource']) $(id).addEventListener('change', async (e) => { if (!e.target.checked) return; state.settings.outputMode = e.target.value; await window.forge.updateSettings({ outputMode: e.target.value }); renderDestination(); refreshPlan(); });
  $('btnSourceMoveDir').addEventListener('click', async () => { const d = await window.forge.pickDir('Move converted sources to…'); if (d) { state.settings.sourceMoveDir = d; await window.forge.updateSettings({ sourceMoveDir: d }); applySettingsToUI(); } });
  $('btnWatchDir').addEventListener('click', async () => { const d = await window.forge.pickDir('Watch folder'); if (d) { state.settings.watchDir = d; await window.forge.updateSettings({ watchDir: d }); applySettingsToUI(); } });
  $('btnResetSettings').addEventListener('click', async () => { if (!confirm('Reset all settings to their defaults? Presets and the output folder are kept.')) return; state.settings = await window.forge.resetSettings(); applySettingsToUI(); refreshPlan(); });
  for (const b of $('scopeToggle').children) b.addEventListener('click', () => { if (b.disabled) return; state.scope = b.dataset.scope; applySettingsToUI(); });
  $('btnTheme').addEventListener('click', async () => { const theme = state.settings.theme === 'light' ? 'dark' : 'light'; state.settings.theme = theme; await window.forge.updateSettings({ theme }); applySettingsToUI(); });
  bindPresets();
}

// ---------- presets ----------
function renderCustomPresets() {
  const g = $('customPresetGroup'); g.innerHTML = '';
  for (const p of state.settings.customPresets || []) { const o = document.createElement('option'); o.value = 'custom:' + p.name; o.textContent = p.name; g.appendChild(o); }
  g.hidden = !(state.settings.customPresets || []).length;
}
function currentPresetSettings() { const s = viewSettings(); return Object.fromEntries(PRESET_KEYS.map((k) => [k, s[k]])); }
function bindPresets() {
  $('presetSelect').addEventListener('change', async (e) => {
    const v = e.target.value; e.target.value = ''; if (!v) return;
    const p = v.startsWith('custom:') ? ((state.settings.customPresets || []).find((x) => x.name === v.slice(7)) || {}).settings : PRESETS[v];
    if (!p) return;
    await commitSettings(p); applySettingsToUI(); refreshPlan(); renderAudioPanel(); renderSubsPanel();
  });
  $('presetSave').addEventListener('click', () => { $('presetModalTitle').textContent = 'Save preset'; $('presetSaveForm').classList.remove('hidden'); $('presetManage').classList.add('hidden'); $('presetName').value = ''; $('presetModal').classList.remove('hidden'); $('presetName').focus(); });
  $('presetConfirm').addEventListener('click', async () => {
    const name = $('presetName').value.trim(); if (!name) return;
    const list = (state.settings.customPresets || []).filter((p) => p.name !== name); list.push({ name, settings: currentPresetSettings() });
    state.settings.customPresets = list; await window.forge.updateSettings({ customPresets: list }); renderCustomPresets(); $('presetModal').classList.add('hidden');
  });
  $('presetName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('presetConfirm').click(); });
  $('presetMenu').addEventListener('click', () => { $('presetModalTitle').textContent = 'Manage presets'; $('presetSaveForm').classList.add('hidden'); $('presetManage').classList.remove('hidden'); renderPresetList(); $('presetModal').classList.remove('hidden'); });
  $('presetClose').addEventListener('click', () => $('presetModal').classList.add('hidden'));
  $('presetExport').addEventListener('click', () => window.forge.exportPresets(state.settings.customPresets || []));
  $('presetImport').addEventListener('click', async () => {
    const imported = await window.forge.importPresets(); if (!imported) return alert('That file does not contain Media Forge presets.');
    const list = [...(state.settings.customPresets || [])]; for (const p of imported) { const i = list.findIndex((x) => x.name === p.name); if (i >= 0) list[i] = p; else list.push(p); }
    state.settings.customPresets = list; await window.forge.updateSettings({ customPresets: list }); renderCustomPresets(); renderPresetList();
  });
}
function renderPresetList() {
  const box = $('presetList'); const list = state.settings.customPresets || [];
  box.innerHTML = list.length ? '' : '<div class="muted">No saved presets yet. Use "Save…" next to the preset menu.</div>';
  for (const p of list) {
    const row = document.createElement('div'); row.className = 'preset-item';
    row.innerHTML = `<span><b>${esc(p.name)}</b> <span class="muted">· ${esc(p.settings.container || '').toUpperCase()} ${esc(p.settings.videoCodec || '')} ${p.settings.resolution && p.settings.resolution !== 'source' ? p.settings.resolution + 'p' : ''}</span></span><button class="btn ghost tiny">Delete</button>`;
    row.querySelector('button').addEventListener('click', async () => { state.settings.customPresets = list.filter((x) => x !== p); await window.forge.updateSettings({ customPresets: state.settings.customPresets }); renderCustomPresets(); renderPresetList(); });
    box.appendChild(row);
  }
}

// ---------- hardware ----------
function renderHardwareChip() {
  const hw = state.hardware; const dot = $('hwDot'); const txt = $('hwText');
  if (!hw) { dot.className = 'dot scan'; return; }
  if (hw.error) { dot.className = 'dot bad'; txt.textContent = hw.error; return; }
  const vendors = [...new Set(Object.values(hw.encoders).filter((e) => e.available && e.vendor !== 'CPU').map((e) => e.vendor))];
  if (vendors.length) { dot.className = 'dot ok'; txt.textContent = `${vendors.join(' + ')} GPU encoding ready · ${hw.cpu.cores} threads`; }
  else { dot.className = 'dot cpu'; txt.textContent = `CPU encoding · ${hw.cpu.cores} threads · no GPU encoder found`; }
}
function renderHardwareModal() {
  const hw = state.hardware; const body = $('hwBody');
  if (!hw) { body.innerHTML = `<p class="muted">${esc($('hwText').textContent)}</p>`; return; }
  const rows = Object.values(hw.encoders).sort((a, b) => a.codec.localeCompare(b.codec) || (b.available - a.available))
    .map((e) => `<tr><td>${e.codec.toUpperCase()}</td><td>${esc(e.label)}</td><td><code>${esc(e.id)}</code></td><td class="${e.available ? 'ok' : 'no'}">${e.available ? '✓ Working' : esc(e.error || 'Unavailable')}</td></tr>`).join('');
  body.innerHTML = `<dl class="hw-grid"><dt>CPU</dt><dd>${esc(hw.cpu.model)} — ${hw.cpu.cores} threads</dd><dt>Memory</dt><dd>${hw.memoryGB} GB</dd><dt>GPU</dt><dd>${hw.gpus.length ? hw.gpus.map(esc).join('<br>') : '<span class="muted">Not reported</span>'}</dd><dt>HW decoders</dt><dd>${hw.hwaccels.length ? hw.hwaccels.join(', ') : '<span class="muted">none</span>'}</dd><dt>FFmpeg</dt><dd>${esc(hw.ffmpeg.version)}</dd></dl>
    <table class="enc-table"><thead><tr><th>Codec</th><th>Encoder</th><th>ID</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}
async function detectHardware() {
  state.hardware = null; renderHardwareChip(); $('hwText').textContent = 'Detecting hardware…'; rebuildEncoderList();
  const info = await window.forge.detectHardware();
  state.hardware = info; renderHardwareChip(); applySettingsToUI(); renderHardwareModal(); updateActionBar(); refreshPlan();
}

// ---------- queue ----------
function orderedJobs() { const byId = state.jobs; const seen = new Set(); const out = []; for (const id of state.order) if (byId.has(id)) { out.push(byId.get(id)); seen.add(id); } for (const j of byId.values()) if (!seen.has(j.id)) out.push(j); return out; }

function jobEl(j) {
  let el = document.querySelector(`.job[data-id="${j.id}"]`);
  if (!el) { el = document.createElement('div'); el.className = 'job'; el.dataset.id = j.id; $('queueList').appendChild(el); }
  el.className = `job ${j.status}${state.previewId === j.id ? ' selected' : ''}${j.paused ? ' paused' : ''}`;
  const i = j.info;
  const flags = i ? [i.video.hdr ? i.video.hdrKind || 'HDR' : null, i.video.interlaced ? 'interlaced' : null].filter(Boolean) : [];
  const meta = i ? `${i.video.width}×${i.video.height} · ${(i.video.codec || '').toUpperCase()} · ${i.video.fps} fps · ${fmtTime(i.duration)} · ${fmtBytes(i.size)}${i.audio.length ? ` · ${i.audio.length} audio` : ''}${i.subtitles ? ` · ${i.subtitles} subs` : ''}${flags.length ? ' · ' + flags.join(', ') : ''}` : (j.status === 'probing' ? 'Reading media info…' : '');
  const custom = [j.trim ? `trim ${fmtTime(j.trim.start || 0)}–${j.trim.end ? fmtTime(j.trim.end) : 'end'}` : null, j.crop && state.settings.cropMode !== 'off' ? `crop ${j.crop.w}×${j.crop.h}` : null,
    Array.isArray(j.audioTracks) ? `${j.audioTracks.length} audio out` : null, Array.isArray(j.subtitleTracks) ? `${j.subtitleTracks.length} subtitle${j.subtitleTracks.length === 1 ? '' : 's'}` : null,
    j.overrides && Object.keys(j.overrides).length ? `${Object.keys(j.overrides).length} override${Object.keys(j.overrides).length === 1 ? '' : 's'}` : null].filter(Boolean);
  const st = j.stats || {};
  let stats = '';
  if (j.status === 'running') stats = `<div class="job-stats">${j.pass ? `<span>Pass <b>${j.pass}/2</b></span>` : ''}<span>${st.fps ? `<b>${st.fps.toFixed(0)}</b> fps` : ''}</span><span>${st.speed ? `<b>${st.speed.toFixed(2)}×</b> realtime` : ''}</span><span>Output <b>${fmtBytes(st.size)}</b></span><span>Elapsed <b>${fmtTime(st.elapsed)}</b></span><span>ETA <b>${j.paused ? 'paused' : fmtTime(st.eta)}</b></span></div>`;
  else if (j.status === 'done') stats = `<div class="job-stats"><span>Finished in <b>${fmtTime(st.elapsed)}</b></span><span>Output <b>${fmtBytes(j.outputSize)}</b>${i && j.outputSize ? ` (${Math.round(j.outputSize / i.size * 100)}% of original)` : ''}</span><span>${esc(j.encoderId || 'copy')}</span></div>`;
  const actions = [];
  if (j.status === 'running') actions.push(`<button class="btn ghost tiny" data-act="cancel">Cancel</button>`);
  if (j.status === 'done') actions.push(`<button class="btn ghost tiny" data-act="play">Play</button><button class="btn ghost tiny" data-act="folder">Folder</button>`);
  if (['failed', 'cancelled', 'done'].includes(j.status) && j.info) actions.push(`<button class="btn ghost tiny" data-act="retry" title="Queue again">↻</button>`);
  if (j.log && j.log.length) actions.push(`<button class="btn ghost tiny" data-act="log">Log</button>`);
  if (j.status === 'queued') actions.push(`<button class="btn ghost tiny arrow" data-act="up" title="Move up">▲</button><button class="btn ghost tiny arrow" data-act="down" title="Move down">▼</button>`);
  if (j.status !== 'running') actions.push(`<button class="btn ghost tiny" data-act="remove" title="Remove">✕</button>`);
  el.innerHTML = `
    <div class="job-name" title="${esc(j.input)}"><span class="badge ${j.status}">${j.status}</span>${j.warning ? '<span class="badge warn" title="' + esc(j.warning) + '">check</span>' : ''}&nbsp; ${esc(j.name)}</div>
    <div class="job-actions">${actions.join('')}</div>
    <div class="job-meta">${esc(meta)}</div>
    ${custom.length ? `<div class="job-plan">${custom.map((c) => `<b>${esc(c)}</b>`).join(' · ')}</div>` : ''}
    <div class="job-bar"><i style="width:${j.status === 'done' ? 100 : j.progress || 0}%"></i></div>
    ${stats}${j.error ? `<div class="job-error">⚠ ${esc(j.error)}</div>` : ''}${j.warning ? `<div class="job-warning">⚠ ${esc(j.warning)}</div>` : ''}`;
  return el;
}

function renderQueue() {
  const list = orderedJobs();
  $('emptyState').classList.toggle('hidden', list.length > 0);
  $('queueCount').textContent = list.length;
  for (const j of list) $('queueList').appendChild(jobEl(j));
  updateActionBar(); renderScope();
}

function updateActionBar() {
  const list = [...state.jobs.values()];
  const queued = list.filter((j) => j.status === 'queued' || j.status === 'cancelled' || (j.status === 'failed' && j.info)).length;
  const running = list.filter((j) => j.status === 'running'); const done = list.filter((j) => j.status === 'done').length;
  $('btnStart').disabled = state.running || queued === 0 || !state.hardware;
  $('btnStop').classList.toggle('hidden', !state.running); $('btnPause').classList.toggle('hidden', !state.running); $('btnStart').classList.toggle('hidden', state.running);
  $('btnPause').textContent = state.paused ? '▶ Resume' : '❚❚ Pause'; $('btnPause').classList.toggle('pause-on', state.paused);
  const status = $('statusText');
  if (state.running) { const left = list.filter((j) => j.status === 'queued').length; status.innerHTML = `${state.paused ? '<b>Paused</b> ·' : 'Forging'} <b>${running.length}</b> file${running.length === 1 ? '' : 's'} · <b>${left}</b> waiting · <b>${done}</b> done`; }
  else if (!state.hardware) status.textContent = 'Checking what this machine can do…';
  else status.innerHTML = queued ? `<b>${queued}</b> file${queued === 1 ? '' : 's'} ready.` : (done ? `All done — <b>${done}</b> file${done === 1 ? '' : 's'} converted.` : 'Ready. Add files to begin.');
}

async function addJobs(list) { for (const j of list) state.jobs.set(j.id, j); renderQueue(); if (list[0] && state.previewId == null) selectPreview(list[0].id); }

function bindQueue() {
  $('btnAddFiles').addEventListener('click', async () => addJobs(await window.forge.openFiles()));
  $('btnAddFolder').addEventListener('click', async () => addJobs(await window.forge.openFolder()));
  $('btnClear').addEventListener('click', () => window.forge.clearFinished());
  $('queueList').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) { const row = e.target.closest('.job'); if (row) selectPreview(Number(row.dataset.id)); return; }
    const id = Number(b.closest('.job').dataset.id); const j = state.jobs.get(id);
    switch (b.dataset.act) {
      case 'cancel': return window.forge.cancelJob(id);
      case 'remove': if (state.previewId === id) closePreview(); return window.forge.removeJob(id);
      case 'retry': return window.forge.retryJob(id);
      case 'up': return window.forge.moveJob(id, -1);
      case 'down': return window.forge.moveJob(id, 1);
      case 'play': return window.forge.openPath(j.output);
      case 'folder': return window.forge.showInFolder(j.output);
      case 'log': $('logTitle').textContent = j.name; $('logBody').textContent = (j.log || []).join('\n'); $('logModal').classList.remove('hidden'); return;
    }
  });
  $('btnStart').addEventListener('click', async () => { state.running = true; updateActionBar(); await window.forge.start(); });
  $('btnStop').addEventListener('click', () => window.forge.stop());
  $('btnPause').addEventListener('click', async () => { state.paused = await window.forge.pause(!state.paused); updateActionBar(); });
  const dz = $('dropZone'); let depth = 0;
  dz.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; dz.classList.add('dragover'); });
  dz.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  dz.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; dz.classList.remove('dragover'); } });
  dz.addEventListener('drop', async (e) => {
    e.preventDefault(); depth = 0; dz.classList.remove('dragover');
    const paths = [...e.dataTransfer.files].map((f) => window.forge.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    const r = await window.forge.addPaths(paths);
    await addJobs(r.added);
    if (r.subs.length) { const j = curJob(); if (j && j.info) { const rows = currentSubRows(j); for (const p of r.subs) rows.push({ kind: 'external', path: p, lang: guessLang(p), mode: 'keep', default: false, forced: false }); await saveSubs(j, rows); showPreviewTab('subs'); } }
  });
  document.addEventListener('dragover', (e) => e.preventDefault()); document.addEventListener('drop', (e) => e.preventDefault());
}

// ---------- preview ----------
const STRIP_COUNT = 10;
function previewDuration() { const j = curJob(); return j && j.info ? j.info.duration : 0; }

async function selectPreview(id, force = false) {
  const j = state.jobs.get(id); if (!j) return;
  if (state.previewId === id && !force) return;
  const prev = state.previewId; state.previewId = id;
  if (prev != null) { const pe = document.querySelector(`.job[data-id="${prev}"]`); if (pe) pe.classList.remove('selected'); }
  const el = document.querySelector(`.job[data-id="${id}"]`); if (el) el.classList.add('selected');
  $('preview').classList.remove('hidden'); $('previewBadge').textContent = ''; $('previewStrip').innerHTML = ''; hideCompare();
  renderScope(); if (state.scope === 'file') applySettingsToUI();
  if (!j.info) { $('previewImg').removeAttribute('src'); $('previewOverlay').textContent = 'Reading media info…'; $('previewInfo').innerHTML = ''; $('audioRows').innerHTML = ''; $('subsRows').innerHTML = ''; return; }
  $('previewOverlay').textContent = '';
  const dur = j.info.duration || 0;
  state.previewPos = j.trim && j.trim.start ? j.trim.start : Math.min(dur * 0.1, 5);
  $('previewScrub').value = dur ? Math.round(state.previewPos / dur * 1000) : 0;
  renderTrim(); renderFilters(); renderAudioPanel(); renderSubsPanel(); refreshPlan();
  await showFrame(state.previewPos);
  buildStrip(j);
}
function closePreview() {
  const prev = state.previewId; state.previewId = null; state.previewSeq++;
  if (prev != null) { const pe = document.querySelector(`.job[data-id="${prev}"]`); if (pe) pe.classList.remove('selected'); }
  $('preview').classList.add('hidden'); $('previewImg').removeAttribute('src'); $('previewStrip').innerHTML = '';
  state.scope = 'all'; applySettingsToUI();
}
let frameTimer = null;
function scheduleFrame(seconds) { state.previewPos = seconds; $('previewTime').textContent = `${fmtTime(seconds)} / ${fmtTime(previewDuration())}`; clearTimeout(frameTimer); frameTimer = setTimeout(() => showFrame(seconds), 120); }
async function showFrame(seconds) {
  const id = state.previewId; if (id == null) return;
  const seq = ++state.previewSeq; const img = $('previewImg'); img.classList.add('loading'); hideCompare();
  $('previewTime').textContent = `${fmtTime(seconds)} / ${fmtTime(previewDuration())}`;
  try {
    const w = Math.min(960, Math.round($('previewStage').clientWidth * (window.devicePixelRatio || 1)));
    const r = await window.forge.previewFrame(id, seconds, w);
    if (seq !== state.previewSeq || state.previewId !== id) return;
    img.src = r.dataUrl; $('previewOverlay').textContent = '';
    const j = state.jobs.get(id); $('previewBadge').textContent = `${j.info.video.width}×${j.info.video.height} · ${fmtTime(r.seconds)}`;
    const dur = previewDuration(); for (const b of $('previewStrip').children) b.classList.toggle('on', Math.abs(Number(b.dataset.t) - seconds) <= dur / STRIP_COUNT / 2);
  } catch (e) { if (seq === state.previewSeq) $('previewOverlay').textContent = 'Preview unavailable: ' + (e.message || e); }
  finally { if (seq === state.previewSeq) img.classList.remove('loading'); }
}
async function buildStrip(j) {
  const strip = $('previewStrip'); strip.innerHTML = ''; const dur = j.info.duration || 0; if (!dur) return;
  const seq = state.previewSeq;
  for (const t of Array.from({ length: STRIP_COUNT }, (_, i) => dur * (i + 0.5) / STRIP_COUNT)) { const b = document.createElement('button'); b.dataset.t = t; b.title = fmtTime(t); b.addEventListener('click', () => { $('previewScrub').value = Math.round(t / dur * 1000); state.previewPos = t; showFrame(t); }); strip.appendChild(b); }
  for (const b of [...strip.children]) { if (state.previewId !== j.id || seq > state.previewSeq) return; try { const r = await window.forge.previewFrame(j.id, Number(b.dataset.t), 240); if (state.previewId === j.id) b.style.backgroundImage = `url(${r.dataUrl})`; } catch (_) {} }
}
function renderTrimMarks() {
  const j = curJob(); const box = $('trimMarks'); box.innerHTML = ''; if (!j || !j.info || !j.trim) return;
  const d = j.info.duration || 1; const s = (j.trim.start || 0) / d * 100, e = (j.trim.end ? j.trim.end / d : 1) * 100;
  box.innerHTML = `<i style="left:0;width:${s}%"></i><i style="left:${e}%;right:0"></i><b style="left:${s}%"></b><b style="left:${e}%"></b>`;
}
function hideCompare() { $('compare').classList.add('hidden'); }

// Plan summary (size estimate, resolved audio/subs/HDR) from the main process, debounced.
function refreshPlan() {
  clearTimeout(state.planTimer);
  state.planTimer = setTimeout(async () => {
    const j = curJob(); if (!j || !j.info) { state.plan = null; return; }
    try { state.plan = await window.forge.plan(j.id); } catch (_) { state.plan = null; }
    if (curJob() === j) { renderPreviewInfo(); renderAudioPanel(); renderSubsPanel(); renderFilters(); }
  }, 150);
}
function renderPreviewInfo() {
  const j = curJob(); const box = $('previewInfo'); if (!j || !j.info) { box.innerHTML = ''; return; }
  const s = effective(j), v = j.info.video, p = state.plan;
  let outW = v.width, outH = v.height;
  if (j.crop && s.cropMode !== 'off' && s.videoCodec !== 'copy') { outW = j.crop.w; outH = j.crop.h; }
  if ([90, 270].includes(Number(s.rotate)) && s.videoCodec !== 'copy') [outW, outH] = [outH, outW];
  const cap = { 2160: 2160, 1440: 1440, 1080: 1080, 720: 720, 576: 576, 480: 480, 360: 360 }[s.resolution];
  if (s.videoCodec !== 'copy' && cap && outH > cap) { outW = Math.round(outW * cap / outH / 2) * 2; outH = cap; }
  const outFps = s.videoCodec === 'copy' || s.fps === 'source' ? v.fps : Number(s.fps);
  const vcodec = s.videoCodec === 'copy' ? (v.codec || '').toUpperCase() : { h264: 'H.264', hevc: 'H.265', av1: 'AV1', vp9: 'VP9', mpeg2: 'MPEG-2' }[s.videoCodec];
  const audio = p ? p.audio : []; const subs = p ? p.subs : { keep: [], burn: null };
  const acodec = !audio.length ? 'no audio' : audio.map((t) => `${t.codec === 'copy' ? (t.srcCodec || '').toUpperCase() : t.codec.toUpperCase()} ${chLabel(t.outChannels)}`).join(' + ');
  const hdr = p && p.hdr && p.hdr.isHDR ? (p.hdr.tonemapped ? ' · HDR → SDR' : ' · HDR kept') : (v.hdr ? ' · HDR' : '');
  const dur = p ? p.duration : j.info.duration;
  box.innerHTML = `
    <span><b>${esc(j.name)}</b></span>
    <span>${v.width}×${v.height} ${(v.codec || '').toUpperCase()} ${v.fps} fps <span class="arrow">→</span> <b>${outW}×${outH} ${esc(vcodec)} ${outFps} fps${p && p.twoPass ? ' · 2-pass' : ''}</b>${hdr}</span>
    <span>${j.info.audio.length} audio <span class="arrow">→</span> <b>${esc(acodec)}</b></span>
    <span>${j.info.subtitles} subs <span class="arrow">→</span> <b>${subs.keep.length} kept${subs.burn ? ', 1 burned in' : ''}</b></span>
    <span>${esc(j.info.formatName || '')} <span class="arrow">→</span> <b>${s.container.toUpperCase()}</b></span>
    <span class="est">${fmtTime(dur)}${j.trim ? ' (trimmed)' : ''} · est. size <b>${p && p.estimate ? '~' + fmtBytes(p.estimate) : '—'}</b>${p && p.error ? ` · <span style="color:var(--danger)">${esc(p.error)}</span>` : ''}</span>`;
}

function bindPreview() {
  const scrub = $('previewScrub');
  scrub.addEventListener('input', () => scheduleFrame(previewDuration() * Number(scrub.value) / 1000));
  const step = (d) => { const dur = previewDuration(); const t = Math.max(0, Math.min(dur, state.previewPos + d)); scrub.value = dur ? Math.round(t / dur * 1000) : 0; state.previewPos = t; showFrame(t); };
  $('previewPrev').addEventListener('click', () => step(-10)); $('previewNext').addEventListener('click', () => step(10));
  $('previewClose').addEventListener('click', closePreview);
  $('previewStage').addEventListener('wheel', (e) => { e.preventDefault(); step(e.deltaY > 0 ? 5 : -5); }, { passive: false });
  for (const b of document.querySelectorAll('.preview-tabs button[data-tab]')) b.addEventListener('click', () => showPreviewTab(b.dataset.tab));
  let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.previewId != null && $('compare').classList.contains('hidden')) showFrame(state.previewPos); }, 250); });
  // live preview encode
  $('btnLivePreview').addEventListener('click', async () => {
    const j = curJob(); if (!j || !j.info) return;
    const box = $('liveResult'); box.classList.remove('hidden'); box.innerHTML = `<span>Encoding 5 s at ${fmtTime(state.previewPos)} with the current settings…</span><div class="bar"><i id="liveBar" style="width:0"></i></div>`;
    $('btnLivePreview').disabled = true;
    try {
      const r = await window.forge.encodePreview(j.id, state.previewPos, 5);
      if (curJob() !== j) return;
      $('compareSrc').src = r.source; $('compareEnc').src = r.encoded; $('compare').classList.remove('hidden');
      const ratio = j.info.size ? Math.round(r.estimate / j.info.size * 100) : null;
      box.innerHTML = `<span>Encoded <b>${r.clipSeconds.toFixed(1)} s</b> → <b>${fmtBytes(r.clipSize)}</b></span><span>Projected full output <b>~${fmtBytes(r.estimate)}</b>${ratio ? ` (${ratio}% of source)` : ''}</span><button class="btn ghost tiny" id="liveOpen">Play clip</button><button class="btn ghost tiny" id="liveClose">Back to source</button>`;
      $('liveOpen').addEventListener('click', () => window.forge.openClip(r.clipPath));
      $('liveClose').addEventListener('click', () => { hideCompare(); box.classList.add('hidden'); });
    } catch (e) { box.innerHTML = `<span style="color:var(--danger)">Preview encode failed: ${esc(e.message || e)}</span>`; }
    finally { $('btnLivePreview').disabled = false; }
  });
  window.forge.onEncodeProgress(({ fraction }) => { const b = $('liveBar'); if (b) b.style.width = Math.round(fraction * 100) + '%'; });
}
function showPreviewTab(tab) {
  for (const b of document.querySelectorAll('.preview-tabs button[data-tab]')) b.classList.toggle('on', b.dataset.tab === tab);
  for (const p of document.querySelectorAll('.tabpane')) p.classList.toggle('hidden', p.dataset.pane !== tab);
  if (tab === 'audio') renderAudioPanel(); if (tab === 'subs') renderSubsPanel(); if (tab === 'trim') renderTrim(); if (tab === 'filters') renderFilters();
}

// ---------- trim ----------
function renderTrim() {
  const j = curJob(); if (!j || !j.info) return;
  const t = j.trim || {};
  $('trimStart').value = t.start ? fmtTimeMs(t.start) : ''; $('trimEnd').value = t.end ? fmtTimeMs(t.end) : '';
  const len = (t.end || j.info.duration) - (t.start || 0);
  $('trimLen').textContent = j.trim ? `→ ${fmtTime(len)} of ${fmtTime(j.info.duration)}` : `whole file · ${fmtTime(j.info.duration)}`;
  const ch = $('chapterList'); ch.innerHTML = '';
  for (const c of j.info.chapters || []) { const b = document.createElement('button'); b.textContent = `${c.index + 1}. ${c.title} (${fmtTime(c.start)})`; const inRange = j.trim && c.start >= (j.trim.start || 0) - 0.5 && c.end <= (j.trim.end || j.info.duration) + 0.5; b.classList.toggle('in', !!inRange);
    b.addEventListener('click', async (e) => { const cur = j.trim || null; const trim = e.shiftKey && cur ? { start: Math.min(cur.start || 0, c.start), end: Math.max(cur.end || 0, c.end) } : { start: c.start, end: c.end }; await saveTrim(j, trim); }); ch.appendChild(b); }
  renderTrimMarks();
}
async function saveTrim(j, trim) {
  if (trim) { const d = j.info.duration; trim = { start: Math.max(0, Math.min(trim.start || 0, d)), end: trim.end ? Math.max(0, Math.min(trim.end, d)) : null }; if (trim.end && trim.end <= trim.start) trim.end = null; if (!trim.start && !trim.end) trim = null; }
  j.trim = trim; await window.forge.updateJob(j.id, { trim }); jobEl(j); renderTrim(); refreshPlan();
}
function bindTrim() {
  const commit = async () => { const j = curJob(); if (!j || !j.info) return; const s = parseTime($('trimStart').value) || 0; const e = parseTime($('trimEnd').value); await saveTrim(j, { start: s, end: e }); };
  for (const id of ['trimStart', 'trimEnd']) { $(id).addEventListener('change', commit); $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); }); }
  $('trimSetStart').addEventListener('click', async () => { const j = curJob(); if (j) await saveTrim(j, { start: state.previewPos, end: (j.trim || {}).end || null }); });
  $('trimSetEnd').addEventListener('click', async () => { const j = curJob(); if (j) await saveTrim(j, { start: (j.trim || {}).start || 0, end: state.previewPos }); });
  $('trimClear').addEventListener('click', async () => { const j = curJob(); if (j) await saveTrim(j, null); });
}

// ---------- filters tab ----------
function renderFilters() {
  const j = curJob(); if (!j || !j.info) return;
  const c = j.crop; const v = j.info.video;
  $('cropW').value = c ? c.w : v.width; $('cropH').value = c ? c.h : v.height; $('cropX').value = c ? c.x : 0; $('cropY').value = c ? c.y : 0;
  const off = effective(j).cropMode === 'off';
  $('cropStatus').innerHTML = !c ? 'Not cropped' : `Crop <b>${c.w}×${c.h}</b> at ${c.x},${c.y}${off ? ' <span style="color:var(--amber)">— Crop is Off in Output settings</span>' : ''}`;
  const s = effective(j); const p = state.plan;
  const facts = [['Scan type', v.interlaced ? `Interlaced (${v.fieldOrder})` : 'Progressive', v.interlaced], ['Deinterlace', s.videoCodec === 'copy' ? 'n/a (copy)' : s.deinterlace === 'on' || (s.deinterlace === 'auto' && v.interlaced) ? 'Yes (bwdif)' : 'No', false],
    ['Dynamic range', v.hdr ? `${v.hdrKind} · ${v.bitDepth}-bit` : `SDR · ${v.bitDepth}-bit`, v.hdr], ['HDR handling', p && p.hdr && p.hdr.isHDR ? (p.hdr.tonemapped ? 'Tone-map to SDR' : 'Preserve (10-bit)') : '—', false],
    ['Pixel format', v.pixFmt || '—', false], ['Denoise', s.denoise === 'off' ? 'Off' : s.denoise, false], ['Rotate / flip', `${s.rotate || 0}°${s.flipH ? ' · H-flip' : ''}${s.flipV ? ' · V-flip' : ''}`, false]];
  $('filterFacts').innerHTML = facts.map(([k, val, warn]) => `<dt>${k}</dt><dd class="${warn ? 'warn' : ''}">${esc(val)}</dd>`).join('');
}
function bindFilters() {
  $('cropDetect').addEventListener('click', async () => {
    const j = curJob(); if (!j || !j.info) return; $('cropStatus').textContent = 'Analysing frames…'; $('cropDetect').disabled = true;
    try { const c = await window.forge.detectCrop(j.id); j.crop = c && !c.none ? c : null; if (c && c.none) $('cropStatus').textContent = 'No black bars found'; renderFilters(); jobEl(j); refreshPlan();
      if (j.crop && effective(j).cropMode === 'off') { await commitSettings({ cropMode: 'auto' }); applySettingsToUI(); renderFilters(); } }
    catch (e) { $('cropStatus').textContent = 'Detection failed: ' + e.message; } finally { $('cropDetect').disabled = false; }
  });
  const manual = async () => { const j = curJob(); if (!j || !j.info) return; const v = j.info.video; const c = { w: Number($('cropW').value), h: Number($('cropH').value), x: Number($('cropX').value), y: Number($('cropY').value) };
    if (!(c.w > 0 && c.h > 0) || c.w + c.x > v.width || c.h + c.y > v.height) return; j.crop = (c.w === v.width && c.h === v.height && !c.x && !c.y) ? null : c; await window.forge.updateJob(j.id, { crop: j.crop }); jobEl(j); renderFilters(); refreshPlan(); };
  for (const id of ['cropW', 'cropH', 'cropX', 'cropY']) $(id).addEventListener('change', manual);
  $('cropClear').addEventListener('click', async () => { const j = curJob(); if (!j) return; j.crop = null; await window.forge.updateJob(j.id, { crop: null }); jobEl(j); renderFilters(); refreshPlan(); });
}

// ---------- audio tracks ----------
const AUDIO_CODECS = [['aac', 'AAC'], ['ac3', 'AC-3 (Dolby)'], ['eac3', 'E-AC-3'], ['mp3', 'MP3'], ['opus', 'Opus'], ['flac', 'FLAC'], ['copy', 'Passthrough (copy)']];
const MIXDOWNS = [['auto', 'Auto'], ['source', 'Same as source'], ['mono', 'Mono'], ['stereo', 'Stereo'], ['5.1', '5.1 channels'], ['7.1', '7.1 channels']];
const BITRATES = [0, 64, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768];
const CODEC_MAX_CH = { aac: 8, ac3: 6, eac3: 6, mp3: 2, opus: 8, flac: 8 }; const MIX_CH = { mono: 1, stereo: 2, '5.1': 6, '7.1': 8 };
const chLabel = (n) => n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`;
const LANG = { eng: 'English', spa: 'Spanish', fre: 'French', fra: 'French', ger: 'German', deu: 'German', ita: 'Italian', por: 'Portuguese', jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese', rus: 'Russian', hin: 'Hindi', ara: 'Arabic', dut: 'Dutch', nld: 'Dutch', swe: 'Swedish', pol: 'Polish', tur: 'Turkish', und: 'Unknown' };
const LANG_CODES = { en: 'eng', es: 'spa', fr: 'fre', de: 'ger', it: 'ita', pt: 'por', ja: 'jpn', ko: 'kor', zh: 'chi', ru: 'rus', hi: 'hin', ar: 'ara', nl: 'dut', sv: 'swe', pl: 'pol', tr: 'tur' };
const guessLang = (p) => { const m = p.toLowerCase().match(/[._-]([a-z]{2,3})\.(srt|ass|ssa|vtt|sub)$/); if (!m) return ''; return LANG[m[1]] ? m[1] : (LANG_CODES[m[1]] || ''); };
const sourceLabel = (a) => `${a.index + 1} ${LANG[a.lang] || a.lang || 'Unknown'}${a.title ? ` “${a.title}”` : ''} (${(a.codec || '').toUpperCase()}, ${chLabel(a.channels || 2)}${a.bitrate ? `, ${Math.round(a.bitrate / 1000)} kbps` : ''})`;
function defaultBitrate(codec, ch) { const c = Math.max(1, ch || 2); switch (codec) { case 'aac': return c <= 1 ? 96 : c <= 2 ? 160 : c <= 6 ? 384 : 512; case 'opus': return c <= 1 ? 64 : c <= 2 ? 128 : c <= 6 ? 320 : 450; case 'mp3': return c <= 1 ? 128 : 192; case 'ac3': return c <= 2 ? 192 : 640; case 'eac3': return c <= 2 ? 224 : 768; default: return 0; } }
function audioPlan(j) {
  if (!j || !j.info || !j.info.audio.length) return [];
  const s = effective(j); const container = state.containers[s.container] || { audio: [] };
  let tracks;
  if (Array.isArray(j.audioTracks)) tracks = j.audioTracks.filter((t) => j.info.audio[t.source]);
  else { if (s.audioCodec === 'none') return []; tracks = (s.audioSelection === 'all' ? j.info.audio.map((_, i) => i) : [0]).map((i) => ({ source: i, codec: s.audioCodec, bitrate: s.audioBitrate, mixdown: s.audioMixdown })); }
  return tracks.map((t) => {
    const src = j.info.audio[t.source]; const srcCh = src.channels || 2;
    let codec = t.codec; if (!container.audio.includes(codec)) codec = container.audio.find((c) => c !== 'none' && c !== 'copy') || 'aac';
    let mix = t.mixdown || 'auto'; if (mix === 'auto') mix = ['aac', 'opus', 'mp3'].includes(codec) ? 'stereo' : 'source';
    const outCh = codec === 'copy' ? srcCh : Math.min(mix === 'source' ? srcCh : (MIX_CH[mix] || srcCh), srcCh, CODEC_MAX_CH[codec] || 8);
    return { source: t.source, codec, outCh, bitrate: codec === 'copy' || codec === 'flac' ? 0 : (Number(t.bitrate) || defaultBitrate(codec, outCh)), mixdown: t.mixdown || 'auto', requested: t, srcCh, codecChanged: codec !== t.codec, capped: codec !== 'copy' && mix !== 'source' && (MIX_CH[mix] || srcCh) > outCh };
  });
}
function currentTracks(j) { if (Array.isArray(j.audioTracks)) return j.audioTracks.map((t) => ({ ...t })); return audioPlan(j).map((t) => ({ source: t.source, codec: t.requested.codec, bitrate: t.requested.bitrate || 0, mixdown: t.requested.mixdown || 'auto' })); }
async function saveTracks(j, tracks) { j.audioTracks = tracks; const u = await window.forge.setAudioTracks(j.id, tracks); if (u) { state.jobs.set(u.id, u); jobEl(u); } renderAudioPanel(); refreshPlan(); }
function renderAudioPanel() {
  const j = curJob(); const rows = $('audioRows'); rows.innerHTML = '';
  if (!j || !j.info) { $('audioTabCount').textContent = ''; return; }
  const custom = Array.isArray(j.audioTracks); const plan = audioPlan(j); const s = effective(j);
  $('audioTabCount').textContent = plan.length ? String(plan.length) : '';
  $('audioMode').innerHTML = !j.info.audio.length ? 'This file has no audio.' : custom ? `<b>Custom</b> tracks for this file · ${j.info.audio.length} source track${j.info.audio.length === 1 ? '' : 's'}` : `Using <b>defaults</b> (${s.audioSelection === 'all' ? 'all tracks' : 'first track'} → ${s.audioCodec === 'none' ? 'no audio' : s.audioCodec.toUpperCase()}). Edit a row to customise this file.`;
  $('audioEmpty').classList.toggle('hidden', plan.length > 0 || !j.info.audio.length);
  $('audioAdd').disabled = $('audioAddAll').disabled = !j.info.audio.length; $('audioReset').disabled = !custom;
  const container = state.containers[s.container] || { audio: [] }; const tracks = currentTracks(j);
  const sel = (opts, val, cls = '') => `<select class="select ${cls}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(val) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  plan.forEach((p, i) => {
    const t = tracks[i]; const src = j.info.audio[p.source];
    const tr = document.createElement('tr'); tr.className = 'track'; tr.dataset.i = i;
    const noBr = p.codec === 'copy' || p.codec === 'flac';
    tr.innerHTML = `<td class="src">${sel(j.info.audio.map((a) => [a.index, sourceLabel(a)]), p.source, 'f-source')}</td><td>${sel(AUDIO_CODECS.filter(([v]) => container.audio.includes(v)), p.codec, 'f-codec')}</td>
      <td>${noBr ? '<span class="muted">—</span>' : sel(BITRATES.map((b) => [b, b ? `${b} kbps` : `Auto (${defaultBitrate(p.codec, p.outCh)})`]), t.bitrate || 0, 'f-bitrate')}</td>
      <td>${p.codec === 'copy' ? `<span class="muted">${chLabel(p.srcCh)}</span>` : sel(MIXDOWNS.filter(([v]) => v === 'auto' || v === 'source' || MIX_CH[v] <= (src.channels || 2)), t.mixdown || 'auto', 'f-mixdown')}</td>
      <td class="rm"><button title="Remove this track">✕</button></td>`;
    rows.appendChild(tr);
    const notes = [];
    if (p.codecChanged) notes.push(`${t.codec.toUpperCase()} isn't supported in ${s.container.toUpperCase()} — ${p.codec.toUpperCase()} will be used.`);
    if (p.capped) notes.push(`Source has ${chLabel(p.srcCh)}; output will be ${chLabel(p.outCh)} (no upmixing).`);
    if (notes.length) { const nr = document.createElement('tr'); nr.innerHTML = `<td colspan="5" class="note">${notes.map(esc).join(' ')}</td>`; rows.appendChild(nr); }
  });
}
function bindAudio() {
  $('audioRows').addEventListener('change', async (e) => {
    const tr = e.target.closest('tr.track'); const j = curJob(); if (!tr || !j) return;
    const tracks = currentTracks(j); const t = tracks[Number(tr.dataset.i)]; if (!t) return; const el = e.target;
    if (el.classList.contains('f-source')) t.source = Number(el.value); else if (el.classList.contains('f-codec')) { t.codec = el.value; t.bitrate = 0; } else if (el.classList.contains('f-bitrate')) t.bitrate = Number(el.value); else if (el.classList.contains('f-mixdown')) t.mixdown = el.value;
    await saveTracks(j, tracks);
  });
  $('audioRows').addEventListener('click', async (e) => { const b = e.target.closest('.rm button'); const j = curJob(); if (!b || !j) return; const tracks = currentTracks(j); tracks.splice(Number(b.closest('tr').dataset.i), 1); await saveTracks(j, tracks); });
  $('audioAdd').addEventListener('click', async () => {
    const j = curJob(); if (!j || !j.info.audio.length) return; const tracks = currentTracks(j); const last = tracks[tracks.length - 1]; const s = effective(j);
    const src = j.info.audio[last ? last.source : 0];
    tracks.push(last && (src.channels || 2) > 2 && last.codec !== 'copy' && last.codec !== 'ac3' ? { source: last.source, codec: 'ac3', bitrate: 640, mixdown: '5.1' } : { source: last ? Math.min(last.source + 1, j.info.audio.length - 1) : 0, codec: s.audioCodec === 'none' ? 'aac' : s.audioCodec, bitrate: s.audioBitrate || 0, mixdown: s.audioMixdown || 'auto' });
    await saveTracks(j, tracks);
  });
  $('audioAddAll').addEventListener('click', async () => { const j = curJob(); if (!j) return; const s = effective(j); const codec = s.audioCodec === 'none' ? 'aac' : s.audioCodec; await saveTracks(j, j.info.audio.map((a) => ({ source: a.index, codec, bitrate: s.audioBitrate || 0, mixdown: s.audioMixdown || 'auto' }))); });
  $('audioReset').addEventListener('click', async () => { const j = curJob(); if (j) await saveTracks(j, null); });
}

// ---------- subtitles ----------
function currentSubRows(j) {
  if (Array.isArray(j.subtitleTracks)) return j.subtitleTracks.map((r) => ({ ...r }));
  const s = effective(j); const src = j.info.subtitleTracks || [];
  if (s.subtitles === 'drop') return [];
  return (s.subtitles === 'first' ? src.slice(0, 1) : src).map((t) => ({ kind: 'internal', index: t.index, mode: 'keep', default: t.isDefault, forced: t.isForced }));
}
async function saveSubs(j, rows) { j.subtitleTracks = rows; await window.forge.updateJob(j.id, { subtitleTracks: rows }); jobEl(j); renderSubsPanel(); refreshPlan(); }
function renderSubsPanel() {
  const j = curJob(); const rows = $('subsRows'); rows.innerHTML = ''; if (!j || !j.info) { $('subsTabCount').textContent = ''; return; }
  const s = effective(j); const custom = Array.isArray(j.subtitleTracks); const list = currentSubRows(j); const container = state.containers[s.container] || {};
  const kept = state.plan ? state.plan.subs.keep.length + (state.plan.subs.burn ? 1 : 0) : list.length;
  $('subsTabCount').textContent = kept ? String(kept) : '';
  $('subsMode').innerHTML = custom ? `<b>Custom</b> subtitles for this file · ${j.info.subtitles} in source` : `Using <b>defaults</b> (${{ keep: 'keep all', first: 'first track', drop: 'drop' }[s.subtitles]}). Edit a row to customise this file.`;
  $('subsEmpty').classList.toggle('hidden', list.length > 0); $('subsReset').disabled = !custom; $('subsAddAll').disabled = !j.info.subtitles;
  const canBurn = s.videoCodec !== 'copy';
  const hint = [];
  if (!container.subs) hint.push(`${s.container.toUpperCase()} cannot carry subtitle tracks — only burn-in is possible.`);
  else if (container.subs !== 'copy') hint.push(`${s.container.toUpperCase()} carries text subtitles only (SRT/ASS/VTT); bitmap tracks (PGS, VobSub) must be burned in or dropped.`);
  if (!canBurn) hint.push('Burn-in needs the video to be re-encoded (video codec is set to Copy).');
  $('subsHint').textContent = hint.join(' ');
  list.forEach((r, i) => {
    const t = r.kind === 'internal' ? (j.info.subtitleTracks || [])[r.index] : null;
    if (r.kind === 'internal' && !t) return;
    const label = r.kind === 'internal' ? `${t.index + 1} ${LANG[t.lang] || t.lang || 'Unknown'}${t.title ? ` “${t.title}”` : ''} (${t.isText ? 'text · ' : 'bitmap · '}${(t.codec || '').toUpperCase()})` : `📄 ${r.path.split(/[\\/]/).pop()}${r.lang ? ` (${LANG[r.lang] || r.lang})` : ''}`;
    const dropped = r.mode === 'keep' && (!container.subs || (container.subs !== 'copy' && t && !t.isText));
    const tr = document.createElement('tr'); tr.className = 'track'; tr.dataset.i = i;
    tr.innerHTML = `<td class="src" title="${esc(r.kind === 'external' ? r.path : '')}">${esc(label)}</td>
      <td><select class="select f-mode"><option value="keep"${r.mode !== 'burn' ? ' selected' : ''}>Keep as track</option><option value="burn"${r.mode === 'burn' ? ' selected' : ''}${canBurn ? '' : ' disabled'}>Burn into picture</option></select></td>
      <td><input type="radio" name="subDefault" class="f-default"${r.default && r.mode !== 'burn' ? ' checked' : ''}${r.mode === 'burn' ? ' disabled' : ''}></td>
      <td><input type="checkbox" class="f-forced"${r.forced ? ' checked' : ''}${r.mode === 'burn' ? ' disabled' : ''}></td>
      <td class="rm"><button title="Remove">✕</button></td>`;
    rows.appendChild(tr);
    if (dropped) { const nr = document.createElement('tr'); nr.innerHTML = `<td colspan="5" class="note">This track can't be stored in ${esc(s.container.toUpperCase())} and will be dropped — switch it to "Burn into picture" or use MKV.</td>`; rows.appendChild(nr); }
  });
}
function bindSubs() {
  $('subsRows').addEventListener('change', async (e) => {
    const tr = e.target.closest('tr.track'); const j = curJob(); if (!tr || !j) return; const rows = currentSubRows(j); const r = rows[Number(tr.dataset.i)]; if (!r) return; const el = e.target;
    if (el.classList.contains('f-mode')) { r.mode = el.value; if (r.mode === 'burn') { for (const o of rows) if (o !== r && o.mode === 'burn') o.mode = 'keep'; r.default = false; } }
    else if (el.classList.contains('f-default')) { for (const o of rows) o.default = false; r.default = el.checked; } else if (el.classList.contains('f-forced')) r.forced = el.checked;
    await saveSubs(j, rows);
  });
  $('subsRows').addEventListener('click', async (e) => { const b = e.target.closest('.rm button'); const j = curJob(); if (!b || !j) return; const rows = currentSubRows(j); rows.splice(Number(b.closest('tr').dataset.i), 1); await saveSubs(j, rows); });
  $('subsAddExternal').addEventListener('click', async () => { const j = curJob(); if (!j) return; const p = await window.forge.pickSubtitle(); if (!p) return; const rows = currentSubRows(j); rows.push({ kind: 'external', path: p, lang: guessLang(p), mode: 'keep', default: !rows.some((r) => r.default), forced: false }); await saveSubs(j, rows); });
  $('subsAddAll').addEventListener('click', async () => { const j = curJob(); if (!j) return; await saveSubs(j, (j.info.subtitleTracks || []).map((t) => ({ kind: 'internal', index: t.index, mode: 'keep', default: t.isDefault, forced: t.isForced }))); });
  $('subsReset').addEventListener('click', async () => { const j = curJob(); if (j) await saveSubs(j, null); });
}

// ---------- history ----------
function renderHistory() {
  const box = $('historyBody'); const h = state.history || [];
  box.innerHTML = h.length ? '' : '<p class="muted">Nothing converted yet.</p>';
  for (const e of h) {
    const row = document.createElement('div'); row.className = 'history-item';
    const when = new Date(e.at).toLocaleString();
    row.innerHTML = `<div class="n">${esc(e.name)}</div><div class="a"><button class="btn ghost tiny" data-a="open">Play</button><button class="btn ghost tiny" data-a="folder">Folder</button><button class="btn ghost tiny" data-a="rerun" title="Add the source file again with these settings">Re-run</button></div>
      <div class="m">${when} · ${esc((e.settings || {}).container || '').toUpperCase()} ${esc((e.settings || {}).videoCodec || '')} · ${esc(e.encoderId || 'copy')} · ${fmtBytes(e.inputSize)} → ${fmtBytes(e.outputSize)} · ${fmtTime(e.elapsed)}</div>${e.warning ? `<div class="w">⚠ ${esc(e.warning)}</div>` : ''}`;
    row.querySelector('[data-a=open]').addEventListener('click', () => window.forge.openPath(e.output));
    row.querySelector('[data-a=folder]').addEventListener('click', () => window.forge.showInFolder(e.output));
    row.querySelector('[data-a=rerun]').addEventListener('click', async () => {
      const r = await window.forge.addPaths([e.input]); if (!r.added.length) return alert('The source file is no longer where it was, or is already queued.');
      const patch = Object.fromEntries(PRESET_KEYS.filter((k) => e.settings && e.settings[k] !== undefined).map((k) => [k, e.settings[k]]));
      await window.forge.updateJob(r.added[0].id, { overrides: patch, audioTracks: e.settings.audioTracks || null, subtitleTracks: e.settings.subtitleTracks || null, trim: e.settings.trim || null, crop: e.settings.crop || null });
      r.added[0].overrides = patch; await addJobs(r.added); $('historyModal').classList.add('hidden');
    });
    box.appendChild(row);
  }
}

// ---------- modals, shortcuts, boot ----------
function bindModals() {
  $('hwChip').addEventListener('click', () => { renderHardwareModal(); $('hwModal').classList.remove('hidden'); });
  $('hwClose').addEventListener('click', () => $('hwModal').classList.add('hidden')); $('hwRescan').addEventListener('click', detectHardware);
  $('logClose').addEventListener('click', () => $('logModal').classList.add('hidden'));
  $('btnHistory').addEventListener('click', () => { renderHistory(); $('historyModal').classList.remove('hidden'); });
  $('historyClose').addEventListener('click', () => $('historyModal').classList.add('hidden'));
  $('historyClear').addEventListener('click', async () => { if (confirm('Clear the conversion history?')) await window.forge.clearHistory(); });
  for (const m of document.querySelectorAll('.modal')) m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
  $('powerCancel').addEventListener('click', async () => { await window.forge.cancelPower(); $('powerPending').classList.add('hidden'); });
  $('updateClose').addEventListener('click', () => $('updateBanner').classList.add('hidden'));
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
    if (e.key === 'Escape') { for (const m of document.querySelectorAll('.modal')) m.classList.add('hidden'); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); (e.shiftKey ? $('btnAddFolder') : $('btnAddFiles')).click(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); if (!$('btnStart').disabled && !state.running) $('btnStart').click(); else if (state.running) $('btnPause').click(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') { e.preventDefault(); $('btnHistory').click(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); $('presetSave').click(); return; }
    if (typing || state.previewId == null) return;
    if (e.key === 'Delete') { const j = curJob(); if (j && j.status !== 'running') { closePreview(); window.forge.removeJob(j.id); } }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 60 : 5); const dur = previewDuration(); const t = Math.max(0, Math.min(dur, state.previewPos + d)); $('previewScrub').value = dur ? Math.round(t / dur * 1000) : 0; state.previewPos = t; showFrame(t); }
    else if (e.key === 'i' || e.key === 'I') { const j = curJob(); if (j) saveTrim(j, { start: state.previewPos, end: (j.trim || {}).end || null }); }
    else if (e.key === 'o' || e.key === 'O') { const j = curJob(); if (j) saveTrim(j, { start: (j.trim || {}).start || 0, end: state.previewPos }); }
  });
}

(async function boot() {
  const init = await window.forge.init();
  Object.assign(state, { settings: init.settings, containers: init.containers, hardware: init.hardware, cpuCount: init.cpuCount, version: init.version, isStore: init.isStore, paused: init.paused, running: init.running, history: init.history || [] });
  for (const j of init.jobs) { state.jobs.set(j.id, j); state.order.push(j.id); }
  bindSettings(); bindQueue(); bindModals(); bindPreview(); bindTrim(); bindFilters(); bindAudio(); bindSubs();
  applySettingsToUI(); renderQueue(); renderHardwareChip();
  window.forge.onJobUpdate((j) => { const old = state.jobs.get(j.id); const wasReady = !!(old && old.info); state.jobs.set(j.id, j); if (!state.order.includes(j.id)) state.order.push(j.id); jobEl(j); $('emptyState').classList.add('hidden'); $('queueCount').textContent = state.jobs.size; updateActionBar();
    if (state.previewId === j.id) { if (!wasReady && j.info) selectPreview(j.id, true); else { renderPreviewInfo(); renderAudioPanel(); renderSubsPanel(); } } });
  window.forge.onJobRemoved((id) => { if (state.previewId === id) closePreview(); state.jobs.delete(id); state.order = state.order.filter((x) => x !== id); const el = document.querySelector(`.job[data-id="${id}"]`); if (el) el.remove(); renderQueue(); });
  window.forge.onQueueAdded((jobs) => addJobs(jobs));
  window.forge.onQueueReorder((order) => { state.order = order; renderQueue(); });
  window.forge.onQueueIdle(() => { state.running = false; state.paused = false; updateActionBar(); });
  window.forge.onQueueStarted(() => { state.running = true; updateActionBar(); });
  window.forge.onQueuePaused((flag) => { state.paused = flag; updateActionBar(); });
  window.forge.onQueueRestored((n) => { $('statusText').innerHTML = `Restored <b>${n}</b> file${n === 1 ? '' : 's'} from your last session.`; });
  window.forge.onHistory((h) => { state.history = h; if (!$('historyModal').classList.contains('hidden')) renderHistory(); });
  window.forge.onPowerPending((a) => { $('powerText').textContent = `The PC will ${a === 'shutdown' ? 'shut down in 60 s' : a + ' in 20 s'}…`; $('powerPending').classList.remove('hidden'); });
  window.forge.onHardwareProgress((msg) => { if (!state.hardware) $('hwText').textContent = msg; });
  if (!state.hardware) detectHardware();
  window.forge.checkUpdate().then((u) => { if (u) { $('updateText').textContent = `Media Forge ${u.version} is available`; $('updateOpen').onclick = () => window.forge.openExternal(u.url); $('updateBanner').classList.remove('hidden'); } }).catch(() => {});
})();
