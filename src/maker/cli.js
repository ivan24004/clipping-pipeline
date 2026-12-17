#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createLlmClient, createUsageTracker, loadLlmConfig } from '../agents/llm.js';
import { loadIdeas, makeReel, renderManifestReport } from './make.js';

const USAGE = `Usage: npm run make -- --ideas path/to/ideas.json [options]
  --idea <id>        only this idea (repeatable); default is every idea in the file
  --out <dir>        output folder (default: videos/ next to ideas.json)
  --model-fallback   let the model place the section from the transcript when captions do not match
Fix one idea by hand (needs exactly one --idea):
  --url <youtube url>   use this video instead of searching
  --file <video file>   use a local video file
  --start <seconds> --end <seconds>   the section to use
  --music <audio file>  use a local song file
  --music-volume <5-100>  song level as a percentage of the clip's own sound, when both are heard`;

const { values } = parseArgs({
  options: {
    ideas: { type: 'string' },
    idea: { type: 'string', multiple: true },
    out: { type: 'string' },
    'model-fallback': { type: 'boolean', default: false },
    url: { type: 'string' },
    file: { type: 'string' },
    start: { type: 'string' },
    end: { type: 'string' },
    music: { type: 'string' },
    'music-volume': { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});

if (values.help || !values.ideas) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

try {
  const seconds = (name) => {
    if (values[name] === undefined) return null;
    const n = Number(values[name]);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number of seconds`);
    return n;
  };
  const override = { url: values.url, file: values.file && path.resolve(values.file), start: seconds('start'), end: seconds('end'), music: values.music && path.resolve(values.music), musicVolume: values['music-volume'] === undefined ? null : Number(values['music-volume']) };
  if (override.musicVolume != null && !(override.musicVolume >= 5 && override.musicVolume <= 100)) throw new Error('--music-volume must be between 5 and 100');
  const hasOverride = Object.values(override).some((v) => v != null);
  if (override.start != null && override.end != null && override.end <= override.start) throw new Error('--end must be after --start');
  for (const f of [override.file, override.music]) if (f && !fs.existsSync(f)) throw new Error(`File not found: ${f}`);

  let ideas = loadIdeas(values.ideas);
  if (values.idea) {
    const missing = values.idea.filter((id) => !ideas.some((i) => i.id === id));
    if (missing.length) throw new Error(`No such idea in ${values.ideas}: ${missing.join(', ')}`);
    ideas = ideas.filter((i) => values.idea.includes(i.id));
  }
  if (hasOverride && ideas.length !== 1) throw new Error('--url, --file, --start, --end, --music and --music-volume apply to one idea; pass exactly one --idea');

  const outDir = path.resolve(values.out || path.join(path.dirname(values.ideas), 'videos'));
  const opts = { ytDlp: process.env.YT_DLP_PATH || 'yt-dlp', ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg', ffprobe: process.env.FFPROBE_PATH || 'ffprobe', cookies: process.env.YT_COOKIES_FILE ? path.resolve(process.env.YT_COOKIES_FILE) : null };
  let llm = null;
  let tracker = null;
  if (values['model-fallback']) {
    const base = loadLlmConfig();
    const llmConfig = { ...base, model: process.env.MAKER_LLM_MODEL || base.model };
    llm = createLlmClient(llmConfig);
    tracker = createUsageTracker(llmConfig);
  }

  // Entries from earlier runs are kept, so one idea can be redone without losing the rest.
  const manifestPath = path.join(outDir, 'manifest.json');
  const byId = new Map((fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).reels : []).map((e) => [e.id, e]));
  fs.mkdirSync(outDir, { recursive: true });
  for (const idea of ideas) {
    console.log(`${idea.id}: ${idea.overlayText}`);
    const entry = await makeReel({ idea, outDir, override, llm, tracker, opts });
    byId.set(entry.id, entry);
    console.log(`  ${entry.status.replace('_', ' ')}${entry.notes.length ? `: ${entry.notes.join(' ')}` : ''}`);
    const reels = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(manifestPath, JSON.stringify({ reels }, null, 2));
    fs.writeFileSync(path.join(outDir, 'report.md'), renderManifestReport(reels));
  }
  if (tracker) console.log(`Model tokens used: ${tracker.summary().totalTokens}`);
  console.log(`Saved to ${outDir}`);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
