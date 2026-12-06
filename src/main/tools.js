'use strict';
// Helpers used by the main process: black-bar detection, short preview
// encodes, watch-folder monitoring, and post-queue power actions.
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getBinaries } = require('./binaries');

// ---- crop detection: sample cropdetect at several points, take the most common result ----
function detectCrop(file, duration, width, height) {
  const { ffmpeg } = getBinaries();
  const points = duration > 60 ? [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => duration * f) : [Math.min(5, duration / 2)];
  const runs = points.map((t) => new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-nostdin', '-ss', t.toFixed(2), '-i', file, '-t', '2', '-vf', 'format=yuv420p,cropdetect=limit=24:round=2:reset=0', '-an', '-sn', '-f', 'null', '-'],
      { timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (_err, _o, stderr) => {
        const m = [...String(stderr).matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].pop();
        resolve(m ? { w: +m[1], h: +m[2], x: +m[3], y: +m[4] } : null);
      });
  }));
  return Promise.all(runs).then((rs) => {
    const valid = rs.filter(Boolean);
    if (!valid.length) return null;
    // Use the largest area seen (safest: never crops real picture that appears in some scenes).
    const best = valid.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
    if (best.w >= width - 2 && best.h >= height - 2) return { w: width, h: height, x: 0, y: 0, none: true };
    return best;
  });
}

// ---- live preview: encode `seconds` of the source at `start` with the real plan, return output path + size ----
function encodePreview(planArgs, outPath, start, seconds, onProgress) {
  const { ffmpeg } = getBinaries();
  // planArgs is the full single-pass command; rewrite -ss/-t and the output path.
  const args = [...planArgs];
  const outIdx = args.length - 1; args[outIdx] = outPath;
  const iIdx = args.indexOf('-i');
  const ssIdx = args.indexOf('-ss');
  if (ssIdx >= 0 && ssIdx < iIdx) { args[ssIdx + 1] = start.toFixed(3); } else args.splice(iIdx, 0, '-ss', start.toFixed(3));
  const tIdx = args.indexOf('-t');
  if (tIdx >= 0) args[tIdx + 1] = seconds.toFixed(3); else args.splice(args.lastIndexOf('-i') + 2, 0, '-t', seconds.toFixed(3));
  // two-pass markers are not used for previews
  for (const k of ['-pass', '-passlogfile']) { const i = args.indexOf(k); if (i >= 0) args.splice(i, 2); }
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true });
    let err = '', buf = '';
    p.stdout.on('data', (d) => { buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop(); for (const l of lines) if (l.startsWith('out_time_us=')) onProgress && onProgress(Math.min(1, Number(l.slice(12)) / 1e6 / seconds)); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(e));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim().split(/\r?\n/).pop() || `exit ${code}`));
      let size = 0; try { size = fs.statSync(outPath).size; } catch (_) {}
      resolve({ path: outPath, size, args });
    });
  });
}

// ---- watch folder ----
class WatchFolder {
  constructor(onFiles) { this.onFiles = onFiles; this.dir = null; this.timer = null; this.seen = new Map(); this.exts = []; }
  start(dir, exts) {
    this.stop();
    if (!dir || !fs.existsSync(dir)) return false;
    this.dir = dir; this.exts = exts;
    for (const f of this.listVideos()) this.seen.set(f, { size: -1, stable: true }); // pre-existing files are ignored
    this.timer = setInterval(() => this.scan(), 4000);
    return true;
  }
  stop() { clearInterval(this.timer); this.timer = null; this.dir = null; this.seen.clear(); }
  listVideos() {
    try { return fs.readdirSync(this.dir).filter((f) => this.exts.includes(path.extname(f).slice(1).toLowerCase())).map((f) => path.join(this.dir, f)); } catch (_) { return []; }
  }
  scan() {
    const ready = [];
    for (const f of this.listVideos()) {
      let size; try { size = fs.statSync(f).size; } catch (_) { continue; }
      const prev = this.seen.get(f);
      if (!prev) { this.seen.set(f, { size, stable: false, ticks: 0 }); continue; }
      if (prev.stable) continue;
      if (prev.size === size) { prev.ticks++; if (prev.ticks >= 2) { prev.stable = true; ready.push(f); } } // unchanged for ~8 s → finished copying
      else { prev.size = size; prev.ticks = 0; }
    }
    for (const f of [...this.seen.keys()]) if (!fs.existsSync(f)) this.seen.delete(f);
    if (ready.length) this.onFiles(ready);
  }
}

// ---- power actions after the queue finishes ----
function powerAction(action) {
  const win = process.platform === 'win32';
  const cmds = {
    shutdown: win ? ['shutdown', ['/s', '/t', '60', '/c', 'Media Forge finished converting. Shutting down in 60 seconds.']] : ['shutdown', ['-h', '+1']],
    hibernate: win ? ['shutdown', ['/h']] : ['systemctl', ['hibernate']],
    sleep: win ? ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']] : ['systemctl', ['suspend']],
  };
  const c = cmds[action]; if (!c) return;
  try { spawn(c[0], c[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (_) {}
}
function cancelShutdown() { if (process.platform === 'win32') { try { spawn('shutdown', ['/a'], { windowsHide: true }).unref(); } catch (_) {} } }

function tempDir() { const d = path.join(os.tmpdir(), 'media-forge-preview'); fs.mkdirSync(d, { recursive: true }); return d; }

module.exports = { detectCrop, encodePreview, WatchFolder, powerAction, cancelShutdown, tempDir };
