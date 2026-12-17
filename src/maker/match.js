// Pure helpers: pick the section of a video that an idea's start and end cues describe, from its timed captions.

export const MIN_SECONDS = 3;
export const MAX_SECONDS = 20;
export const DEFAULT_SECONDS = 12;
// A video this short is assumed to be the scene itself.
export const WHOLE_VIDEO_SECONDS = 25;

const tokens = (s) => String(s).normalize('NFKC').toLowerCase().replace(/['’]/g, '').match(/[\p{L}\p{N}]+/gu) || [];

// YouTube json3 captions -> [{ t, end, w }] with one entry per word, times in seconds.
export function captionWords(json3) {
  const words = [];
  for (const ev of json3?.events || []) {
    const evStart = (ev.tStartMs || 0) / 1000;
    const evEnd = evStart + (ev.dDurationMs || 0) / 1000;
    const segs = (ev.segs || []).filter((s) => tokens(s.utf8 || '').length);
    segs.forEach((seg, i) => {
      const t = evStart + (seg.tOffsetMs || 0) / 1000;
      const next = segs[i + 1] ? evStart + (segs[i + 1].tOffsetMs || 0) / 1000 : evEnd;
      const ws = tokens(seg.utf8);
      // A segment without per-word offsets is spread evenly over its time span.
      ws.forEach((w, j) => words.push({ t: t + ((next - t) * j) / ws.length, end: t + ((next - t) * (j + 1)) / ws.length, w }));
    });
  }
  // Auto-captions repeat lines across overlapping events; keep time order and drop exact repeats.
  words.sort((a, b) => a.t - b.t);
  return words.filter((x, i) => i === 0 || x.w !== words[i - 1].w || x.t - words[i - 1].t > 0.05);
}

// The spoken lines quoted in a cue, e.g. `Vizzini exclaims “Inconceivable!”` -> ['Inconceivable!'].
// A single short word (“No!”) is skipped: it would match almost anywhere in the captions.
export function quotedLines(cue) {
  return [...String(cue).matchAll(/[“"]([^“”"]+)[”"]/g)].map((m) => m[1]).filter((q) => {
    const t = tokens(q);
    return t.length > 1 || (t.length === 1 && t[0].length >= 7);
  });
}

// Finds where `phrase` is spoken at or after `from` seconds; null when under `minScore` of its words match in order.
export function locatePhrase(words, phrase, { from = 0, minScore = 0.7 } = {}) {
  const p = tokens(phrase);
  if (!p.length) return null;
  let best = null;
  for (let i = 0; i < words.length; i += 1) {
    if (words[i].t < from || words[i].w !== p[0]) continue;
    // Greedy in-order match, tolerating a few extra or missing caption words.
    let j = i;
    let hit = 0;
    let last = i;
    for (const word of p) {
      const k = words.slice(j, j + 4).findIndex((x) => x.w === word);
      if (k === -1) continue;
      hit += 1;
      last = j + k;
      j = last + 1;
    }
    const score = hit / p.length;
    if (score >= minScore && (!best || score > best.score)) best = { start: words[i].t, end: words[last].end, score };
  }
  return best;
}

const clampSection = (start, end, duration) => {
  let s = Math.max(0, start);
  let e = duration ? Math.min(end, duration) : end;
  if (e - s > MAX_SECONDS) e = s + MAX_SECONDS;
  if (e - s < MIN_SECONDS) {
    e = duration ? Math.min(s + MIN_SECONDS, duration) : s + MIN_SECONDS;
    s = Math.max(0, e - MIN_SECONDS);
  }
  return { start: Number(s.toFixed(2)), end: Number(e.toFixed(2)) };
};

// Returns { start, end, method } or null when the captions cannot place the section.
// method: 'both_cues' | 'start_cue' | 'end_cue' | 'whole_video'.
export function findSection({ words = [], clip, duration = null }) {
  const first = (cue, from) => quotedLines(cue).map((q) => locatePhrase(words, q, { from })).find(Boolean) || null;
  const startHit = first(clip.startCue, 0);
  const endHit = first(clip.endCue, startHit ? startHit.start : 0);
  // When both cues quote the same line, the end is that line's end, not a later repeat.
  const pad = { before: 0.4, after: 0.6 };
  if (startHit && endHit && endHit.end - startHit.start <= MAX_SECONDS + 5) {
    return { ...clampSection(startHit.start - pad.before, endHit.end + pad.after, duration), method: 'both_cues' };
  }
  if (startHit) return { ...clampSection(startHit.start - pad.before, startHit.start + DEFAULT_SECONDS, duration), method: 'start_cue' };
  if (endHit) return { ...clampSection(endHit.end + pad.after - DEFAULT_SECONDS, endHit.end + pad.after, duration), method: 'end_cue' };
  if (duration && duration <= WHOLE_VIDEO_SECONDS) return { ...clampSection(0, duration, duration), method: 'whole_video' };
  return null;
}

// Timed transcript for the model fallback: one "seconds text" line per ~8 words.
export function transcriptLines(words, perLine = 8) {
  const lines = [];
  for (let i = 0; i < words.length; i += perLine) lines.push(`${words[i].t.toFixed(1)} ${words.slice(i, i + perLine).map((x) => x.w).join(' ')}`);
  return lines.join('\n');
}

// Subtitle lines for the section, from the same captions: [{ start, end, text }] with times counted from the section start.
// A new line starts when the current one is full, has been up for a few seconds, or the speaker pauses.
export function subtitleLines(json3, start, end, { maxChars = 30, maxSeconds = 3.5, pause = 1 } = {}) {
  const words = [];
  for (const ev of json3?.events || []) {
    const evStart = (ev.tStartMs || 0) / 1000;
    const evEnd = evStart + (ev.dDurationMs || 0) / 1000;
    let segs = (ev.segs || []).filter((seg) => (seg.utf8 || '').trim());
    // Segments without their own timings (styled or wrapped captions) are spread over the whole event.
    if (!segs.slice(1).some((seg) => seg.tOffsetMs)) segs = segs.length ? [{ utf8: segs.map((seg) => seg.utf8).join(' '), tOffsetMs: segs[0].tOffsetMs }] : [];
    segs.forEach((seg, i) => {
      const t = evStart + (seg.tOffsetMs || 0) / 1000;
      const next = segs[i + 1] ? evStart + (segs[i + 1].tOffsetMs || 0) / 1000 : evEnd;
      // Sound descriptions such as [Music] or (laughing) are not speech.
      const ws = seg.utf8.replace(/\[[^\]]*\]|\([^)]*\)|[♪♫]/g, ' ').trim().split(/\s+/).filter(Boolean);
      ws.forEach((w, j) => words.push({ t: t + ((next - t) * j) / ws.length, end: t + ((next - t) * (j + 1)) / ws.length, w }));
    });
  }
  words.sort((a, b) => a.t - b.t);
  const spoken = words.filter((x, i) => (i === 0 || x.w !== words[i - 1].w || x.t - words[i - 1].t > 0.05) && x.t < end)
    // A word already being spoken when the section starts is kept.
    .filter((x) => x.t >= start || Math.min(x.end, x.t + 1) > start + 0.1)
    .map((x) => ({ ...x, t: Math.max(x.t, start) }));
  const lines = [];
  for (const word of spoken) {
    const last = lines[lines.length - 1];
    if (last && `${last.text} ${word.w}`.length <= maxChars && word.t - last.t < maxSeconds && word.t - last.lastT < pause) {
      last.text += ` ${word.w}`;
      last.lastT = word.t;
      last.lastEnd = word.end;
    } else lines.push({ t: word.t, lastT: word.t, lastEnd: word.end, text: word.w });
  }
  const r = (n) => Number(n.toFixed(2));
  return lines.map((line, i) => {
    // Stays up for at least a second, but never past the next line or the end of the section.
    const until = Math.min(lines[i + 1]?.t ?? end, end, Math.max(line.lastEnd + 0.3, line.t + 1));
    return { start: r(line.t - start), end: r(until - start), text: line.text };
  }).filter((line) => line.end > line.start);
}

export { clampSection };
