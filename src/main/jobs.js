'use strict';
// Job queue: probes inputs, runs FFmpeg (one or two passes) with the configured
// concurrency, parses -progress output, pauses/resumes, verifies output,
// records history, and persists the queue so it survives a restart.
const { spawn, execFile, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { getBinaries } = require('./binaries');
const { buildPlan, effectiveSpec, outputPath } = require('./encoder-args');
const hardware = require('./hardware');

function ffprobe(file) {
  const { ffprobe: bin } = getBinaries();
  return new Promise((resolve, reject) => {
    execFile(bin, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file],
      { timeout: 30000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || err.message).trim() || 'ffprobe failed'));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error('Could not read media info')); }
      });
  });
}

function summarize(probe) {
  const v = (probe.streams || []).find((s) => s.codec_type === 'video') || {};
  const a = (probe.streams || []).filter((s) => s.codec_type === 'audio');
  const s = (probe.streams || []).filter((s) => s.codec_type === 'subtitle');
  const fr = v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate.split('/') : null;
  const fps = fr ? (Number(fr[0]) / Number(fr[1] || 1)) : 0;
  const trc = v.color_transfer || '';
  return {
    duration: Number(probe.format && probe.format.duration) || 0,
    size: Number(probe.format && probe.format.size) || 0,
    formatName: probe.format && probe.format.format_long_name,
    video: { codec: v.codec_name, width: v.width, height: v.height, fps: Math.round(fps * 100) / 100, pixFmt: v.pix_fmt, bitrate: Number(v.bit_rate || (probe.format || {}).bit_rate) || 0,
      fieldOrder: v.field_order || 'unknown', interlaced: !!(v.field_order && !['progressive', 'unknown'].includes(v.field_order)),
      hdr: trc === 'smpte2084' || trc === 'arib-std-b67' || v.color_primaries === 'bt2020', hdrKind: trc === 'smpte2084' ? 'HDR10/PQ' : trc === 'arib-std-b67' ? 'HLG' : (v.color_primaries === 'bt2020' ? 'BT.2020' : ''), bitDepth: /10le|p10|12le|p12/.test(v.pix_fmt || '') ? 10 : 8 },
    audio: a.map((t, i) => ({ index: i, codec: t.codec_name, codecLong: t.codec_long_name, channels: t.channels, layout: t.channel_layout,
      sampleRate: Number(t.sample_rate) || 0, bitrate: Number(t.bit_rate) || 0, lang: t.tags && t.tags.language, title: t.tags && t.tags.title,
      isDefault: !!(t.disposition && t.disposition.default) })),
    subtitles: s.length,
    subtitleTracks: s.map((t, i) => ({ index: i, codec: t.codec_name, lang: t.tags && t.tags.language, title: t.tags && t.tags.title,
      isText: ['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'].includes(t.codec_name), isDefault: !!(t.disposition && t.disposition.default), isForced: !!(t.disposition && t.disposition.forced) })),
    chapters: (probe.chapters || []).map((c, i) => ({ index: i, start: Number(c.start_time) || 0, end: Number(c.end_time) || 0, title: (c.tags && c.tags.title) || `Chapter ${i + 1}` })),
  };
}

// ---- process suspension (pause) ----
function suspend(pid, resume) {
  if (process.platform !== 'win32') { try { process.kill(pid, resume ? 'SIGCONT' : 'SIGSTOP'); } catch (_) {} return; }
  const fn = resume ? 'NtResumeProcess' : 'NtSuspendProcess';
  const ps = `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class P{[DllImport("ntdll.dll")]public static extern int ${fn}(IntPtr h);[DllImport("kernel32.dll")]public static extern IntPtr OpenProcess(uint a,bool i,int p);[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);}' -ErrorAction SilentlyContinue; $h=[P]::OpenProcess(0x0800,$false,${pid}); [void][P]::${fn}($h); [void][P]::CloseHandle($h)`;
  try { execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true, stdio: 'ignore' }); } catch (_) {}
}

class JobQueue extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.order = [];
    this.running = new Map(); // id -> child
    this.concurrency = 1;
    this.active = false;
    this.paused = false;
    this.nextId = 1;
    this.history = [];
    this.historyFile = null;
    this.queueFile = null;
    this._saveTimer = null;
  }

  // ---------- persistence ----------
  attachStorage(dir) {
    this.historyFile = path.join(dir, 'history.json');
    this.queueFile = path.join(dir, 'queue.json');
    try { this.history = JSON.parse(fs.readFileSync(this.historyFile, 'utf8')); } catch (_) { this.history = []; }
  }
  saveQueue() {
    if (!this.queueFile) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      const data = this.list().filter((j) => j.status !== 'done').map((j) => ({ input: j.input, overrides: j.overrides || null, audioTracks: j.audioTracks || null, subtitleTracks: j.subtitleTracks || null, trim: j.trim || null, crop: j.crop || null }));
      try { fs.writeFileSync(this.queueFile, JSON.stringify(data)); } catch (_) {}
    }, 400);
  }
  async restoreQueue() {
    let data = [];
    try { data = JSON.parse(fs.readFileSync(this.queueFile, 'utf8')); } catch (_) { return 0; }
    const existing = data.filter((d) => d && d.input && fs.existsSync(d.input));
    const extras = Object.fromEntries(existing.map((d) => [d.input, { overrides: d.overrides || null, audioTracks: d.audioTracks || null, subtitleTracks: d.subtitleTracks || null, trim: d.trim || null, crop: d.crop || null }]));
    const added = await this.add(existing.map((d) => d.input), { silent: true, extras });
    return added.length;
  }
  addHistory(entry) {
    this.history.unshift(entry);
    if (this.history.length > 500) this.history.length = 500;
    try { fs.writeFileSync(this.historyFile, JSON.stringify(this.history)); } catch (_) {}
    this.emit('history', this.history);
  }
  clearHistory() { this.history = []; try { fs.writeFileSync(this.historyFile, '[]'); } catch (_) {} this.emit('history', this.history); }

  list() { return this.order.map((id) => this.jobs.get(id)); }

  async add(files, { silent = false, extras = {} } = {}) {
    const added = [];
    for (const file of files) {
      if ([...this.jobs.values()].some((j) => j.input === file)) continue;
      const id = this.nextId++;
      const job = { id, input: file, name: path.basename(file), status: 'probing', progress: 0, info: null, error: null, log: [], overrides: null, audioTracks: null, subtitleTracks: null, trim: null, crop: null, addedAt: Date.now(), ...(extras[file] || {}) };
      this.jobs.set(id, job); this.order.push(id); added.push(job);
      this.emit('update', job);
      await ffprobe(file).then((probe) => {
        job.probe = probe; job.info = summarize(probe);
        if (!job.info.video.codec) { job.status = 'failed'; job.error = 'No video stream found'; }
        else job.status = 'queued';
        this.emit('update', job);
      }).catch((e) => { job.status = 'failed'; job.error = e.message; this.emit('update', job); });
    }
    this.saveQueue();
    if (!silent && added.length) this.emit('added', added);
    return added;
  }

  update(id, patch) {
    const j = this.jobs.get(id); if (!j) return null;
    for (const k of ['overrides', 'audioTracks', 'subtitleTracks', 'trim', 'crop']) if (k in patch) j[k] = patch[k];
    this.emit('update', j); this.saveQueue();
    return j;
  }
  setAudioTracks(id, tracks) { return this.update(id, { audioTracks: Array.isArray(tracks) ? tracks : null }); }

  retry(id) { const j = this.jobs.get(id); if (j && j.info && ['failed', 'cancelled', 'done'].includes(j.status)) { j.status = 'queued'; j.error = null; j.warning = null; j.progress = 0; this.emit('update', j); } }
  move(id, dir) {
    const i = this.order.indexOf(id); const k = i + dir;
    if (i < 0 || k < 0 || k >= this.order.length) return;
    [this.order[i], this.order[k]] = [this.order[k], this.order[i]];
    this.emit('reorder', this.order); this.saveQueue();
  }

  remove(id) {
    this.cancel(id);
    this.jobs.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.emit('removed', id); this.saveQueue();
  }
  clearFinished() { for (const id of [...this.order]) { const j = this.jobs.get(id); if (['done', 'failed', 'cancelled'].includes(j.status)) this.remove(id); } }

  cancel(id) {
    const p = this.running.get(id);
    const j = this.jobs.get(id);
    if (p) { p.cancelled = true; if (this.paused) suspend(p.pid, true); try { p.stdin.write('q'); } catch (_) {} setTimeout(() => { try { p.kill(); } catch (_) {} }, 1500); }
    else if (j && j.status === 'queued') { j.status = 'cancelled'; this.emit('update', j); }
  }

  start(settings) {
    this.settings = settings;
    this.concurrency = Math.max(1, Number(settings.concurrency) || 1);
    this.active = true;
    if (this.paused) this.setPaused(false);
    for (const j of this.jobs.values()) if (j.status === 'cancelled' || (j.status === 'failed' && j.info)) { j.status = 'queued'; j.error = null; j.progress = 0; this.emit('update', j); }
    this.pump();
  }
  stop() {
    this.active = false;
    if (this.paused) this.setPaused(false);
    for (const id of this.running.keys()) this.cancel(id);
    for (const j of this.jobs.values()) if (j.status === 'queued') { j.status = 'cancelled'; this.emit('update', j); }
  }
  setPaused(flag) {
    if (this.paused === flag) return;
    this.paused = flag;
    for (const [id, p] of this.running) { suspend(p.pid, !flag); const j = this.jobs.get(id); if (j) { j.paused = flag; if (flag) j.pausedAt = Date.now(); else if (j.pausedAt) { j.pausedMs = (j.pausedMs || 0) + (Date.now() - j.pausedAt); j.pausedAt = null; } this.emit('update', j); } }
    this.emit('paused', flag);
    if (!flag) this.pump();
  }

  pump() {
    if (!this.active || this.paused) return;
    while (this.running.size < this.concurrency) {
      const next = this.list().find((j) => j.status === 'queued');
      if (!next) break;
      this.runJob(next);
    }
    if (this.running.size === 0 && !this.list().some((j) => j.status === 'queued')) { this.active = false; this.emit('idle'); }
  }

  planFor(job, { softwareDecode = false } = {}) {
    const s = this.settings;
    const hw = hardware.getCached() || { hwaccels: [], best: {} };
    const spec = effectiveSpec(s, job);
    const encoderId = spec.videoCodec === 'copy' ? null : (spec.encoder === 'auto' || !spec.encoder ? hw.best[spec.videoCodec] : spec.encoder);
    if (spec.videoCodec !== 'copy' && !encoderId) throw new Error(`No working encoder for ${spec.videoCodec.toUpperCase()}`);
    spec.encoderId = encoderId;
    return { spec, plan: buildPlan(spec, job.probe, { hwaccels: hw.hwaccels, softwareDecode }) };
  }

  runJob(job, softwareDecode = false) {
    let spec, plan;
    try { ({ spec, plan } = this.planFor(job, { softwareDecode })); }
    catch (e) { job.status = 'failed'; job.error = e.message; this.emit('update', job); this.pump(); return; }
    const s = this.settings;
    job.encoderId = spec.encoderId; job.output = plan.output; job.plan = { twoPass: plan.twoPass, duration: plan.duration, audio: plan.audioTracks.length, subs: plan.subs.keep.length, burn: !!plan.subs.burn, hdr: plan.hdr };
    job.status = 'running'; job.progress = 0; job.stats = {}; job.startedAt = Date.now(); job.pausedMs = 0; job.warning = null;
    job.log = [];
    this.emit('update', job);
    fs.mkdirSync(path.dirname(job.output), { recursive: true });

    const { ffmpeg } = getBinaries();
    const duration = plan.duration || job.info.duration || 0;
    const nPasses = plan.passes.length;
    const runPass = (k) => {
      const args = plan.passes[k];
      job.pass = nPasses > 1 ? k + 1 : 0;
      job.log.push(`${nPasses > 1 ? `[pass ${k + 1}/${nPasses}] ` : ''}ffmpeg ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
      const p = spawn(ffmpeg, args, { windowsHide: true });
      this.running.set(job.id, p);
      try { if (s.lowPriority !== false) os.setPriority(p.pid, process.platform === 'win32' ? os.constants.priority.PRIORITY_BELOW_NORMAL : 10); } catch (_) {}
      if (this.paused) suspend(p.pid, false);
      let stderr = '', buf = '', lastEmit = 0, lastProgressAt = Date.now();
      const watchdog = setInterval(() => { if (this.paused) { lastProgressAt = Date.now(); return; } if (Date.now() - lastProgressAt > 10 * 60 * 1000) { stderr += '\nMedia Forge: encoder made no progress for 10 minutes and was stopped.'; try { p.kill('SIGKILL'); } catch (_) {} } }, 15000);
      p.on('close', () => clearInterval(watchdog));
      p.stdout.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/); buf = lines.pop();
        const kv = {};
        for (const l of lines) { const i = l.indexOf('='); if (i > 0) kv[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
        if (kv.out_time_us || kv.out_time_ms) {
          lastProgressAt = Date.now();
          const secs = Number(kv.out_time_us || kv.out_time_ms) / 1e6;
          const passFrac = duration ? Math.min(1, secs / duration) : 0;
          job.progress = Math.min(99.9, ((k + passFrac) / nPasses) * 100);
          const elapsed = (Date.now() - job.startedAt - (job.pausedMs || 0)) / 1000;
          const speed = parseFloat(kv.speed) || 0;
          const remainingThisPass = speed > 0 && duration ? Math.max(0, (duration - secs) / speed) : null;
          const eta = remainingThisPass == null ? null : remainingThisPass + (nPasses - 1 - k) * (duration / (speed || 1));
          job.stats = { fps: parseFloat(kv.fps) || 0, speed, bitrate: kv.bitrate, size: Number(kv.total_size) || 0, frame: Number(kv.frame) || 0, eta, elapsed, outTime: secs };
          if (Date.now() - lastEmit > 250) { lastEmit = Date.now(); this.emit('update', job); }
        }
      });
      p.stderr.on('data', (d) => { const t = d.toString(); stderr += t; for (const l of t.split(/\r?\n/)) if (l.trim()) job.log.push(l.trim()); if (job.log.length > 400) job.log.splice(0, job.log.length - 400); });
      p.on('error', (e) => finish(p, k, -1, e.message));
      p.on('close', (code) => finish(p, k, code, stderr));
    };

    const cleanupPasslog = () => { if (plan.passlog) for (const f of [plan.passlog + '-0.log', plan.passlog + '-0.log.mbtree', plan.passlog + '-0.log.temp', plan.passlog + '-0.log.mbtree.temp']) { try { fs.unlinkSync(f); } catch (_) {} } };

    const finish = async (p, k, code, err) => {
      this.running.delete(job.id);
      if (p.cancelled) { job.status = 'cancelled'; job.error = null; try { fs.unlinkSync(job.output); } catch (_) {} cleanupPasslog(); }
      else if (code === 0 && k < nPasses - 1) { runPass(k + 1); return; }
      else if (code === 0) {
        cleanupPasslog();
        job.status = 'done'; job.progress = 100; job.pass = 0;
        job.stats = { ...job.stats, elapsed: (Date.now() - job.startedAt - (job.pausedMs || 0)) / 1000, eta: 0 };
        try { job.outputSize = fs.statSync(job.output).size; } catch (_) {}
        if (s.verifyOutput !== false) job.warning = await this.verify(job, plan);
        this.addHistory({ at: Date.now(), input: job.input, name: job.name, output: job.output, inputSize: job.info.size, outputSize: job.outputSize || 0, elapsed: job.stats.elapsed, encoderId: job.encoderId,
          settings: Object.fromEntries(Object.entries(spec).filter(([key]) => !['input', 'encoderId', 'outputDir', 'probe'].includes(key))), warning: job.warning || null });
        this.postProcessSource(job);
      }
      else if (!softwareDecode && s.hwDecode && spec.videoCodec !== 'copy') {
        job.log.push('--- Hardware decode failed; retrying with software decoding ---');
        this.emit('update', job); cleanupPasslog();
        return this.runJob(job, true);
      } else {
        job.status = 'failed'; cleanupPasslog();
        const lines = String(err).trim().split(/\r?\n/).filter(Boolean);
        job.error = lines.slice(-2).join(' ') || `FFmpeg exited with code ${code}`;
        try { fs.unlinkSync(job.output); } catch (_) {}
      }
      this.emit('update', job); this.saveQueue();
      this.emit('finished', job);
      this.pump();
    };
    runPass(0);
  }

  // Confirms the finished file is coherent: readable, right duration, expected stream counts.
  async verify(job, plan) {
    try {
      const probe = await ffprobe(job.output);
      const problems = [];
      const dur = Number(probe.format && probe.format.duration) || 0;
      const want = plan.duration || job.info.duration;
      if (want && Math.abs(dur - want) > Math.max(2, want * 0.02)) problems.push(`duration ${dur.toFixed(1)}s vs expected ${want.toFixed(1)}s`);
      if (!(probe.streams || []).some((st) => st.codec_type === 'video')) problems.push('no video stream');
      const a = (probe.streams || []).filter((st) => st.codec_type === 'audio').length;
      if (a !== plan.audioTracks.length) problems.push(`${a} audio track${a === 1 ? '' : 's'} (expected ${plan.audioTracks.length})`);
      if (!job.outputSize || job.outputSize < 1024) problems.push('file is empty');
      return problems.length ? 'Output check: ' + problems.join('; ') : null;
    } catch (e) { return 'Output check failed: ' + e.message; }
  }

  postProcessSource(job) {
    const s = this.settings; if (!s || job.warning) return;
    try {
      if (s.sourceAction === 'move' && s.sourceMoveDir) { fs.mkdirSync(s.sourceMoveDir, { recursive: true }); const dest = path.join(s.sourceMoveDir, path.basename(job.input)); if (path.resolve(dest) !== path.resolve(job.input)) fs.renameSync(job.input, dest); job.sourceMoved = dest; }
      else if (s.sourceAction === 'delete') { this.emit('trash', job.input); }
    } catch (e) { job.warning = `Source not moved: ${e.message}`; this.emit('update', job); }
  }
}

module.exports = { JobQueue, ffprobe, summarize };
