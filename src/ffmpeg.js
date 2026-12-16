import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function buildFfmpegArgs(inputPath, outputPath) {
  return [
    '-y',
    '-i', inputPath,
    '-t', '60',
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'medium',
    '-movflags', '+faststart',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    outputPath,
  ];
}

export function normalizeVideo({ inputPath, outputPath, ffmpegPath = 'ffmpeg' }) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}.mp4`;
  const args = buildFfmpegArgs(inputPath, tmpPath);

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      fs.rmSync(tmpPath, { force: true });
      reject(new Error(`Failed to start ffmpeg (${ffmpegPath}): ${err.message}`));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        fs.rmSync(tmpPath, { force: true });
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
        return;
      }
      try {
        fs.renameSync(tmpPath, outputPath);
        resolve(outputPath);
      } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        reject(err);
      }
    });
  });
}
