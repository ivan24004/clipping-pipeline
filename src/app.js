import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import {
  createJobsForUpload,
  getJob,
  listJobs,
  retryJobNow,
} from './db.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderIndexPage({ jobs, message, error }) {
  const rows = jobs.length === 0
    ? '<tr><td colspan="7" class="muted">No upload jobs yet.</td></tr>'
    : jobs.map((job) => {
      const link = job.remote_url
        ? `<a href="${escapeHtml(job.remote_url)}" target="_blank" rel="noopener">View</a>`
        : '';
      const retryForm = job.status === 'failed'
        ? `<form method="POST" action="/jobs/${job.id}/retry" style="display:inline"><button type="submit">Retry</button></form>`
        : '';
      return `
        <tr>
          <td>#${job.id}</td>
          <td>${escapeHtml(job.platform)}</td>
          <td>${escapeHtml(job.title)}</td>
          <td><span class="badge status-${escapeHtml(job.status)}">${escapeHtml(job.status)}</span></td>
          <td>${job.attempts}/${job.max_attempts}</td>
          <td class="err">${escapeHtml(job.error || '')}</td>
          <td>${link} ${retryForm}</td>
        </tr>`;
    }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Local Video Uploader — Shorts &amp; Reels</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; color: #111; }
    h1, h2 { margin-bottom: 0.5rem; }
    form.upload { border: 1px solid #ddd; border-radius: 8px; padding: 1.25rem; margin: 1.25rem 0; background: #fafafa; }
    label { display: block; font-weight: 600; margin-top: 0.75rem; }
    input[type="text"], textarea, input[type="file"] { width: 100%; box-sizing: border-box; padding: 0.5rem; margin-top: 0.25rem; }
    .platforms { display: flex; gap: 1.5rem; margin-top: 0.5rem; }
    .platforms label { font-weight: 400; margin-top: 0; display: flex; align-items: center; gap: 0.35rem; }
    button { margin-top: 1rem; padding: 0.55rem 1.1rem; cursor: pointer; }
    .flash { padding: 0.75rem 1rem; border-radius: 6px; margin-bottom: 1rem; }
    .flash.ok { background: #e8f5e9; border: 1px solid #a5d6a7; }
    .flash.err { background: #ffebee; border: 1px solid #ef9a9a; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.92rem; }
    th, td { border-bottom: 1px solid #e5e5e5; text-align: left; padding: 0.5rem; vertical-align: top; }
    .muted { color: #666; }
    .err { color: #b71c1c; max-width: 260px; word-break: break-word; }
    .badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.8rem; background: #eee; }
    .status-completed { background: #c8e6c9; }
    .status-failed { background: #ffcdd2; }
    .status-processing, .status-uploading { background: #bbdefb; }
  </style>
</head>
<body>
  <h1>Shorts &amp; Reels Uploader</h1>
  ${message ? `<div class="flash ok">${escapeHtml(message)}</div>` : ''}
  ${error ? `<div class="flash err">${escapeHtml(error)}</div>` : ''}

  <form class="upload" method="POST" action="/upload" enctype="multipart/form-data">
    <label for="video">Video file</label>
    <input id="video" name="video" type="file" accept="video/*" required />

    <label for="title">Title</label>
    <input id="title" name="title" type="text" required maxlength="100" placeholder="My Short / Reel" />

    <label for="description">Description / Caption</label>
    <textarea id="description" name="description" rows="3" placeholder="Caption and hashtags..."></textarea>

    <label>Target platforms</label>
    <div class="platforms">
      <label><input type="checkbox" name="platforms" value="youtube" checked /> YouTube Shorts</label>
      <label><input type="checkbox" name="platforms" value="instagram" checked /> Instagram Reels</label>
    </div>

    <button type="submit">Upload &amp; Queue</button>
  </form>

  <h2>Recent Jobs</h2>
  <table>
    <thead>
      <tr>
        <th>ID</th>
        <th>Platform</th>
        <th>Title</th>
        <th>Status</th>
        <th>Attempts</th>
        <th>Error</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

export function createApp({ db, config }) {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  fs.mkdirSync(config.processedDir, { recursive: true });

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
      const uploadId = crypto.randomUUID();
      cb(null, `${uploadId}${ext}`);
    },
  });

  const upload = multer({ storage });

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/', (req, res) => {
    const jobs = listJobs(db);
    res.type('html').send(renderIndexPage({
      jobs,
      message: req.query.msg ? String(req.query.msg) : '',
      error: req.query.err ? String(req.query.err) : '',
    }));
  });

  app.post('/upload', upload.single('video'), (req, res) => {
    const wantsJson = req.accepts(['html', 'json']) === 'json';
    const fail = (status, msg) => {
      if (req.file?.path) {
        fs.rmSync(req.file.path, { force: true });
      }
      if (wantsJson) {
        return res.status(status).json({ error: msg });
      }
      return res.redirect(`/?err=${encodeURIComponent(msg)}`);
    };

    if (!req.file) {
      return fail(400, 'Video file is required');
    }

    const title = String(req.body.title || '').trim();
    if (!title) {
      return fail(400, 'Title is required');
    }

    const rawPlatforms = req.body.platforms;
    const platformList = Array.isArray(rawPlatforms)
      ? rawPlatforms
      : rawPlatforms ? [rawPlatforms] : [];
    const validPlatforms = [...new Set(platformList)].filter(
      (p) => p === 'youtube' || p === 'instagram'
    );

    if (validPlatforms.length === 0) {
      return fail(400, 'Select at least one platform (youtube or instagram)');
    }

    const uploadId = path.parse(req.file.filename).name;
    const jobIds = createJobsForUpload(db, {
      uploadId,
      platforms: validPlatforms,
      title,
      description: String(req.body.description || '').trim(),
      originalFilename: req.file.originalname || req.file.filename,
      uploadPath: req.file.path,
      maxAttempts: config.workerMaxAttempts,
    });

    if (wantsJson) {
      return res.status(201).json({
        uploadId,
        jobIds,
        jobs: jobIds.map((id) => getJob(db, id)),
      });
    }
    return res.redirect(`/?msg=${encodeURIComponent(`Queued ${jobIds.length} job(s): #${jobIds.join(', #')}`)}`);
  });

  // Serves normalized videos from ./processed/ for Instagram Graph API (via Cloudflare Tunnel / ngrok)
  app.get('/processed/:filename', (req, res) => {
    const safeName = path.basename(req.params.filename);
    if (safeName !== req.params.filename || !safeName.endsWith('.mp4')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    const filePath = path.resolve(config.processedDir, safeName);
    if (!filePath.startsWith(path.resolve(config.processedDir) + path.sep)) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Processed video not found' });
    }
    res.type('video/mp4');
    return res.sendFile(filePath);
  });

  app.get('/api/jobs', (req, res) => {
    const limit = Math.min(Number(req.query.limit || 50), 200);
    res.json({ jobs: listJobs(db, { limit }) });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = getJob(db, Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    return res.json({ job });
  });

  app.post('/api/jobs/:id/retry', (req, res) => {
    const id = Number(req.params.id);
    const ok = retryJobNow(db, id);
    if (!ok) return res.status(404).json({ error: 'Failed job not found' });
    return res.json({ job: getJob(db, id) });
  });

  app.post('/jobs/:id/retry', (req, res) => {
    const id = Number(req.params.id);
    const ok = retryJobNow(db, id);
    if (!ok) return res.redirect(`/?err=${encodeURIComponent(`Job #${id} cannot be retried`)}`);
    return res.redirect(`/?msg=${encodeURIComponent(`Re-queued job #${id}`)}`);
  });

  return app;
}
