// Clip libraries tried before YouTube: Tenor and Giphy GIFs for music-only ideas (they have no sound),
// and clip.cafe movie/TV clips found by spoken line when the clip's own sound is heard.
import path from 'node:path';
import { captionWords, locatePhrase, quotedLines } from './match.js';
import { downloadFile, run } from './sources.js';

export const GIF_SECONDS = 12;
const MIN_GIF_WIDTH = 300;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'scene', 'clip', 'original', 'meme', 'gif']);

const plain = (s) => String(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const tokens = (s) => plain(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
const slug = (s) => plain(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function getText(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

export function parseTenor(html) {
  const cache = /<script id="store-cache"[^>]*>(.*?)<\/script>/s.exec(html);
  if (!cache) return [];
  const results = Object.values(JSON.parse(cache[1])?.universal?.search || {})[0]?.results || [];
  return results.filter((r) => r.media_formats?.mp4?.url).map((r) => ({
    url: r.media_formats.mp4.url,
    page: r.itemurl || null,
    title: r.h1_title || r.title || '',
    text: [r.h1_title, r.title, ...(r.tags || [])].join(' '),
    width: r.media_formats.mp4.dims?.[0] || 0,
    duration: r.media_formats.mp4.duration || 0,
    channel: 'Tenor',
  }));
}

export function parseGiphy(html) {
  const out = [];
  const slugs = [...html.matchAll(/\\"slug\\":\\"([^"\\]*)\\"/g)];
  for (const m of html.matchAll(/original_mp4\\":\{\\"height\\":\\"\d+\\",\\"width\\":\\"(\d+)\\",\\"mp4_size\\":\\"\d+\\",\\"mp4\\":\\"([^"\\]+)/g)) {
    const name = slugs.filter((s) => s.index < m.index).pop()?.[1] || '';
    out.push({ url: m[2], page: name ? `https://giphy.com/gifs/${name}` : null, title: name.replace(/-[A-Za-z0-9]+$/, '').replace(/-/g, ' '), text: name, width: Number(m[1]), duration: null, channel: 'Giphy' });
  }
  return out;
}

// The GIF that shares the most words with the idea's search, provided it names the show or film in full.
// A title too short to check ("Up") is left to YouTube.
export function pickGif(results, clip) {
  const squash = (s) => plain(s).replace(/[^a-z0-9]+/g, '');
  const sourceWords = tokens(clip.source);
  const queryWords = [...new Set(tokens(clip.searchQuery).map((w) => w.replace(/s$/, '')))];
  if (!sourceWords.length) return null;
  let best = null;
  for (const [i, r] of results.entries()) {
    if (r.width < MIN_GIF_WIDTH || r.duration === 0) continue;
    const text = squash(r.text);
    if (!sourceWords.every((w) => text.includes(w))) continue;
    // The site's own ranking breaks ties and outweighs one extra matching word further down the page.
    const score = queryWords.filter((w) => text.includes(w)).length - i * 0.25;
    if (!best || score > best.score) best = { ...r, score };
  }
  return best;
}

// Searches with the full query first, then shorter ones, since GIF sites match long queries loosely.
export async function findGif(idea, dir, { fetchImpl = globalThis.fetch, ffmpeg = 'ffmpeg', exec = run } = {}) {
  const { clip } = idea;
  const queries = [...new Set([clip.searchQuery, clip.searchQuery.split(/\s+/).slice(0, 4).join(' '), clip.source])];
  const sites = [
    { parse: parseTenor, url: (q) => `https://tenor.com/search/${slug(q)}-gifs` },
    { parse: parseGiphy, url: (q) => `https://giphy.com/search/${slug(q)}` },
  ];
  for (const site of sites) {
    for (const query of queries) {
      let gif = null;
      try {
        gif = pickGif(site.parse(await getText(site.url(query), fetchImpl)), clip);
      } catch {
        // A site that is down or has changed its page is skipped.
      }
      if (!gif) continue;
      const raw = await downloadFile(gif.url, path.join(dir, 'gif.mp4'), { fetchImpl });
      // GIFs last a few seconds, so the clip is looped to a usable length.
      const videoPath = path.join(dir, 'source.mp4');
      await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '-1', '-i', raw, '-t', String(GIF_SECONDS), '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath]);
      return {
        candidate: { url: gif.page || gif.url, title: gif.title, channel: gif.channel, duration: GIF_SECONDS },
        videoPath,
        captions: null,
        section: { start: 0, end: GIF_SECONDS, method: 'gif' },
      };
    }
  }
  return null;
}

const ESCAPES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&lrm;': '', '&rlm;': '' };
const seconds = (stamp) => stamp.split(':').reduce((total, part) => total * 60 + Number(part.replace(',', '.')), 0);

// WebVTT or SRT cues in the same shape as YouTube's json3 captions.
export function cuesToCaptions(text) {
  const events = [];
  for (const block of String(text).replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const at = lines.findIndex((line) => line.includes('-->'));
    const times = at === -1 ? null : /([\d:.,]+)\s*-->\s*([\d:.,]+)/.exec(lines[at]);
    const spoken = lines.slice(at + 1).join(' ').replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (e) => ESCAPES[e]).trim();
    // Stage directions (a cue all in capitals) and speaker labels (a leading name in capitals) are not dialogue.
    const words = /^[^a-z]*[A-Z][^a-z]*\s[^a-z]*$/.test(spoken) ? '' : spoken.replace(/^[A-Z]{3,}\s+(?=.*[a-z])/, '');
    if (!times || !words) continue;
    const start = seconds(times[1]);
    events.push({ tStartMs: Math.round(start * 1000), dDurationMs: Math.round((seconds(times[2]) - start) * 1000), segs: [{ utf8: words }] });
  }
  return { events };
}

// A clip.cafe clip of the idea's show or film whose own subtitles contain one of the quoted lines.
export async function findQuoteClip(idea, dir, { fetchImpl = globalThis.fetch } = {}) {
  const { clip } = idea;
  // The end cue is normally the punchline, so its lines are tried first.
  // Very short lines ("I'm fine") turn up in many scenes, so longer ones are tried first and two-word ones not at all.
  const wordCount = (q) => q.trim().split(/\s+/).length;
  const quotes = [...new Set([...quotedLines(clip.endCue), ...quotedLines(clip.startCue)])].filter((q) => wordCount(q) >= 3).sort((a, b) => wordCount(b) - wordCount(a));
  const title = slug(clip.source);
  for (const quote of quotes) {
    let pages = [];
    try {
      const html = await getText(`https://clip.cafe/?${new URLSearchParams({ s: quote, title: clip.source, onlyTranscript: 'on', ss: 's' })}`, fetchImpl);
      // A remake shares the title; the earliest release is taken to be the one meant.
      const hits = [...html.matchAll(/href="([a-z0-9-]+)-(\d{4})\/([a-z0-9-]+)\/"/g)].filter((m) => m[1] === title);
      const year = Math.min(...hits.map((m) => Number(m[2])));
      pages = [...new Set(hits.filter((m) => Number(m[2]) === year).map((m) => m[0].slice(6, -1)))].slice(0, 4);
    } catch {
      return null;
    }
    for (const page of pages) {
      const url = `https://clip.cafe/${page}`;
      let html;
      try {
        html = await getText(url, fetchImpl);
      } catch {
        continue;
      }
      const video = /"contentUrl":\s*"(https:\/\/clip\.cafe\/videos\/[^"]+\.mp4)"/.exec(html)?.[1];
      const subs = /"contentUrl":\s*"(https:\/\/clip\.cafe\/vtt\/[^"]+-en\.vtt)"/.exec(html)?.[1] || /"contentUrl":\s*"(https:\/\/clip\.cafe\/srt\/[^"]+\.srt)"/.exec(html)?.[1];
      if (!video || !subs) continue;
      let captions;
      try {
        captions = cuesToCaptions(await getText(subs, fetchImpl));
      } catch {
        continue;
      }
      // The search is fuzzy, so every word of the line has to be in this clip's subtitles.
      if (!locatePhrase(captionWords(captions), quote, { minScore: 1 })) continue;
      const videoPath = await downloadFile(video, path.join(dir, 'source.mp4'), { fetchImpl });
      const name = /"name":\s*"([^"]*)"/.exec(html)?.[1] || quote;
      return { candidate: { url, title: name, channel: 'clip.cafe', duration: null }, videoPath, captions, section: null };
    }
  }
  return null;
}

// GIFs have no sound, so they are only used when the song is all that is heard.
export async function findLibraryClip(idea, dir, opts = {}) {
  return idea.audio.mode === 'music_only' && idea.audio.music ? findGif(idea, dir, opts) : findQuoteClip(idea, dir, opts);
}
