// Where clips and songs come from: clip libraries first (libraries.js), then YouTube (through yt-dlp) for video and captions; the iTunes Search API for songs.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export { findLibraryClip } from './libraries.js';

export const MAX_VIDEO_SECONDS = 600;

export function run(cmd, args, { maxBuffer = 64 * 1024 * 1024, cwd, output = 'stdout' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer, cwd }, (err, stdout, stderr) => {
      if (err) reject(new Error(err.code === 'ENOENT' ? `${cmd} is not installed or not on PATH` : `${cmd} failed: ${String(stderr || err.message).trim().slice(-400)}`));
      else resolve(output === 'stderr' ? stderr : stdout);
    });
  });
}

const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

// Top search results that are short enough to be a scene clip rather than a full episode.
// A cookies file from a signed-in browser gets past YouTube's "confirm you're not a bot" check.
const cookieArgs = (cookies) => (cookies ? ['--cookies', cookies] : []);

export async function searchClips(query, { ytDlp = 'yt-dlp', limit = 5, exec = run } = {}) {
  const out = await exec(ytDlp, ['--no-warnings', '--flat-playlist', '--dump-json', `ytsearch${limit}:${query}`]);
  return out.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((v) => v.id && v.duration && v.duration <= MAX_VIDEO_SECONDS)
    .map((v) => ({ id: v.id, url: videoUrl(v.id), title: v.title || '', channel: v.channel || '', duration: v.duration }));
}

// English captions (manual, else automatic) as YouTube json3, or null when the video has none.
export async function fetchCaptions(url, dir, { ytDlp = 'yt-dlp', cookies = null, exec = run } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, 'captions');
  try {
    await exec(ytDlp, [...cookieArgs(cookies), '--no-warnings', '-q', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en.*', '--sub-format', 'json3', '-o', `${base}.%(ext)s`, url]);
  } catch {
    return null;
  }
  const file = fs.readdirSync(dir).filter((f) => f.startsWith('captions.') && f.endsWith('.json3')).sort()[0];
  return file ? JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) : null;
}

export async function downloadVideo(url, dir, { ytDlp = 'yt-dlp', cookies = null, exec = run } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, 'source.mp4');
  await exec(ytDlp, [...cookieArgs(cookies), '--no-warnings', '-q', '-f', 'bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/b', '--merge-output-format', 'mp4', '-o', out, url]);
  return out;
}

const norm = (s) => String(s).normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Looks the song up by title and artist; returns { track, artist, previewUrl, url } or null.
// The audio used is iTunes' 30-second preview, which normally covers the song's best-known part.
export async function findSong({ track, artist, version = 'original' }, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(`https://itunes.apple.com/search?${new URLSearchParams({ term: `${track} ${artist}`, entity: 'song', limit: '15' })}`);
  if (!res.ok) throw new Error(`Song lookup failed (${res.status})`);
  const wantsVersion = version && norm(version) !== 'original';
  const matches = ((await res.json()).results || []).filter((r) => r.previewUrl
    && norm(r.trackName).includes(norm(track))
    && (norm(r.artistName).includes(norm(artist)) || norm(artist).includes(norm(r.artistName))));
  // Prefer the plain original (exact title) unless a named version was asked for.
  const pick = (wantsVersion && matches.find((r) => norm(r.trackName).includes(norm(version))))
    || matches.find((r) => norm(r.trackName) === norm(track))
    || matches[0];
  return pick ? { track: pick.trackName, artist: pick.artistName, previewUrl: pick.previewUrl, url: pick.trackViewUrl || null } : null;
}

export async function downloadFile(url, out, { fetchImpl = globalThis.fetch } = {}) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
  return out;
}
