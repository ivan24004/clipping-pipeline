import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import {
  openDb,
  claimNextDueJob,
  setProcessedPathForUpload,
  markJobUploading,
  markJobCompleted,
  recordJobFailure,
  getOAuthToken,
} from './db.js';
import { normalizeVideo } from './ffmpeg.js';
import { uploadToYouTube } from './uploaders/youtube.js';
import { uploadToInstagram } from './uploaders/instagram.js';

export function resolveCredentials(db, job, config) {
  const stored = getOAuthToken(db, job.platform);
  if (job.platform === 'youtube') {
    return {
      clientId: config.youtube.clientId,
      clientSecret: config.youtube.clientSecret,
      redirectUri: config.youtube.redirectUri,
      refreshToken: stored?.refresh_token || config.youtube.refreshToken,
      accessToken: stored?.access_token || undefined,
    };
  }
  if (job.platform === 'instagram') {
    return {
      accessToken: stored?.access_token || config.instagram.accessToken,
      igUserId: stored?.platform_uid || config.instagram.userId,
    };
  }
  throw new Error(`Unsupported platform: ${job.platform}`);
}

export async function processNextJob({
  db,
  config,
  normalizeVideoImpl = normalizeVideo,
  uploadToYouTubeImpl = uploadToYouTube,
  uploadToInstagramImpl = uploadToInstagram,
  logger = console,
}) {
  const job = claimNextDueJob(db);
  if (!job) return null;

  try {
    const processedFilename = `${job.upload_id}.mp4`;
    const processedPath = job.processed_path || path.join(config.processedDir, processedFilename);

    if (!fs.existsSync(processedPath)) {
      logger.info?.(`[worker] job=${job.id} normalizing ${job.upload_path} -> ${processedPath}`);
      await normalizeVideoImpl({
        inputPath: job.upload_path,
        outputPath: processedPath,
        ffmpegPath: config.ffmpegPath,
      });
    }
    setProcessedPathForUpload(db, job.upload_id, processedPath);

    markJobUploading(db, job.id);
    const credentials = resolveCredentials(db, job, config);

    let result;
    if (job.platform === 'youtube') {
      logger.info?.(`[worker] job=${job.id} uploading to YouTube Shorts`);
      result = await uploadToYouTubeImpl({
        videoPath: processedPath,
        title: job.title,
        description: job.description,
        credentials,
        config,
      });
    } else if (job.platform === 'instagram') {
      if (!config.publicBaseUrl) {
        throw new Error('PUBLIC_BASE_URL is required for Instagram Reels uploads so IG can fetch /processed/<filename>');
      }
      const videoUrl = `${config.publicBaseUrl}/processed/${encodeURIComponent(path.basename(processedPath))}`;
      const caption = [job.title, job.description].filter(Boolean).join('\n\n');
      logger.info?.(`[worker] job=${job.id} uploading to Instagram Reels (${videoUrl})`);
      result = await uploadToInstagramImpl({
        videoUrl,
        caption,
        credentials,
        config,
      });
    } else {
      throw new Error(`Unsupported platform: ${job.platform}`);
    }

    markJobCompleted(db, job.id, result);
    logger.info?.(`[worker] job=${job.id} completed (${result.remoteUrl})`);
    return { jobId: job.id, status: 'completed', ...result };
  } catch (err) {
    const updated = recordJobFailure(db, job.id, err.message, config.workerRetryBaseMs);
    logger.error?.(
      `[worker] job=${job.id} (${job.platform}) attempt ${updated.attempts}/${updated.max_attempts} failed: ${err.message}`
    );
    return { jobId: job.id, status: updated.status, error: err.message };
  }
}

export function startWorker({ db, config, logger = console, ...deps }) {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  fs.mkdirSync(config.processedDir, { recursive: true });

  let running = false;
  let stopped = false;

  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      while (!stopped) {
        const res = await processNextJob({ db, config, logger, ...deps });
        if (!res) break;
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, config.workerPollIntervalMs);
  tick();

  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  const worker = startWorker({ db, config });
  console.log(`[worker] started (polling every ${config.workerPollIntervalMs}ms)`);

  const shutdown = () => {
    worker.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
