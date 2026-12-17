// Builds the 1080x1920 Reel: the clip centered over a blurred copy of itself, the text above it, and the chosen audio.
import fs from 'node:fs';
import path from 'node:path';
import { run } from './sources.js';

const W = 1080;
const H = 1920;
// Instagram's own UI covers roughly the top 250px of a Reel.
const SAFE_TOP = 250;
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
  return {
    width: video.width,
    height: video.height,
    duration: Number(info.format?.duration) || null,
    hasAudio: (info.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

// ffmpeg filter values: escape the characters the filtergraph parser treats specially.
const esc = (s) => String(s).replace(/\\/g, '/').replace(/([:'])/g, '\\$1');

// `textFiles` holds one file per text line (so the text itself never needs escaping).
// Loudness of the clip's own sound when a song is mixed in (LUFS); the song sits `musicBelowClip` LU under it.
const CLIP_LUFS = -16;

export function buildRenderArgs({ videoPath, musicPath = null, outputPath, start, end, mode, source, textFiles, fontSize, fontFile = null, musicBelowClip = 4 }) {
  const duration = Number((end - start).toFixed(2));
  const fgH = Math.min(H, Math.round((W * source.height) / source.width / 2) * 2);
  const fgTop = (H - fgH) / 2;
  const lineH = Math.round(fontSize * 1.3);
  // The text sits just above the clip, or over its top when the clip fills the frame.
  const textTop = Math.max(SAFE_TOP, Math.round(fgTop - textFiles.length * lineH - 40));
  const font = fontFile ? `fontfile='${esc(fontFile)}'` : 'font=Sans';
  const draw = textFiles.map((f, i) => `drawtext=${font}:textfile='${esc(f)}':expansion=none:fontsize=${fontSize}:fontcolor=white:borderw=5:bordercolor=black:x=(w-text_w)/2:y=${textTop + i * lineH}`);
  const video = [
    `[0:v]fps=30,split[bgsrc][fgsrc]`,
    `[bgsrc]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:4,eq=brightness=-0.2[bg]`,
    `[fgsrc]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1${draw.length ? `,${draw.join(',')}` : ''}[v]`,
  ];

  const useMusic = musicPath && mode !== 'clip_audio';
  const useClip = source.hasAudio && (mode !== 'music_only' || !useMusic);
  const fade = `afade=t=out:st=${Math.max(0, duration - 0.5).toFixed(2)}:d=0.5`;
  const inputs = ['-ss', String(start), '-t', String(duration), '-i', videoPath];
  let audio;
  if (useMusic) inputs.push('-t', String(duration), '-i', musicPath);
  // Both tracks are brought to a set loudness first, so neither drowns the other whatever the levels of the source files.
  if (useMusic && useClip) {
    const level = (lufs) => `loudnorm=I=${lufs}:TP=-2:LRA=11,aresample=44100,aformat=channel_layouts=stereo`;
    audio = `[0:a]${level(CLIP_LUFS)}[ca];[1:a]${level(CLIP_LUFS - musicBelowClip)}[ma];[ca][ma]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.9,${fade}[a]`;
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

export async function renderReel({ overlayText, workDir, outputPath, ffmpeg = 'ffmpeg', exec = run, fontFile = findFont(), ...rest }) {
  const { fontSize, lines } = layoutText(overlayText);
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
  await exec(bin, buildRenderArgs({ ...rest, videoPath: abs(rest.videoPath), musicPath: abs(rest.musicPath), outputPath: tmpPath, textFiles, fontSize, fontFile: font }), { cwd: workDir });
  fs.renameSync(tmpPath, outputPath);
  return outputPath;
}
