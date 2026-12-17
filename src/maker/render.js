// Builds the 1080x1920 Reel: the clip in its own shape over a blurred copy of itself, the text above it, subtitles on it, and the chosen audio.
import fs from 'node:fs';
import path from 'node:path';
import { run } from './sources.js';

const W = 1080;
const H = 1920;
// Instagram's own UI covers roughly the top 250px of a Reel.
const SAFE_TOP = 250;
// The clip keeps its own shape, as wide as the Reel unless that would make it taller than this.
const MAX_CLIP_HEIGHT = 1350;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
export function clipBox({ width, height } = {}) {
  const scale = width && height ? Math.min(W / width, MAX_CLIP_HEIGHT / height) : 0;
  const w = scale ? even(width * scale) : W;
  const h = scale ? even(height * scale) : W;
  return { w, h, top: Math.round((H - h) / 2) };
}
// No text comes closer than this to the left and right edges.
const TEXT_MARGIN = 0.05;
export const MAX_TEXT_WIDTH = Math.round(W * (1 - 2 * TEXT_MARGIN));
const SUBTITLE_FONT_SIZE = 48;
const BORDER = { overlay: 5, subtitle: 4 };
const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  'C:/Windows/Fonts/arialbd.ttf',
];

export function findFont(env = process.env) {
  if (env.REEL_FONT_FILE) return env.REEL_FONT_FILE;
  return FONT_CANDIDATES.find((f) => fs.existsSync(f)) || null;
}

// Word-wraps the overlay text; the font shrinks when the text would need more than four lines.
export function layoutText(text) {
  for (const [fontSize, maxChars] of [[68, 24], [56, 30], [46, 36]]) {
    const lines = [];
    for (const word of String(text).trim().split(/\s+/).filter(Boolean)) {
      const last = lines[lines.length - 1];
      if (last && `${last} ${word}`.length <= maxChars) lines[lines.length - 1] = `${last} ${word}`;
      else lines.push(word);
    }
    if (lines.length <= 4 || fontSize === 46) return { fontSize, lines };
  }
  return null;
}

export async function probe(file, { ffprobe = 'ffprobe', exec = run } = {}) {
  const info = JSON.parse(await exec(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
  const video = (info.streams || []).find((s) => s.codec_type === 'video');
  if (!video) throw new Error(`No video stream in ${file}`);
  // A phone video stored sideways is turned upright by ffmpeg, so its shape is reported as shown.
  const rotation = Number(video.side_data_list?.find((d) => d.rotation != null)?.rotation ?? video.tags?.rotate ?? 0);
  const sideways = Math.abs(rotation) % 180 === 90;
  return {
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    duration: Number(info.format?.duration) || null,
    hasAudio: (info.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

// ffmpeg filter values: escape the characters the filtergraph parser treats specially.
const esc = (s) => String(s).replace(/\\/g, '/').replace(/([:'])/g, '\\$1');

const fontArg = (fontFile) => (fontFile ? `fontfile='${esc(fontFile)}'` : 'font=Sans');
const drawText = ({ fontFile, file, fontSize, border, x, y }) => `drawtext=${fontArg(fontFile)}:textfile='${esc(file)}':expansion=none:fontsize=${fontSize}:fontcolor=white:borderw=${border}:bordercolor=black:x=${x}:y=${y}`;

// Draws every line on a blank canvas and reads back how wide the widest one is, in pixels.
export function buildMeasureArgs({ textFiles, fontSize, fontFile = null, border }) {
  const lineH = Math.round(fontSize * 1.5);
  const draw = textFiles.map((file, i) => drawText({ fontFile, file, fontSize, border, x: 20, y: 20 + i * lineH }));
  return ['-hide_banner', '-f', 'lavfi', '-i', `color=c=black:s=${W * 4}x${40 + textFiles.length * lineH}:d=1`, '-vf', `${draw.join(',')},bbox`, '-frames:v', '1', '-f', 'null', '-'];
}

// The font size at which the widest line fits inside the margins (the given size when it already does, or cannot be measured).
export function fitFontSize(fontSize, bboxLog) {
  const w = Number(/\bw:(\d+)/.exec(String(bboxLog || ''))?.[1]);
  return w > MAX_TEXT_WIDTH ? Math.floor((fontSize * MAX_TEXT_WIDTH) / w) : fontSize;
}

// Loudness of the clip's own sound when a song is mixed in (LUFS).
const CLIP_LUFS = -16;
export const DEFAULT_MUSIC_VOLUME = 35;

// `textFiles` holds one file per on-screen text line and each subtitle has its own `file` (so text never needs escaping).
// `musicVolume` is the song's level as a percentage of the clip's own sound, used when both are heard.
export function buildRenderArgs({ videoPath, musicPath = null, outputPath, start, end, mode, source, textFiles, fontSize, fontFile = null, musicVolume = DEFAULT_MUSIC_VOLUME, subtitles = [], subtitleFontSize = SUBTITLE_FONT_SIZE }) {
  const duration = Number((end - start).toFixed(2));
  const lineH = Math.round(fontSize * 1.3);
  // The text sits just above the clip, or over its top when there are many lines.
  const box = clipBox(source);
  const textTop = Math.max(SAFE_TOP, Math.round(box.top - textFiles.length * lineH - 40));
  const draw = textFiles.map((file, i) => drawText({ fontFile, file, fontSize, border: BORDER.overlay, x: '(w-text_w)/2', y: textTop + i * lineH }));
  // Subtitles sit on the bottom of the clip, clear of Instagram's caption and buttons.
  const subY = Math.round(box.top + box.h - subtitleFontSize * 1.3 - 40);
  for (const sub of subtitles) draw.push(`${drawText({ fontFile, file: sub.file, fontSize: subtitleFontSize, border: BORDER.subtitle, x: '(w-text_w)/2', y: subY })}:enable='between(t,${sub.start},${sub.end})'`);
  const video = [
    `[0:v]fps=30,split[bgsrc][fgsrc]`,
    `[bgsrc]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:4,eq=brightness=-0.2[bg]`,
    `[fgsrc]scale=${box.w}:${box.h}[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1${draw.length ? `,${draw.join(',')}` : ''}[v]`,
  ];

  const useMusic = musicPath && mode !== 'clip_audio';
  const useClip = source.hasAudio && (mode !== 'music_only' || !useMusic);
  const fade = `afade=t=out:st=${Math.max(0, duration - 0.5).toFixed(2)}:d=0.5`;
  const inputs = ['-ss', String(start), '-t', String(duration), '-i', videoPath];
  let audio;
  if (useMusic) inputs.push('-t', String(duration), '-i', musicPath);
  // Both tracks are brought to a set loudness first, so the song's volume means the same whatever the levels of the source files.
  if (useMusic && useClip) {
    const level = (lufs) => `loudnorm=I=${lufs}:TP=-2:LRA=11,aresample=44100,aformat=channel_layouts=stereo`;
    const musicLufs = Number((CLIP_LUFS + 20 * Math.log10(Math.min(100, Math.max(5, musicVolume)) / 100)).toFixed(1));
    audio = `[0:a]${level(CLIP_LUFS)}[ca];[1:a]${level(musicLufs)}[ma];[ca][ma]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.9,${fade}[a]`;
  }
  else if (useMusic) audio = `[1:a]aresample=44100,${fade}[a]`;
  else if (useClip) audio = `[0:a]aresample=44100,${fade}[a]`;
  else {
    inputs.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=44100:cl=stereo');
    audio = '[1:a]anull[a]';
  }

  return [
    '-y', ...inputs,
    '-filter_complex', [...video, audio].join(';'),
    '-map', '[v]', '-map', '[a]',
    '-t', String(duration),
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '20', '-movflags', '+faststart',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
    outputPath,
  ];
}

export async function renderReel({ overlayText, workDir, outputPath, ffmpeg = 'ffmpeg', exec = run, fontFile = findFont(), subtitles = [], ...rest }) {
  const { fontSize: wantedSize, lines } = layoutText(overlayText);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // ffmpeg runs inside the work folder and gets bare text file names, so no folder name has to survive filter escaping.
  const textFiles = lines.map((line, i) => {
    fs.writeFileSync(path.join(workDir, `text-${i}.txt`), line);
    return `text-${i}.txt`;
  });
  // Encode to a temporary file so a cancelled or failed redo keeps the previous video.
  const tmpPath = path.join(path.resolve(workDir), 'render.mp4');
  const abs = (p) => (p ? path.resolve(p) : p);
  // The font is copied next to the text files for the same reason.
  let font = null;
  // A font file that does not exist falls back to the system font, as ffmpeg itself does.
  if (fontFile && fs.existsSync(fontFile)) {
    font = `font${path.extname(fontFile).replace(/[^.A-Za-z0-9]/g, '')}`;
    fs.copyFileSync(fontFile, path.join(workDir, font));
  }
  // A bare command name is looked up on PATH; one given as a relative path is relative to where the tool was started.
  const bin = /[\\/]/.test(ffmpeg) ? path.resolve(ffmpeg) : ffmpeg;
  const subs = subtitles.map((sub, i) => {
    fs.writeFileSync(path.join(workDir, `sub-${i}.txt`), sub.text);
    return { ...sub, file: `sub-${i}.txt` };
  });
  // Shrinks a font until its widest line is inside the side margins.
  const fit = async (files, size, border) => (files.length
    ? fitFontSize(size, await exec(bin, buildMeasureArgs({ textFiles: files, fontSize: size, fontFile: font, border }), { cwd: workDir, output: 'stderr' }))
    : size);
  const fontSize = await fit(textFiles, wantedSize, BORDER.overlay);
  const subtitleFontSize = await fit(subs.map((sub) => sub.file), SUBTITLE_FONT_SIZE, BORDER.subtitle);
  await exec(bin, buildRenderArgs({ ...rest, videoPath: abs(rest.videoPath), musicPath: abs(rest.musicPath), outputPath: tmpPath, textFiles, fontSize, fontFile: font, subtitles: subs, subtitleFontSize }), { cwd: workDir });
  fs.renameSync(tmpPath, outputPath);
  return outputPath;
}
