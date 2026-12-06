'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, powerSaveBlocker, Notification, net, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const hardware = require('./hardware');
const { JobQueue, ffprobe } = require('./jobs');
const { CONTAINERS, buildPlan, effectiveSpec, estimateSize, resolveAudioTracks, resolveSubtitles, EXT_SUB_RE } = require('./encoder-args');
const preview = require('./preview');
const tools = require('./tools');

const VIDEO_EXT = ['mkv', 'mp4', 'avi', 'mpg', 'mpeg', 'mov', 'wmv', 'ts', 'm2ts', 'mts', 'webm', 'flv', 'm4v', 'vob', '3gp', 'ogv', 'divx', 'asf', 'mxf', 'm2v'];
const IS_STORE = !!process.windowsStore;

const DEFAULT_SETTINGS = {
  container: 'mp4', videoCodec: 'h264', encoder: 'auto', hwDecode: true, speed: 'balanced',
  qualityMode: 'quality', quality: 22, bitrateKbps: 6000, resolution: 'source', fps: 'source',
  audioSelection: 'first', audioCodec: 'aac', audioBitrate: 0, audioMixdown: 'auto', audioNormalize: false,
  subtitles: 'keep', stripMetadata: true,
  deinterlace: 'auto', denoise: 'off', rotate: 0, flipH: false, flipV: false, cropMode: 'off',
  hdrMode: 'preserve', twoPass: false, hwBFrames: 'auto', hwLookahead: 0, hwAQ: true, swTune: 'none',
  outputMode: 'custom', outputDir: '', suffix: '', concurrency: 1, lowPriority: true, verifyOutput: true,
  afterQueue: 'none', openFolderWhenDone: false, notify: true, sourceAction: 'none', sourceMoveDir: '',
  watchEnabled: false, watchDir: '', watchAutoStart: true,
  theme: 'dark', customPresets: [], checkUpdates: true,
};

let win = null;
let settings = { ...DEFAULT_SETTINGS };
const queue = new JobQueue();
const watcher = new tools.WatchFolder((files) => { queue.add(files).then((added) => { if (added.length && settings.watchAutoStart) { queue.start(settings); send('queue:started'); } }); });
let blockerId = null;
let previewEncodeSeq = 0;

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch (_) {}
  if (!settings.outputDir) settings.outputDir = path.join(app.getPath('videos'), 'Media Forge');
}
function saveSettings() { try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (_) {} }
function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }
function jobView(j) { const { probe, ...rest } = j; return rest; }

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 1000, minHeight: 660,
    backgroundColor: settings.theme === 'light' ? '#eef2f8' : '#07101f',
    title: 'Media Forge',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon-256.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => {
    if (queue.running.size && !win.forceClose) {
      const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep converting', 'Quit anyway'], defaultId: 0, cancelId: 0, title: 'Media Forge', message: 'A conversion is still running. Quit anyway?' });
      if (r === 0) { e.preventDefault(); return; }
    }
  });
}

function collectFiles(paths) {
  const out = [];
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) for (const f of fs.readdirSync(p)) { const fp = path.join(p, f); try { if (fs.statSync(fp).isFile() && VIDEO_EXT.includes(path.extname(f).slice(1).toLowerCase())) out.push(fp); } catch (_) {} }
      else if (VIDEO_EXT.includes(path.extname(p).slice(1).toLowerCase())) out.push(p);
    } catch (_) {}
  }
  return out;
}

function applyWatch() { if (settings.watchEnabled && settings.watchDir) watcher.start(settings.watchDir, VIDEO_EXT); else watcher.stop(); }

function notify(title, body) {
  if (!settings.notify || !Notification.isSupported()) return;
  try { new Notification({ title, body, icon: path.join(__dirname, '..', '..', 'assets', 'icon-128.png'), silent: false }).show(); } catch (_) {}
}

// Plan summary for the renderer (size estimate, resolved tracks, HDR info) — no process spawned.
function planSummary(id) {
  const j = queue.jobs.get(id); if (!j || !j.info) return null;
  const hw = hardware.getCached() || { hwaccels: [], best: {} };
  const spec = effectiveSpec(settings, j);
  spec.encoderId = spec.videoCodec === 'copy' ? null : (spec.encoder === 'auto' || !spec.encoder ? hw.best[spec.videoCodec] : spec.encoder);
  let plan = null, error = null;
  try { plan = buildPlan(spec, j.probe, { hwaccels: hw.hwaccels }); } catch (e) { error = e.message; }
  return {
    id, error, spec: Object.fromEntries(Object.entries(spec).filter(([k]) => k !== 'input')),
    audio: plan ? plan.audioTracks : resolveAudioTracks(spec, j.probe), subs: plan ? plan.subs : resolveSubtitles(spec, j.probe),
    hdr: plan ? plan.hdr : null, twoPass: plan ? plan.twoPass : false, duration: plan ? plan.duration : j.info.duration,
    estimate: plan ? estimateSize(spec, j.probe, plan.audioTracks) : null, output: plan ? plan.output : null, command: plan ? plan.passes[plan.passes.length - 1].join(' ') : null,
  };
}

// ---------- IPC ----------
ipcMain.handle('app:init', () => ({
  settings, jobs: queue.list().map(jobView), hardware: hardware.getCached(), containers: CONTAINERS,
  version: app.getVersion(), cpuCount: os.cpus().length, isStore: IS_STORE, paused: queue.paused, running: queue.active, history: queue.history, platform: process.platform,
}));
ipcMain.handle('hardware:detect', async () => { const info = await hardware.detect((msg) => send('hardware:progress', msg)); send('hardware:ready', info); return info; });
ipcMain.handle('settings:update', (_e, patch) => {
  const before = settings; settings = { ...settings, ...patch }; saveSettings();
  if (patch.watchEnabled !== undefined || patch.watchDir !== undefined) applyWatch();
  if (patch.theme && patch.theme !== before.theme) nativeTheme.themeSource = patch.theme;
  return settings;
});
ipcMain.handle('settings:reset', () => { const keep = { outputDir: settings.outputDir, customPresets: settings.customPresets, theme: settings.theme }; settings = { ...DEFAULT_SETTINGS, ...keep }; saveSettings(); applyWatch(); return settings; });

ipcMain.handle('dialog:openFiles', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Video files', extensions: VIDEO_EXT }, { name: 'All files', extensions: ['*'] }] }); return r.canceled ? [] : (await queue.add(collectFiles(r.filePaths))).map(jobView); });
ipcMain.handle('dialog:openFolder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] }); return r.canceled ? [] : (await queue.add(collectFiles(r.filePaths))).map(jobView); });
ipcMain.handle('dialog:pickDir', async (_e, { title, defaultPath }) => { const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'], defaultPath: defaultPath || settings.outputDir }); return r.canceled ? null : r.filePaths[0]; });
ipcMain.handle('dialog:outputDir', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.outputDir }); if (r.canceled) return null; settings.outputDir = r.filePaths[0]; saveSettings(); return settings.outputDir; });
ipcMain.handle('dialog:pickSubtitle', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Subtitle files', extensions: ['srt', 'ass', 'ssa', 'vtt'] }] }); return r.canceled ? null : r.filePaths[0]; });

ipcMain.handle('queue:addPaths', async (_e, paths) => {
  const files = collectFiles(paths);
  const added = (await queue.add(files)).map(jobView);
  // Dropped subtitle files attach to the selected/only job.
  const subs = paths.filter((p) => EXT_SUB_RE.test(p));
  return { added, subs };
});
ipcMain.handle('queue:update', (_e, { id, patch }) => { const j = queue.update(id, patch); return j ? jobView(j) : null; });
ipcMain.handle('queue:setAudio', (_e, { id, tracks }) => { const j = queue.setAudioTracks(id, tracks); return j ? jobView(j) : null; });
ipcMain.handle('queue:remove', (_e, id) => { const j = queue.jobs.get(id); if (j) preview.forget(j.input); queue.remove(id); });
ipcMain.handle('queue:cancel', (_e, id) => queue.cancel(id));
ipcMain.handle('queue:retry', (_e, id) => queue.retry(id));
ipcMain.handle('queue:move', (_e, { id, dir }) => queue.move(id, dir));
ipcMain.handle('queue:clearFinished', () => queue.clearFinished());
ipcMain.handle('queue:start', () => { queue.start(settings); if (blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension'); return true; });
ipcMain.handle('queue:stop', () => queue.stop());
ipcMain.handle('queue:pause', (_e, flag) => { queue.setPaused(!!flag); return queue.paused; });
ipcMain.handle('queue:plan', (_e, id) => planSummary(id));
ipcMain.handle('history:clear', () => queue.clearHistory());

ipcMain.handle('preview:frame', async (_e, { id, seconds, maxWidth }) => {
  const j = queue.jobs.get(id); if (!j || !j.info) throw new Error('File not ready');
  const dur = j.info.duration || 0; const t = Math.max(0, Math.min(dur > 1 ? dur - 0.5 : 0, Number(seconds) || 0));
  return { id, seconds: t, dataUrl: await preview.extractFrame(j.input, t, maxWidth || 640) };
});
ipcMain.handle('preview:detectCrop', async (_e, id) => {
  const j = queue.jobs.get(id); if (!j || !j.info) throw new Error('File not ready');
  const c = await tools.detectCrop(j.input, j.info.duration, j.info.video.width, j.info.video.height);
  queue.update(id, { crop: c && !c.none ? c : null });
  return c;
});
// Encode a short clip with the real settings, then return a frame from it + the extrapolated size.
ipcMain.handle('preview:encode', async (_e, { id, start, seconds }) => {
  const j = queue.jobs.get(id); if (!j || !j.info) throw new Error('File not ready');
  const seq = ++previewEncodeSeq;
  const { plan, spec } = queue.settings ? queue.planFor(j) : (queue.settings = settings, queue.planFor(j));
  const ext = CONTAINERS[spec.container].ext;
  const out = path.join(tools.tempDir(), `preview-${id}-${Date.now()}.${ext}`);
  const len = Math.min(Number(seconds) || 5, Math.max(1, j.info.duration - start));
  const r = await tools.encodePreview(plan.passes[plan.passes.length - 1], out, start, len, (f) => { if (seq === previewEncodeSeq) send('preview:encodeProgress', { id, fraction: f }); });
  const frame = await preview.extractFrame(out, Math.min(len / 2, 2), 960);
  const source = await preview.extractFrame(j.input, start + Math.min(len / 2, 2), 960);
  const totalDur = plan.duration || j.info.duration;
  const estimate = Math.round(r.size / len * totalDur);
  setTimeout(() => { try { fs.unlinkSync(out); } catch (_) {} }, 10 * 60 * 1000);
  return { id, clipPath: out, clipSize: r.size, clipSeconds: len, estimate, encoded: frame, source, command: r.args.join(' ') };
});
ipcMain.handle('preview:openClip', (_e, p) => shell.openPath(p));

// Presets import/export
ipcMain.handle('presets:export', async (_e, presets) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), 'media-forge-presets.json'), filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return false; fs.writeFileSync(r.filePath, JSON.stringify({ app: 'media-forge', version: app.getVersion(), presets }, null, 2)); return true;
});
ipcMain.handle('presets:import', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return null;
  try { const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')); const list = Array.isArray(data) ? data : data.presets; return Array.isArray(list) ? list.filter((p) => p && p.name && p.settings) : null; } catch (_) { return null; }
});

ipcMain.handle('shell:openPath', (_e, p) => { try { if (p === settings.outputDir) fs.mkdirSync(p, { recursive: true }); } catch (_) {} return shell.openPath(p); });
ipcMain.handle('shell:showInFolder', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:openExternal', (_e, u) => shell.openExternal(u));
ipcMain.handle('power:cancel', () => tools.cancelShutdown());

// Update check (non-Store builds): GitHub releases, silent on any failure.
ipcMain.handle('app:checkUpdate', async () => {
  if (IS_STORE || !settings.checkUpdates) return null;
  try {
    const res = await net.fetch('https://api.github.com/repos/Zignon/MediaForge/releases/latest', { headers: { 'User-Agent': 'MediaForge' } });
    if (!res.ok) return null;
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    const cur = app.getVersion();
    const newer = latest.split('.').map(Number).some((n, i) => n > (Number(cur.split('.')[i]) || 0) && latest.split('.').slice(0, i).every((m, k) => m === Number(cur.split('.')[k])));
    return newer ? { version: latest, url: rel.html_url } : null;
  } catch (_) { return null; }
});

// ---------- queue events ----------
queue.on('update', (j) => send('job:update', jobView(j)));
queue.on('removed', (id) => send('job:removed', id));
queue.on('reorder', (order) => send('queue:reorder', order));
queue.on('added', (jobs) => send('queue:added', jobs.map(jobView)));
queue.on('paused', (flag) => send('queue:paused', flag));
queue.on('history', (h) => send('history:update', h));
queue.on('trash', (p) => shell.trashItem(p).catch(() => {}));
queue.on('finished', (j) => {
  if (j.status === 'done') notify('Media Forge — finished', `${j.name}${j.warning ? ' (check output)' : ''}`);
  else if (j.status === 'failed') notify('Media Forge — failed', `${j.name}: ${j.error || 'unknown error'}`);
});
queue.on('idle', () => {
  if (blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
  send('queue:idle');
  const done = queue.list().filter((j) => j.status === 'done').length;
  notify('Media Forge — queue finished', `${done} file${done === 1 ? '' : 's'} converted.`);
  if (settings.openFolderWhenDone && settings.outputMode !== 'source') shell.openPath(settings.outputDir);
  if (['sleep', 'hibernate', 'shutdown'].includes(settings.afterQueue)) { send('power:pending', settings.afterQueue); setTimeout(() => tools.powerAction(settings.afterQueue), settings.afterQueue === 'shutdown' ? 0 : 20000); }
});

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId(IS_STORE ? 'SenseiLemon.MediaForgeVideoConverter' : 'com.mediaforge.app');
  loadSettings();
  nativeTheme.themeSource = settings.theme === 'light' ? 'light' : 'dark';
  queue.attachStorage(app.getPath('userData'));
  createWindow();
  applyWatch();
  win.webContents.once('did-finish-load', async () => {
    const argPaths = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('--') && fs.existsSync(a));
    const restored = await queue.restoreQueue();
    if (restored) send('queue:restored', restored);
    if (argPaths.length) queue.add(collectFiles(argPaths));
  });
});
app.on('second-instance', (_e, argv) => {
  const argPaths = argv.slice(1).filter((a) => !a.startsWith('--') && fs.existsSync(a));
  if (argPaths.length) queue.add(collectFiles(argPaths));
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});
if (!app.requestSingleInstanceLock()) app.quit();
app.on('window-all-closed', () => { queue.stop(); watcher.stop(); app.quit(); });
