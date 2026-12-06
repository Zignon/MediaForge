'use strict';
// Translates a Media Forge job into FFmpeg command lines.
//
// A "spec" is the global settings merged with the job's per-file overrides
// (see effectiveSpec). buildPlan() returns one or two ffmpeg invocations
// (two-pass encodes run twice); buildArgs() is the single-pass shortcut.
const path = require('path');

const CONTAINERS = {
  mp4:  { ext: 'mp4',  video: ['h264', 'hevc', 'av1', 'mpeg2', 'copy'], audio: ['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'copy', 'none'], subs: 'mov_text' },
  mkv:  { ext: 'mkv',  video: ['h264', 'hevc', 'av1', 'vp9', 'mpeg2', 'copy'], audio: ['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'copy', 'none'], subs: 'copy' },
  mov:  { ext: 'mov',  video: ['h264', 'hevc', 'av1', 'copy'], audio: ['aac', 'ac3', 'mp3', 'copy', 'none'], subs: 'mov_text' },
  webm: { ext: 'webm', video: ['vp9', 'av1', 'copy'], audio: ['opus', 'none', 'copy'], subs: 'webvtt' },
  avi:  { ext: 'avi',  video: ['h264', 'mpeg2', 'copy'], audio: ['mp3', 'ac3', 'aac', 'copy', 'none'], subs: null },
  ts:   { ext: 'ts',   video: ['h264', 'hevc', 'mpeg2', 'copy'], audio: ['aac', 'ac3', 'mp3', 'copy', 'none'], subs: null },
};

const RESOLUTIONS = { source: null, '2160': 2160, '1440': 1440, '1080': 1080, '720': 720, '576': 576, '480': 480, '360': 360 };

const SPEED = {
  libx264:   { fast: ['-preset', 'veryfast'], balanced: ['-preset', 'medium'], quality: ['-preset', 'slow'] },
  libx265:   { fast: ['-preset', 'veryfast'], balanced: ['-preset', 'medium'], quality: ['-preset', 'slow'] },
  libsvtav1: { fast: ['-preset', '10'], balanced: ['-preset', '8'], quality: ['-preset', '5'] },
  'libaom-av1': { fast: ['-cpu-used', '8', '-row-mt', '1'], balanced: ['-cpu-used', '6', '-row-mt', '1'], quality: ['-cpu-used', '4', '-row-mt', '1'] },
  'libvpx-vp9': { fast: ['-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1'], balanced: ['-deadline', 'good', '-cpu-used', '2', '-row-mt', '1'], quality: ['-deadline', 'good', '-cpu-used', '0', '-row-mt', '1'] },
  nvenc:     { fast: ['-preset', 'p2', '-tune', 'hq'], balanced: ['-preset', 'p4', '-tune', 'hq'], quality: ['-preset', 'p6', '-tune', 'hq', '-multipass', 'qres'] },
  qsv:       { fast: ['-preset', 'veryfast'], balanced: ['-preset', 'medium'], quality: ['-preset', 'veryslow'] },
  amf:       { fast: ['-quality', 'speed'], balanced: ['-quality', 'balanced'], quality: ['-quality', 'quality'] },
  mpeg2video: { fast: [], balanced: [], quality: [] },
};

function encoderFamily(id) {
  if (!id) return null;
  if (id.endsWith('_nvenc')) return 'nvenc';
  if (id.endsWith('_qsv')) return 'qsv';
  if (id.endsWith('_amf')) return 'amf';
  return id;
}
const isHardware = (id) => ['nvenc', 'qsv', 'amf'].includes(encoderFamily(id));
const isSoftware = (id) => id && !isHardware(id);

function qualityArgs(encoderId, q) {
  const fam = encoderFamily(encoderId);
  switch (fam) {
    case 'nvenc': return ['-rc', 'vbr', '-cq', String(q), '-b:v', '0'];
    case 'qsv': return ['-global_quality', String(q)];
    case 'amf': return ['-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q), '-qp_b', String(q)];
    case 'libsvtav1': return ['-crf', String(Math.min(63, Math.round(q * 1.2)))];
    case 'libaom-av1': return ['-crf', String(Math.min(63, Math.round(q * 1.2))), '-b:v', '0'];
    case 'libvpx-vp9': return ['-crf', String(Math.min(63, Math.round(q * 1.2))), '-b:v', '0'];
    case 'mpeg2video': return ['-q:v', String(Math.max(2, Math.round(q / 3)))];
    default: return ['-crf', String(q)];
  }
}

function bitrateArgs(encoderId, kbps) {
  const fam = encoderFamily(encoderId);
  const b = `${kbps}k`, max = `${Math.round(kbps * 1.5)}k`, buf = `${kbps * 2}k`;
  if (fam === 'nvenc') return ['-rc', 'vbr', '-b:v', b, '-maxrate', max, '-bufsize', buf];
  if (fam === 'amf') return ['-rc', 'vbr_latency', '-b:v', b, '-maxrate', max, '-bufsize', buf];
  return ['-b:v', b, '-maxrate', max, '-bufsize', buf];
}

// Hardware-encoder tuning knobs exposed in Advanced settings.
function hwTuningArgs(encoderId, spec) {
  const fam = encoderFamily(encoderId);
  const out = [];
  const bf = spec.hwBFrames === 'auto' || spec.hwBFrames == null ? null : Number(spec.hwBFrames);
  const la = Number(spec.hwLookahead) || 0;
  if (fam === 'nvenc') {
    if (bf != null) out.push('-bf', String(bf));
    if (la) out.push('-rc-lookahead', String(la));
    if (spec.hwAQ !== false) out.push('-spatial-aq', '1', '-temporal-aq', '1');
  } else if (fam === 'qsv') {
    if (bf != null) out.push('-bf', String(bf));
    if (la) out.push('-look_ahead', '1', '-look_ahead_depth', String(Math.min(100, la))); else out.push('-look_ahead', '0');
    if (spec.hwAQ !== false) out.push('-extbrc', '1');
  } else if (fam === 'amf') {
    if (bf != null) out.push('-bf', String(bf));
    if (spec.hwAQ !== false) out.push('-preanalysis', '1');
  } else if (fam === 'libx264' || fam === 'libx265') {
    if (spec.swTune && spec.swTune !== 'none') out.push('-tune', spec.swTune);
  }
  return out;
}

// ---------------------------------------------------------------- audio
const AUDIO = {
  aac:  { codec: 'aac', bitrate: true, maxCh: 8 },
  ac3:  { codec: 'ac3', bitrate: true, maxCh: 6 },
  eac3: { codec: 'eac3', bitrate: true, maxCh: 6 },
  mp3:  { codec: 'libmp3lame', bitrate: true, maxCh: 2 },
  opus: { codec: 'libopus', bitrate: true, maxCh: 8 },
  flac: { codec: 'flac', bitrate: false, maxCh: 8 },
};
const MIXDOWN_CH = { mono: 1, stereo: 2, '5.1': 6, '7.1': 8 };

function defaultAudioBitrate(codec, channels) {
  const c = Math.max(1, channels || 2);
  switch (codec) {
    case 'aac': return c <= 1 ? 96 : c <= 2 ? 160 : c <= 6 ? 384 : 512;
    case 'opus': return c <= 1 ? 64 : c <= 2 ? 128 : c <= 6 ? 320 : 450;
    case 'mp3': return c <= 1 ? 128 : 192;
    case 'ac3': return c <= 2 ? 192 : 640;
    case 'eac3': return c <= 2 ? 224 : 768;
    default: return 0;
  }
}

function resolveAudioTracks(spec, probe) {
  const sources = (probe.streams || []).filter((s) => s.codec_type === 'audio');
  if (!sources.length) return [];
  let tracks;
  if (Array.isArray(spec.audioTracks)) tracks = spec.audioTracks.filter((t) => t && sources[t.source]);
  else {
    if (spec.audioCodec === 'none') return [];
    const picked = spec.audioSelection === 'all' ? sources.map((_, i) => i) : [0];
    tracks = picked.map((i) => ({ source: i, codec: spec.audioCodec || 'aac', bitrate: spec.audioBitrate || 0, mixdown: spec.audioMixdown || 'auto' }));
  }
  const container = CONTAINERS[spec.container];
  return tracks.map((t) => {
    const src = sources[t.source];
    const srcCh = Number(src.channels) || 2;
    let codec = t.codec;
    if (!container.audio.includes(codec)) codec = container.audio.find((c) => c !== 'none' && c !== 'copy') || 'aac';
    let channels = null;
    if (codec !== 'copy') {
      const sp = AUDIO[codec];
      let mix = t.mixdown || 'auto';
      if (mix === 'auto') mix = ['aac', 'opus', 'mp3'].includes(codec) ? 'stereo' : 'source';
      const want = mix === 'source' ? srcCh : (MIXDOWN_CH[mix] || srcCh);
      channels = Math.min(want, srcCh, sp.maxCh);
      if (channels === srcCh && mix === 'source') channels = null;
    }
    const outCh = channels || Math.min(srcCh, codec === 'copy' ? srcCh : AUDIO[codec].maxCh);
    const bitrate = codec === 'copy' || codec === 'flac' ? 0 : (Number(t.bitrate) || defaultAudioBitrate(codec, outCh));
    return { source: t.source, codec, channels, outChannels: outCh, bitrate, lang: src.tags && src.tags.language, srcCodec: src.codec_name };
  });
}

// ------------------------------------------------------------- subtitles
const TEXT_SUBS = ['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'];
const EXT_SUB_RE = /\.(srt|ass|ssa|vtt|sub)$/i;

/**
 * Returns { keep: [{kind:'internal', index, default, forced} | {kind:'external', path, lang, default}], burn: {kind, index|path} | null }
 * spec.subtitleTracks (per-file) wins; otherwise spec.subtitles: 'keep' | 'first' | 'drop'.
 */
function resolveSubtitles(spec, probe) {
  const sources = (probe.streams || []).filter((s) => s.codec_type === 'subtitle');
  const container = CONTAINERS[spec.container];
  let rows;
  if (Array.isArray(spec.subtitleTracks)) rows = spec.subtitleTracks.filter((r) => r && (r.kind === 'external' ? r.path : sources[r.index]));
  else if (spec.subtitles === 'drop' || !sources.length) rows = [];
  else rows = (spec.subtitles === 'first' ? [sources[0]].filter(Boolean) : sources).map((s, i) => ({ kind: 'internal', index: sources.indexOf(s), mode: 'keep', default: false, forced: false }));
  let burn = null;
  const keep = [];
  for (const r of rows) {
    if (r.mode === 'burn') { if (!burn) burn = r; continue; }
    if (r.kind === 'internal') {
      const s = sources[r.index];
      const isText = TEXT_SUBS.includes(s.codec_name);
      // MP4/MOV/WebM carry text subtitles only; bitmap tracks are dropped unless burned in.
      if (!container.subs) continue;
      if (container.subs !== 'copy' && !isText) continue;
      keep.push({ ...r, isText, codec: s.codec_name });
    } else {
      if (!container.subs) continue;
      keep.push({ ...r, isText: true });
    }
  }
  return { keep, burn, sources };
}

// ------------------------------------------------------------- HDR
function detectHDR(probe) {
  const v = (probe.streams || []).find((s) => s.codec_type === 'video') || {};
  const trc = v.color_transfer || '';
  const prim = v.color_primaries || '';
  const isHDR = trc === 'smpte2084' || trc === 'arib-std-b67' || prim === 'bt2020';
  return { isHDR, trc, primaries: prim, space: v.color_space || '', pixFmt: v.pix_fmt || '', bitDepth: /p10|p12|10le|12le/.test(v.pix_fmt || '') ? 10 : 8 };
}

// ------------------------------------------------------------- filters
function escapeFilterPath(p) {
  // ffmpeg filter-graph escaping for the subtitles= filename option (Windows drive letters included).
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

function buildVideoFilters(spec, probe, encoderId, subs, hdr) {
  const f = [];
  const v = (probe.streams || []).find((s) => s.codec_type === 'video') || {};
  const fam = encoderFamily(encoderId);
  const codec = spec.videoCodec;

  // Deinterlace (before anything else).
  const fieldOrder = v.field_order || '';
  const interlaced = fieldOrder && fieldOrder !== 'progressive' && fieldOrder !== 'unknown';
  if (spec.deinterlace === 'on' || (spec.deinterlace === 'auto' && interlaced)) f.push('bwdif=mode=send_frame:parity=auto:deint=all');

  // Crop.
  const c = spec.crop;
  if (c && c.w > 0 && c.h > 0 && (c.x > 0 || c.y > 0 || c.w < v.width || c.h < v.height)) f.push(`crop=${c.w}:${c.h}:${c.x}:${c.y}`);

  // Rotate / flip.
  const rot = Number(spec.rotate) || 0;
  if (rot === 90) f.push('transpose=1'); else if (rot === 180) f.push('transpose=1,transpose=1'); else if (rot === 270) f.push('transpose=2');
  if (spec.flipH) f.push('hflip');
  if (spec.flipV) f.push('vflip');

  // Denoise.
  const dn = { light: 'hqdn3d=1.5:1.5:6:6', medium: 'hqdn3d=3:3:9:9', strong: 'hqdn3d=6:6:12:12' }[spec.denoise];
  if (dn) f.push(dn);

  // HDR handling.
  let tenBit = false;
  const wantTonemap = hdr.isHDR && (spec.hdrMode === 'tonemap' || codec === 'h264' || codec === 'mpeg2' || codec === 'vp9');
  if (wantTonemap) {
    f.push('zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv');
  } else if (hdr.isHDR) {
    tenBit = true;
  }

  // Scale.
  const h = RESOLUTIONS[spec.resolution];
  if (h) f.push(`scale=-2:'min(${h},ih)'`);

  // Burned-in subtitles (after scaling so the text is crisp at output size).
  if (subs.burn) {
    if (subs.burn.kind === 'external') f.push(`subtitles='${escapeFilterPath(subs.burn.path)}'`);
    else {
      const s = subs.sources[subs.burn.index];
      if (TEXT_SUBS.includes(s.codec_name)) f.push(`subtitles='${escapeFilterPath(spec.input)}':si=${subs.burn.index}`);
      else f.push(`__OVERLAY_SUB_${subs.burn.index}__`); // bitmap subs use the overlay filter via -filter_complex
    }
  }

  // Pixel format last.
  if (tenBit) f.push(fam === 'nvenc' || fam === 'qsv' || fam === 'amf' ? 'format=p010le' : 'format=yuv420p10le');
  else if (fam === 'qsv' || fam === 'nvenc' || fam === 'amf') f.push('format=nv12');
  else if (codec !== 'av1' && codec !== 'vp9') f.push('format=yuv420p');
  return { filters: f, tenBit, tonemapped: wantTonemap };
}

function hdrColorArgs(encoderId, hdr, tenBit) {
  if (!tenBit) return [];
  const fam = encoderFamily(encoderId);
  const out = ['-color_primaries', 'bt2020', '-color_trc', hdr.trc === 'arib-std-b67' ? 'arib-std-b67' : 'smpte2084', '-colorspace', 'bt2020nc'];
  if (fam === 'libx265') out.push('-x265-params', 'hdr-opt=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:log-level=error');
  if (fam === 'nvenc') out.push('-profile:v', 'main10');
  if (fam === 'qsv') out.push('-profile:v', 'main10');
  return out;
}

// ------------------------------------------------------------- output path
function outputPath(spec) {
  const ext = CONTAINERS[spec.container].ext;
  const base = path.basename(spec.input, path.extname(spec.input));
  const dir = spec.outputDir || path.dirname(spec.input);
  let name = `${base}${spec.suffix || ''}.${ext}`;
  if (path.resolve(path.join(dir, name)) === path.resolve(spec.input)) name = `${base}-converted.${ext}`;
  return path.join(dir, name);
}

// ------------------------------------------------------------- merge
const OVERRIDABLE = ['container', 'videoCodec', 'encoder', 'speed', 'qualityMode', 'quality', 'bitrateKbps', 'resolution', 'fps',
  'audioSelection', 'audioCodec', 'audioBitrate', 'audioMixdown', 'subtitles', 'deinterlace', 'denoise', 'rotate', 'flipH', 'flipV',
  'cropMode', 'hdrMode', 'twoPass', 'audioNormalize', 'suffix'];

/** Global settings + per-file overrides + per-file track tables → one spec. */
function effectiveSpec(settings, job) {
  const o = job.overrides || {};
  const spec = { ...settings };
  for (const k of OVERRIDABLE) if (o[k] !== undefined && o[k] !== null && o[k] !== '') spec[k] = o[k];
  spec.input = job.input;
  spec.audioTracks = Array.isArray(job.audioTracks) ? job.audioTracks : null;
  spec.subtitleTracks = Array.isArray(job.subtitleTracks) ? job.subtitleTracks : null;
  spec.trim = job.trim || null;
  spec.crop = spec.cropMode === 'off' ? null : (job.crop || null);
  spec.outputDir = settings.outputMode === 'source' ? '' : settings.outputDir;
  return spec;
}

// ------------------------------------------------------------- plan
/**
 * @returns {{ passes: string[][], output, twoPass, duration }} one args array per ffmpeg run
 */
function buildPlan(spec, probe, opts = {}) {
  const container = CONTAINERS[spec.container];
  const encoder = spec.videoCodec === 'copy' ? null : spec.encoderId;
  const fam = encoderFamily(encoder);
  const hdr = detectHDR(probe);
  const subs = resolveSubtitles(spec, probe);
  const audioTracks = resolveAudioTracks(spec, probe);
  const totalDur = Number(probe.format && probe.format.duration) || 0;
  const trim = spec.trim && (spec.trim.start > 0 || (spec.trim.end && spec.trim.end < totalDur)) ? spec.trim : null;
  const duration = trim ? Math.max(0, (trim.end || totalDur) - (trim.start || 0)) : totalDur;
  const out = outputPath(spec);

  const vf = encoder ? buildVideoFilters(spec, probe, encoder, subs, hdr) : { filters: [], tenBit: false, tonemapped: false };
  if (!encoder && subs.burn) subs.burn = null; // cannot burn in when copying the video stream
  const bitmapBurn = vf.filters.find((x) => x.startsWith('__OVERLAY_SUB_'));
  const twoPass = !!(encoder && spec.twoPass && spec.qualityMode === 'bitrate' && ['libx264', 'libx265', 'libvpx-vp9'].includes(fam));
  const passlog = out + '.passlog';

  const common = () => {
    const args = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', '-loglevel', 'error'];
    // Hardware decode (not when we need frames in system memory for burn-in/tonemap — those still work since
    // -hwaccel without -hwaccel_output_format downloads frames; keep it simple and allow it).
    if (encoder && spec.hwDecode && !opts.softwareDecode) {
      const want = fam === 'nvenc' ? 'cuda' : fam === 'qsv' ? 'qsv' : 'd3d11va';
      const avail = opts.hwaccels || [];
      const pick = avail.includes(want) ? want : avail.includes('d3d11va') ? 'd3d11va' : avail.includes('dxva2') ? 'dxva2' : null;
      if (pick) args.push('-hwaccel', pick);
    }
    // Trim: -ss before -i is fast (keyframe seek) and accurate when re-encoding; with stream copy we accept keyframe granularity.
    if (trim && trim.start > 0) args.push('-ss', trim.start.toFixed(3));
    args.push('-i', spec.input);
    const extInputs = [];
    for (const k of subs.keep) if (k.kind === 'external') { args.push('-i', k.path); extInputs.push(k); }
    if (trim) args.push('-t', duration.toFixed(3));
    return { args, extInputs };
  };

  const mapsAndCodecs = (args, extInputs, { nullOutput }) => {
    // ---- video ----
    if (bitmapBurn) {
      const idx = Number(bitmapBurn.replace(/\D/g, ''));
      const at = vf.filters.indexOf(bitmapBurn);
      const pre = vf.filters.slice(0, at);      // deinterlace/crop/tonemap/scale
      const post = vf.filters.slice(at + 1);    // final pixel format
      const graph = `[0:v:0]${pre.length ? pre.join(',') : 'null'}[v0];[0:s:${idx}]scale2ref[s][v1];[v1][s]overlay${post.length ? ',' + post.join(',') : ''}[vout]`;
      args.push('-filter_complex', graph, '-map', '[vout]');
    } else {
      args.push('-map', '0:v:0');
    }
    if (!nullOutput) {
      audioTracks.forEach((t) => args.push('-map', `0:a:${t.source}`));
      subs.keep.forEach((k) => { if (k.kind === 'internal') args.push('-map', `0:s:${k.index}`); else args.push('-map', `${1 + extInputs.indexOf(k)}:s:0`); });
    }
    if (spec.stripMetadata === false) args.push('-map_metadata', '0', '-map_chapters', '0');
    else args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-map_metadata:s:s', '-1', '-map_chapters', '-1', '-fflags', '+bitexact', '-flags', '+bitexact');

    if (!encoder) args.push('-c:v', 'copy');
    else {
      args.push('-c:v', encoder);
      const speedTable = SPEED[fam] || SPEED[encoder] || {};
      args.push(...(speedTable[spec.speed] || speedTable.balanced || []));
      if (spec.qualityMode === 'bitrate' && spec.bitrateKbps) args.push(...bitrateArgs(encoder, spec.bitrateKbps));
      else args.push(...qualityArgs(encoder, spec.quality));
      args.push(...hwTuningArgs(encoder, spec));
      if (!bitmapBurn && vf.filters.length) args.push('-vf', vf.filters.join(','));
      if (spec.fps && spec.fps !== 'source') args.push('-r', String(spec.fps));
      // Two-pass: both passes must see identical frame counts, which the null muxer and
      // a real container only guarantee under constant frame rate.
      if (twoPass) args.push('-fps_mode', 'cfr');
      args.push(...hdrColorArgs(encoder, hdr, vf.tenBit));
      if (spec.videoCodec === 'hevc' && (spec.container === 'mp4' || spec.container === 'mov')) args.push('-tag:v', 'hvc1');
      if (fam === 'libx264' || fam === 'libx265') args.push('-threads', '0');
      if (fam === 'libx265' && !vf.tenBit) args.push('-x265-params', 'log-level=error');
    }

    if (nullOutput) { args.push('-an', '-sn', '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null'); return; }

    // ---- audio ----
    if (!audioTracks.length) args.push('-an');
    audioTracks.forEach((t, i) => {
      if (t.codec === 'copy') { args.push(`-c:a:${i}`, 'copy'); return; }
      const a = AUDIO[t.codec];
      args.push(`-c:a:${i}`, a.codec);
      if (a.bitrate && t.bitrate) args.push(`-b:a:${i}`, `${t.bitrate}k`);
      if (t.channels) args.push(`-ac:a:${i}`, String(t.channels));
      if (t.codec === 'opus' && t.channels && t.channels > 2) args.push(`-mapping_family:a:${i}`, '1');
      if (spec.audioNormalize) args.push(`-filter:a:${i}`, 'loudnorm=I=-16:TP=-1.5:LRA=11');
      if (spec.stripMetadata === false && t.lang) args.push(`-metadata:s:a:${i}`, `language=${t.lang}`);
    });

    // ---- subtitles ----
    if (subs.keep.length) {
      subs.keep.forEach((k, i) => {
        if (container.subs === 'copy') args.push(`-c:s:${i}`, k.kind === 'external' ? (k.path.toLowerCase().endsWith('.vtt') ? 'webvtt' : /\.(ass|ssa)$/i.test(k.path) ? 'ass' : 'srt') : 'copy');
        else args.push(`-c:s:${i}`, container.subs);
        const disp = [k.default ? 'default' : null, k.forced ? 'forced' : null].filter(Boolean).join('+') || '0';
        args.push(`-disposition:s:${i}`, disp);
        if (k.kind === 'external' && k.lang) args.push(`-metadata:s:s:${i}`, `language=${k.lang}`);
      });
    } else args.push('-sn');

    // ---- container ----
    if (spec.container === 'mp4' || spec.container === 'mov') args.push('-movflags', '+faststart');
    if (spec.container === 'ts') args.push('-f', 'mpegts');
    if (spec.container === 'avi') args.push('-f', 'avi');
    args.push(out);
  };

  const passes = [];
  if (twoPass) {
    const p1 = common(); mapsAndCodecs(p1.args, p1.extInputs, { nullOutput: true });
    p1.args.splice(p1.args.indexOf('-c:v') + 2, 0, '-pass', '1', '-passlogfile', passlog);
    passes.push(p1.args);
    const p2 = common(); mapsAndCodecs(p2.args, p2.extInputs, { nullOutput: false });
    p2.args.splice(p2.args.indexOf('-c:v') + 2, 0, '-pass', '2', '-passlogfile', passlog);
    passes.push(p2.args);
  } else {
    const p = common(); mapsAndCodecs(p.args, p.extInputs, { nullOutput: false }); passes.push(p.args);
  }
  return { passes, output: out, twoPass, duration, passlog: twoPass ? passlog : null, audioTracks, subs: { keep: subs.keep, burn: subs.burn }, hdr: { ...hdr, tonemapped: vf.tonemapped, tenBit: vf.tenBit } };
}

function buildArgs(spec, probe, opts = {}) { return buildPlan(spec, probe, opts).passes[0]; }

// Rough output size estimate in bytes for the UI (bitrate mode is exact-ish; CQ mode is a heuristic).
function estimateSize(spec, probe, audioTracks) {
  const dur = (() => { const d = Number(probe.format && probe.format.duration) || 0; const t = spec.trim; return t ? Math.max(0, (t.end || d) - (t.start || 0)) : d; })();
  if (!dur) return null;
  const v = (probe.streams || []).find((s) => s.codec_type === 'video') || {};
  const srcVideoBps = Number(v.bit_rate) || Math.max(0, (Number(probe.format && probe.format.bit_rate) || 0) - audioTracks.reduce((a) => a + 200000, 0));
  let videoBps;
  if (spec.videoCodec === 'copy') videoBps = srcVideoBps;
  else if (spec.qualityMode === 'bitrate') videoBps = (spec.bitrateKbps || 0) * 1000;
  else {
    // Heuristic: pixels/sec × bits-per-pixel for the codec, scaled by quality (CRF ~22 ≈ 1.0).
    const h = RESOLUTIONS[spec.resolution] && v.height > RESOLUTIONS[spec.resolution] ? RESOLUTIONS[spec.resolution] : (v.height || 1080);
    const w = v.width && v.height ? Math.round(v.width * h / v.height) : Math.round(h * 16 / 9);
    const fr = v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? (() => { const [a, b] = v.avg_frame_rate.split('/'); return Number(a) / Number(b || 1); })() : 30;
    const fps = spec.fps && spec.fps !== 'source' ? Number(spec.fps) : fr;
    const bpp = { h264: 0.10, hevc: 0.06, av1: 0.045, vp9: 0.065, mpeg2: 0.25 }[spec.videoCodec] || 0.1;
    const q = Number(spec.quality) || 22;
    const qf = Math.pow(2, (22 - q) / 6); // ±6 CRF ≈ 2×
    videoBps = w * h * fps * bpp * qf;
    if (srcVideoBps) videoBps = Math.min(videoBps, srcVideoBps * 1.1);
  }
  const audioBps = audioTracks.reduce((a, t) => a + (t.codec === 'copy' ? (Number(((probe.streams || []).filter((s) => s.codec_type === 'audio')[t.source] || {}).bit_rate) || 192000) : (t.bitrate || 192) * 1000), 0);
  return Math.round((videoBps + audioBps) * dur / 8);
}

module.exports = { buildPlan, buildArgs, outputPath, effectiveSpec, resolveAudioTracks, resolveSubtitles, detectHDR, defaultAudioBitrate, estimateSize,
  CONTAINERS, RESOLUTIONS, MIXDOWN_CH, OVERRIDABLE, TEXT_SUBS, EXT_SUB_RE, encoderFamily, isHardware, isSoftware };
