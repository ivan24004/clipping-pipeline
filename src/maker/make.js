// Turns one idea from ideas.json into a rendered Reel, using scripts first and a model only as an opt-in fallback.
import fs from 'node:fs';
import path from 'node:path';
import { completeJson } from '../agents/llm.js';
import { MAX_SECONDS, captionWords, clampSection, findSection, subtitleLines, transcriptLines } from './match.js';
import * as defaultSources from './sources.js';
import { probe as defaultProbe, renderReel as defaultRender } from './render.js';

const sectionSchema = {
  name: 'clip_section',
  schema: {
    type: 'object',
    properties: {
      found: { type: 'boolean', description: 'false when the transcript does not contain this scene' },
      startSeconds: { type: 'number' },
      endSeconds: { type: 'number' },
    },
    required: ['found', 'startSeconds', 'endSeconds'],
    additionalProperties: false,
  },
};

// Asks a model to place the section from the timed transcript; null when it says the scene is not there.
export async function askForSection({ llm, tracker, clip, words, duration }) {
  return completeJson({
    llm,
    tracker,
    request: {
      system: 'You locate a scene in a video from its timed transcript. Each transcript line starts with its time in seconds. Reply found=false if the scene is not in this transcript; never guess.',
      user: [
        `Scene: ${clip.description}`,
        `Starts: ${clip.startCue}`,
        `Ends: ${clip.endCue}`,
        `Video length: ${duration} seconds. The section should be 5-20 seconds.`,
        `Transcript:\n${transcriptLines(words)}`,
      ].join('\n'),
      maxTokens: 300,
      schema: sectionSchema,
    },
    validate: (v) => {
      if (typeof v?.found !== 'boolean') throw new Error('expected {"found": boolean, ...}');
      if (!v.found) return null;
      if (!(Number.isFinite(v.startSeconds) && Number.isFinite(v.endSeconds) && v.endSeconds > v.startSeconds && v.startSeconds >= 0 && v.startSeconds < duration)) {
        throw new Error('startSeconds/endSeconds are not a valid range inside the video');
      }
      return { ...clampSection(v.startSeconds, v.endSeconds, duration), method: 'model' };
    },
  });
}

// Picks the video and section. Candidates are tried in search order; a caption match on both cues wins outright.
async function chooseClip({ idea, workDir, sources, llm, tracker, opts }) {
  const candidates = await sources.searchClips(idea.clip.searchQuery, opts);
  const tried = [];
  let best = null;
  for (const [i, c] of candidates.entries()) {
    const captions = await sources.fetchCaptions(c.url, path.join(workDir, `candidate-${i}`), opts);
    const words = captions ? captionWords(captions) : [];
    const section = findSection({ words, clip: idea.clip, duration: c.duration });
    tried.push({ candidate: c, words, captions });
    const rank = { both_cues: 3, start_cue: 2, end_cue: 2, whole_video: 1 }[section?.method] || 0;
    if (rank > (best?.rank || 0)) best = { candidate: c, section, rank, captions };
    if (rank === 3) break;
  }
  if (!best && llm) {
    for (const { candidate, words, captions } of tried.filter((t) => t.words.length).slice(0, 2)) {
      const section = await askForSection({ llm, tracker, clip: idea.clip, words, duration: candidate.duration });
      if (section) return { candidate, section, captions, candidates };
    }
  }
  return { candidate: best?.candidate || null, section: best?.section || null, captions: best?.captions || null, candidates };
}

// Returns the manifest entry for the idea. status: 'rendered' | 'needs_review' (rendered, but check it) | 'failed'.
export async function makeReel({ idea, outDir, override = {}, llm = null, tracker = null, sources = defaultSources, probe = defaultProbe, render = defaultRender, opts = {} }) {
  const workDir = path.join(outDir, 'work', idea.id);
  const entry = { id: idea.id, overlayText: idea.overlayText, caption: idea.caption, status: 'failed', notes: [], clip: null, music: null, output: null };
  try {
    // Downloads and captions left by an earlier run of this idea must not be reused for a different video.
    fs.rmSync(workDir, { recursive: true, force: true });
    let candidate;
    let section = null;
    let captions = null;
    let libraryVideo = null;
    if (override.url || override.file) {
      candidate = { url: override.url || null, title: '', channel: '', duration: null };
      if (override.url) captions = await sources.fetchCaptions(override.url, path.join(workDir, 'captions'), opts);
    } else {
      // Clip libraries come first; anything they cannot supply falls back to the YouTube search.
      let library = null;
      try {
        library = sources.findLibraryClip ? await sources.findLibraryClip(idea, workDir, opts) : null;
      } catch {
        library = null;
      }
      const chosen = library || await chooseClip({ idea, workDir, sources, llm, tracker, opts });
      ({ candidate, section, captions } = chosen);
      libraryVideo = library?.videoPath || null;
      if (!candidate) {
        entry.notes.push(chosen.candidates.length
          ? 'No search result could be matched to the start and end cues. Rerun with --url, --start and --end.'
          : `No video under ${sources.MAX_VIDEO_SECONDS / 60} minutes found for "${idea.clip.searchQuery}".`);
        entry.candidates = chosen.candidates.map((c) => ({ url: c.url, title: c.title, duration: c.duration }));
        return entry;
      }
    }

    const videoPath = override.file || libraryVideo || await sources.downloadVideo(candidate.url, workDir, opts);
    const source = await probe(videoPath, opts);
    if (override.start != null || override.end != null) {
      const start = override.start ?? 0;
      section = { ...clampSection(start, override.end ?? start + 12, source.duration), method: 'manual' };
    } else if (!section) {
      // A library clip is already cut to the quoted line, so it is used whole.
      section = libraryVideo && source.duration <= MAX_SECONDS
        ? { ...clampSection(0, source.duration, source.duration), method: 'quote_clip' }
        : findSection({ words: captions ? captionWords(captions) : [], clip: idea.clip, duration: source.duration });
      if (!section) {
        entry.notes.push('Could not place the section in this video. Rerun with --start and --end.');
        return entry;
      }
    }
    if (source.duration && section.end > source.duration) section = { ...section, ...clampSection(section.start, source.duration, source.duration) };
    entry.clip = { url: candidate.url || null, title: candidate.title, channel: candidate.channel, start: section.start, end: section.end, method: section.method };
    if (!['both_cues', 'manual', 'quote_clip'].includes(section.method)) {
      entry.notes.push({
        start_cue: 'Only the start cue was found in the captions; the end is a fixed length after it.',
        end_cue: 'Only the end cue was found in the captions; the start is a fixed length before it.',
        gif: `The clip is a ${candidate.channel} GIF picked from its tags; check it is the right moment.`,
        whole_video: 'The cues were not found in captions; the whole short video was used.',
        model: 'The section was placed by the model from the transcript, not by an exact caption match.',
      }[section.method]);
    }

    let { mode } = idea.audio;
    let musicPath = null;
    if (mode !== 'clip_audio' && idea.audio.music) {
      const song = override.music ? { ...idea.audio.music, file: override.music } : await sources.findSong(idea.audio.music, opts);
      if (song) {
        musicPath = song.file || await sources.downloadFile(song.previewUrl, path.join(workDir, 'music.m4a'), opts);
        entry.music = { track: song.track, artist: song.artist, url: song.url || null };
      } else {
        entry.notes.push(`Song not found: ${idea.audio.music.track} by ${idea.audio.music.artist}. ${source.hasAudio ? "The clip's own sound was used" : 'The clip is silent, so the video has no sound'}; rerun with --music <file>.`);
        mode = 'clip_audio';
      }
    }

    // Subtitles whenever the clip's own sound is heard; they come from the video's captions, so they cost no tokens.
    let subtitles = [];
    if (source.hasAudio && (mode !== 'music_only' || !musicPath)) {
      subtitles = captions ? subtitleLines(captions, section.start, section.end) : [];
      if (!captions) entry.notes.push('This video has no captions, so no subtitles were added.');
    }
    entry.subtitles = subtitles.length;
    const musicVolume = override.musicVolume ?? idea.audio.musicVolume;

    entry.output = await render({
      overlayText: idea.overlayText, workDir, outputPath: path.join(outDir, `${idea.id}.mp4`),
      videoPath, musicPath, start: section.start, end: section.end, mode, source, subtitles, ...(musicVolume ? { musicVolume } : {}), ...opts,
    });
    entry.status = entry.notes.length ? 'needs_review' : 'rendered';
  } catch (err) {
    entry.notes.push(err.message);
  }
  return entry;
}

export function renderManifestReport(entries) {
  const lines = ['# Rendered Reels', '', 'Check every video and its usage rights before posting. Clips come from YouTube uploads and songs from iTunes previews.', ''];
  for (const e of entries) {
    lines.push(`## ${e.id}: ${e.overlayText}`, '', `- **Status:** ${e.status.replace('_', ' ')}`);
    if (e.output) lines.push(`- **File:** ${path.basename(e.output)}`);
    if (e.clip) lines.push(`- **Clip:** ${e.clip.url || 'local file'}${e.clip.title ? ` (${e.clip.title})` : ''}, ${e.clip.start}s to ${e.clip.end}s`);
    if (e.music) lines.push(`- **Song:** ${e.music.track} by ${e.music.artist}`);
    if (e.subtitles) lines.push(`- **Subtitles:** ${e.subtitles} lines from the video's captions`);
    for (const n of e.notes) lines.push(`- **Note:** ${n}`);
    for (const c of e.candidates || []) lines.push(`- **Candidate:** ${c.url} (${c.title}, ${c.duration}s)`);
    lines.push(`- **Caption:** ${e.caption}`, '');
  }
  return lines.join('\n');
}

export function loadIdeas(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ideas = Array.isArray(data) ? data : data.ideas;
  if (!Array.isArray(ideas) || !ideas.length) throw new Error(`${file} has no ideas`);
  // Ids become file and folder names.
  const ids = new Set();
  for (const idea of ideas) {
    if (typeof idea?.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(idea.id)) throw new Error(`Idea id ${JSON.stringify(idea?.id)} may only contain letters, digits, "-" and "_"`);
    if (ids.has(idea.id)) throw new Error(`Duplicate idea id "${idea.id}"`);
    ids.add(idea.id);
  }
  return ideas;
}
