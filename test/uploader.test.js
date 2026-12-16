import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import {
  openDb,
  createJobsForUpload,
  getJob,
  listJobs,
  recordJobFailure,
  retryJobNow,
} from '../src/db.js';
import { buildFfmpegArgs, normalizeVideo } from '../src/ffmpeg.js';
import { uploadToYouTube } from '../src/uploaders/youtube.js';
import { uploadToInstagram } from '../src/uploaders/instagram.js';
import { processNextJob } from '../src/worker.js';
import { createApp } from '../src/app.js';

function makeTempConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipping-test-'));
  return {
    root,
    config: loadConfig({
      APP_ROOT: root,
      DB_PATH: './data/test.db',
      UPLOADS_DIR: './uploads',
      PROCESSED_DIR: './processed',
      PUBLIC_BASE_URL: 'https://tunnel.example.com',
      WORKER_MAX_ATTEMPTS: '2',
      WORKER_RETRY_BASE_MS: '1000',
      YOUTUBE_CLIENT_ID: 'yt-client-id',
      YOUTUBE_CLIENT_SECRET: 'yt-client-secret',
      YOUTUBE_REFRESH_TOKEN: 'yt-refresh-token',
      IG_ACCESS_TOKEN: 'ig-token',
      IG_USER_ID: '17841400000000000',
      IG_POLL_INTERVAL_MS: '1',
      IG_POLL_TIMEOUT_MS: '5000',
    }),
  };
}

test('buildFfmpegArgs enforces 9:16 vertical, <=60s, H.264/AAC', () => {
  const args = buildFfmpegArgs('/in.mov', '/out.mp4');
  assert.ok(args.includes('-t'));
  assert.equal(args[args.indexOf('-t') + 1], '60');
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.match(args[args.indexOf('-vf') + 1], /1080:1920/);
});

test('normalizeVideo produces a valid MP4 using ffmpeg', async (t) => {
  const check = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (check.status !== 0) {
    t.skip('ffmpeg not installed');
    return;
  }

  const { root } = makeTempConfig();
  try {
    const inputPath = path.join(root, 'input.mp4');
    const outputPath = path.join(root, 'processed', 'out.mp4');
    const gen = spawnSync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-t', '1',
      '-c:v', 'libx264', '-c:a', 'aac',
      inputPath,
    ], { stdio: 'pipe' });
    assert.equal(gen.status, 0, gen.stderr.toString());

    await normalizeVideo({ inputPath, outputPath });
    assert.ok(fs.existsSync(outputPath));
    assert.ok(fs.statSync(outputPath).size > 1000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uploadToYouTube uses googleapis resumable videos.insert with OAuth2', async () => {
  const { root, config } = makeTempConfig();
  try {
    const videoPath = path.join(root, 'clip.mp4');
    fs.writeFileSync(videoPath, 'fake-mp4-data');

    let capturedCreds;
    let capturedInsertArgs;
    const mockGoogle = {
      auth: {
        OAuth2: class {
          setCredentials(creds) {
            capturedCreds = creds;
          }
        },
      },
      youtube: () => ({
        videos: {
          insert: async (params) => {
            capturedInsertArgs = params;
            for await (const _chunk of params.media.body) {
              // drain stream cleanly before temp dir cleanup
            }
            return { data: { id: 'abc123XYZ' } };
          },
        },
      }),
    };

    const res = await uploadToYouTube({
      videoPath,
      title: 'Test Short',
      description: 'Hello world',
      config,
      googleLib: mockGoogle,
    });

    assert.equal(capturedCreds.refresh_token, 'yt-refresh-token');
    assert.equal(capturedInsertArgs.requestBody.snippet.title, 'Test Short');
    assert.match(capturedInsertArgs.requestBody.snippet.description, /#Shorts/);
    assert.equal(res.remoteId, 'abc123XYZ');
    assert.equal(res.remoteUrl, 'https://youtube.com/shorts/abc123XYZ');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uploadToInstagram creates REELS container, polls status, and publishes', async () => {
  const { root, config } = makeTempConfig();
  try {
    const calls = [];
    const mockFetch = async (url, options) => {
      calls.push({ url, method: options?.method, body: options?.body });
      if (url.endsWith('/media')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'container_1' }) };
      }
      if (url.includes('/container_1')) {
        const status = calls.length === 2 ? 'IN_PROGRESS' : 'FINISHED';
        return { ok: true, status: 200, text: async () => JSON.stringify({ status_code: status }) };
      }
      if (url.endsWith('/media_publish')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'ig_media_99' }) };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await uploadToInstagram({
      videoUrl: 'https://tunnel.example.com/processed/u1.mp4',
      caption: 'My Reel',
      config,
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });

    assert.equal(res.remoteId, 'ig_media_99');
    assert.equal(res.remoteUrl, 'https://www.instagram.com/reel/ig_media_99/');
    assert.equal(calls.length, 4);
    assert.match(calls[0].body, /media_type=REELS/);
    assert.match(calls[3].body, /creation_id=container_1/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker isolates per-platform failures and normalizes once per upload', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);
  try {
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    const uploadPath = path.join(config.uploadsDir, 'u1.mp4');
    fs.writeFileSync(uploadPath, 'raw-video');

    const [ytId, igId] = createJobsForUpload(db, {
      uploadId: 'u1',
      platforms: ['youtube', 'instagram'],
      title: 'Clip 1',
      description: 'Desc',
      originalFilename: 'clip.mp4',
      uploadPath,
      maxAttempts: 2,
    });

    let normalizeCalls = 0;
    const normalizeVideoImpl = async ({ outputPath }) => {
      normalizeCalls += 1;
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'normalized-mp4');
      return outputPath;
    };

    // First job (YouTube) fails -> scheduled for retry (pending, attempts=1)
    const ytRes = await processNextJob({
      db,
      config,
      normalizeVideoImpl,
      uploadToYouTubeImpl: async () => {
        throw new Error('YouTube quota exceeded');
      },
      uploadToInstagramImpl: async () => ({ remoteId: 'ig1', remoteUrl: 'https://instagram.com/reel/ig1/' }),
      logger: {},
    });
    assert.equal(ytRes.jobId, ytId);
    assert.equal(ytRes.status, 'pending');
    assert.equal(getJob(db, ytId).attempts, 1);

    // Second job (Instagram) succeeds immediately and reuses normalized file!
    const igRes = await processNextJob({
      db,
      config,
      normalizeVideoImpl,
      uploadToYouTubeImpl: async () => {
        throw new Error('should not run');
      },
      uploadToInstagramImpl: async ({ videoUrl }) => {
        assert.equal(videoUrl, 'https://tunnel.example.com/processed/u1.mp4');
        return { remoteId: 'ig1', remoteUrl: 'https://www.instagram.com/reel/ig1/' };
      },
      logger: {},
    });
    assert.equal(igRes.jobId, igId);
    assert.equal(igRes.status, 'completed');
    assert.equal(normalizeCalls, 1);
    assert.equal(getJob(db, igId).status, 'completed');
    assert.equal(getJob(db, ytId).status, 'pending');

    // Manual failure + retry helper
    recordJobFailure(db, ytId, 'second failure', 1000);
    assert.equal(getJob(db, ytId).status, 'failed');
    assert.equal(retryJobNow(db, ytId), true);
    assert.equal(getJob(db, ytId).status, 'pending');
    assert.equal(getJob(db, ytId).attempts, 0);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Express app streams multipart uploads, serves /processed, and exposes job API', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);
  const app = createApp({ db, config });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Upload form HTML
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(await homeRes.text(), /Shorts &amp; Reels Uploader/);

    // Multipart upload via FormData
    const form = new FormData();
    form.append('title', 'Demo Video');
    form.append('description', 'Caption text');
    form.append('platforms', 'youtube');
    form.append('platforms', 'instagram');
    form.append('video', new Blob(['fake-video-bytes'], { type: 'video/mp4' }), 'demo.mp4');

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const body = await uploadRes.json();
    assert.equal(body.jobIds.length, 2);
    assert.ok(fs.existsSync(body.jobs[0].upload_path));

    // List jobs API
    const jobsRes = await fetch(`${baseUrl}/api/jobs`);
    assert.equal(jobsRes.status, 200);
    const jobsJson = await jobsRes.json();
    assert.equal(jobsJson.jobs.length, 2);
    assert.equal(listJobs(db).length, 2);

    // Serve processed file + reject traversal
    const sampleMp4 = path.join(config.processedDir, 'sample.mp4');
    fs.writeFileSync(sampleMp4, 'mp4-content');
    const procRes = await fetch(`${baseUrl}/processed/sample.mp4`);
    assert.equal(procRes.status, 200);
    assert.equal(await procRes.text(), 'mp4-content');

    const badRes = await fetch(`${baseUrl}/processed/not-mp4.txt`);
    assert.equal(badRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
