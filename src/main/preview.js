'use strict';
// Frame extraction for the preview pane. Returns a JPEG (as a data URL) of
// the source video at a given position, scaled to fit the preview area.
// Results are cached per (file, position, size) so scrubbing back is instant.
const { execFile } = require('child_process');
const { getBinaries } = require('./binaries');

const cache = new Map();
const MAX_CACHE = 120;

function extractFrame(file, seconds, maxWidth = 640) {
  const key = `${file}|${seconds.toFixed(2)}|${maxWidth}`;
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const { ffmpeg } = getBinaries();
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error',
      '-ss', seconds.toFixed(3), '-i', file,
      '-frames:v', '1', '-an', '-sn',
      '-vf', `scale='min(${maxWidth},iw)':-2`,
      '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '4', 'pipe:1'];
    execFile(ffmpeg, args, { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, timeout: 20000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err || !stdout || !stdout.length) return reject(new Error(String(stderr || (err && err.message) || 'No frame').trim().split(/\r?\n/).pop()));
        const url = 'data:image/jpeg;base64,' + Buffer.from(stdout).toString('base64');
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
        cache.set(key, url);
        resolve(url);
      });
  });
}

function forget(file) { for (const k of [...cache.keys()]) if (k.startsWith(file + '|')) cache.delete(k); }

module.exports = { extractFrame, forget };
