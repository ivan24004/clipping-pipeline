import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { createAuthMiddleware } from './auth.js';
import {
  createAccount,
  createJobsForUpload,
  deleteAccount,
  getAccountSummary,
  getJob,
  listAccounts,
  listJobs,
  retryJobNow,
  upsertAccount,
} from './db.js';
import {
  buildInstagramAuthUrl,
  buildYouTubeAuthUrl,
  createOAuthStateStore,
  exchangeInstagramCode,
  exchangeYouTubeCode,
} from './oauth.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatExpiry(tokenExpiry) {
  if (!tokenExpiry) return '<span class="muted">—</span>';
  const iso = tokenExpiry.includes('T') ? tokenExpiry : `${tokenExpiry.replace(' ', 'T')}Z`;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return escapeHtml(tokenExpiry);
  const daysLeft = Math.ceil((ts - Date.now()) / (24 * 60 * 60 * 1000));
  const suffix = daysLeft < 0
    ? ' <span class="err">(expired)</span>'
    : daysLeft <= 7
      ? ` <span class="warn">(${daysLeft}d left)</span>`
      : ` <span class="muted">(${daysLeft}d left)</span>`;
  return `${escapeHtml(tokenExpiry)}${suffix}`;
}

const SHARED_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; color: #111; }
  nav { display: flex; gap: 1.25rem; margin-bottom: 1.5rem; padding-bottom: 0.75rem; border-bottom: 1px solid #e5e5e5; }
  nav a { text-decoration: none; color: #0b57d0; font-weight: 600; }
  nav a.active { color: #111; text-decoration: underline; }
  h1, h2, h3 { margin-bottom: 0.5rem; }
  .card { border: 1px solid #ddd; border-radius: 8px; padding: 1.25rem; margin: 1.25rem 0; background: #fafafa; }
  label { display: block; font-weight: 600; margin-top: 0.75rem; }
  input[type="text"], input[type="password"], textarea, select, input[type="file"] { width: 100%; box-sizing: border-box; padding: 0.5rem; margin-top: 0.25rem; }
  .platform-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem; margin-top: 0.75rem; }
  .platform-box { border: 1px solid #e0e0e0; border-radius: 6px; padding: 0.85rem; background: #fff; }
  .platform-box label.check { font-weight: 600; margin-top: 0; display: flex; align-items: center; gap: 0.4rem; }
  button { margin-top: 0.85rem; padding: 0.5rem 1rem; cursor: pointer; }
  button.danger { background: #ffebee; border: 1px solid #ef9a9a; color: #b71c1c; margin-top: 0; }
  .flash { padding: 0.75rem 1rem; border-radius: 6px; margin-bottom: 1rem; }
  .flash.ok { background: #e8f5e9; border: 1px solid #a5d6a7; }
  .flash.err { background: #ffebee; border: 1px solid #ef9a9a; }
  table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.92rem; }
  th, td { border-bottom: 1px solid #e5e5e5; text-align: left; padding: 0.5rem; vertical-align: top; }
  .muted { color: #666; }
  .warn { color: #b45309; font-weight: 600; }
  .err { color: #b71c1c; max-width: 260px; word-break: break-word; }
  .badge { display: inline-block; padding: 0.15rem 0.5rem; border-radius: 999px; font-size: 0.8rem; background: #eee; }
  .status-completed, .status-active { background: #c8e6c9; }
  .status-failed, .status-error, .status-expired, .status-revoked { background: #ffcdd2; }
  .status-expiring { background: #ffe0b2; }
  .status-processing, .status-uploading { background: #bbdefb; }
  .inline-form { display: flex; gap: 0.5rem; align-items: end; flex-wrap: wrap; }
  .inline-form input { width: auto; flex: 1; min-width: 180px; }
`;

function renderNav(active) {
  return `<nav>
    <a href="/" class="${active === 'upload' ? 'active' : ''}">Upload</a>
    <a href="/accounts" class="${active === 'accounts' ? 'active' : ''}">Accounts</a>
  </nav>`;
}

function renderAccountOptions(accounts, fallbackLabel, includeEnvFallback = false) {
  if (accounts.length === 0) {
    return `<option value="">${escapeHtml(fallbackLabel)}</option>`;
  }
  const saved = accounts.map((acc) => {
    const suffix = acc.status !== 'active' ? ` [${acc.status}]` : '';
    return `<option value="${acc.id}">${escapeHtml(acc.label)}${escapeHtml(suffix)}</option>`;
  });
  if (includeEnvFallback) {
    saved.push(`<option value="">${escapeHtml(fallbackLabel)}</option>`);
  }
  return saved.join('');
}

function renderIndexPage({
  jobs,
  youtubeAccounts,
  instagramAccounts,
  hasEnvYouTube,
  hasEnvInstagram,
  message,
  error,
}) {
  const rows = jobs.length === 0
    ? '<tr><td colspan="8" class="muted">No upload jobs yet.</td></tr>'
    : jobs.map((job) => {
      const link = job.remote_url
        ? `<a href="${escapeHtml(job.remote_url)}" target="_blank" rel="noopener">View</a>`
        : '';
      const retryForm = job.status === 'failed'
        ? `<form method="POST" action="/jobs/${job.id}/retry" style="display:inline"><button type="submit" style="margin-top:0">Retry</button></form>`
        : '';
      const accountDisplay = job.account_label
        ? escapeHtml(job.account_label)
        : '<span class="muted">default (.env)</span>';
      return `
        <tr>
          <td>#${job.id}</td>
          <td>${escapeHtml(job.platform)}</td>
          <td>${accountDisplay}</td>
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
  <style>${SHARED_STYLES}</style>
</head>
<body>
  ${renderNav('upload')}
  <h1>Shorts &amp; Reels Uploader</h1>
  ${message ? `<div class="flash ok">${escapeHtml(message)}</div>` : ''}
  ${error ? `<div class="flash err">${escapeHtml(error)}</div>` : ''}

  <form class="card" method="POST" action="/upload" enctype="multipart/form-data">
    <label for="video">Video file</label>
    <input id="video" name="video" type="file" accept="video/*" required />

    <label for="title">Title</label>
    <input id="title" name="title" type="text" required maxlength="100" placeholder="My Short / Reel" />

    <label for="description">Description / Caption</label>
    <textarea id="description" name="description" rows="3" placeholder="Caption and hashtags..."></textarea>

    <div class="platform-grid">
      <div class="platform-box">
        <label class="check"><input type="checkbox" name="platforms" value="youtube" checked /> YouTube Shorts</label>
        <label for="youtube_account_id">YouTube account</label>
        <select id="youtube_account_id" name="youtube_account_id">
          ${renderAccountOptions(youtubeAccounts, 'Default (.env credentials)', hasEnvYouTube)}
        </select>
        ${youtubeAccounts.length === 0 ? '<p class="muted" style="font-size:0.85rem">No YouTube accounts saved — <a href="/accounts">connect one</a>.</p>' : ''}
      </div>

      <div class="platform-box">
        <label class="check"><input type="checkbox" name="platforms" value="instagram" checked /> Instagram Reels</label>
        <label for="instagram_account_id">Instagram account</label>
        <select id="instagram_account_id" name="instagram_account_id">
          ${renderAccountOptions(instagramAccounts, 'Default (.env credentials)', hasEnvInstagram)}
        </select>
        ${instagramAccounts.length === 0 ? '<p class="muted" style="font-size:0.85rem">No Instagram accounts saved — <a href="/accounts">connect one</a>.</p>' : ''}
      </div>
    </div>

    <button type="submit">Upload &amp; Queue</button>
  </form>

  <h2>Recent Jobs</h2>
  <table>
    <thead>
      <tr>
        <th>ID</th>
        <th>Platform</th>
        <th>Account</th>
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

function renderAccountsPage({ accounts, message, error }) {
  const rows = accounts.length === 0
    ? '<tr><td colspan="7" class="muted">No accounts connected yet.</td></tr>'
    : accounts.map((acc) => `
      <tr>
        <td>#${acc.id}</td>
        <td>${escapeHtml(acc.platform)}</td>
        <td><strong>${escapeHtml(acc.label)}</strong></td>
        <td class="muted">${escapeHtml(acc.platform_uid || '—')}</td>
        <td><span class="badge status-${escapeHtml(acc.status)}">${escapeHtml(acc.status)}</span></td>
        <td>${formatExpiry(acc.token_expiry)}</td>
        <td>
          <form method="POST" action="/accounts/${acc.id}/delete" style="display:inline">
            <button type="submit" class="danger">Remove</button>
          </form>
        </td>
      </tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Accounts — Local Video Uploader</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  ${renderNav('accounts')}
  <h1>Connected Accounts</h1>
  ${message ? `<div class="flash ok">${escapeHtml(message)}</div>` : ''}
  ${error ? `<div class="flash err">${escapeHtml(error)}</div>` : ''}

  <div class="platform-grid">
    <div class="card" style="margin:0">
      <h3>Connect YouTube (OAuth2)</h3>
      <form class="inline-form" method="GET" action="/auth/youtube/start">
        <input type="text" name="label" placeholder="Account label (optional, e.g. Main Channel)" />
        <button type="submit" style="margin-top:0">Connect YouTube</button>
      </form>
    </div>

    <div class="card" style="margin:0">
      <h3>Connect Instagram (Graph API)</h3>
      <form class="inline-form" method="GET" action="/auth/instagram/start">
        <input type="text" name="label" placeholder="Account label (optional, e.g. @brand)" />
        <button type="submit" style="margin-top:0">Connect Instagram</button>
      </form>
    </div>
  </div>

  <h2>Saved Accounts</h2>
  <table>
    <thead>
      <tr>
        <th>ID</th>
        <th>Platform</th>
        <th>Label</th>
        <th>Platform UID</th>
        <th>Status</th>
        <th>Token Expiry</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>

  <details class="card">
    <summary style="cursor:pointer; font-weight:600">Add Account Manually (existing tokens)</summary>
    <form method="POST" action="/accounts">
      <label for="platform">Platform</label>
      <select id="platform" name="platform" required>
        <option value="youtube">YouTube</option>
        <option value="instagram">Instagram</option>
      </select>

      <label for="label">Label (unique per platform)</label>
      <input id="label" name="label" type="text" required placeholder="e.g. Main Channel or @mybrand" />

      <label for="platform_uid">Platform UID (YouTube Channel ID or IG User ID)</label>
      <input id="platform_uid" name="platform_uid" type="text" placeholder="UC... or 178414..." />

      <label for="refresh_token">YouTube Refresh Token (for YouTube)</label>
      <input id="refresh_token" name="refresh_token" type="password" autocomplete="off" />

      <label for="access_token">Access Token (required for Instagram; optional for YouTube)</label>
      <input id="access_token" name="access_token" type="password" autocomplete="off" />

      <label for="token_expiry">Token Expiry (optional ISO/UTC timestamp, e.g. 2026-06-01 00:00:00)</label>
      <input id="token_expiry" name="token_expiry" type="text" placeholder="YYYY-MM-DD HH:MM:SS" />

      <button type="submit">Save Encrypted Account</button>
    </form>
  </details>
</body>
</html>`;
}

function renderInstagramSelectPage({ token, profiles, requestedLabel, error }) {
  const items = profiles.map((profile, idx) => {
    const defaultVal = (idx === 0 && requestedLabel) ? requestedLabel : profile.defaultLabel;
    const pageMeta = profile.pageName ? ` via Page "${profile.pageName}"` : '';
    return `
      <div class="platform-box" style="margin-bottom:0.75rem">
        <label class="check">
          <input type="checkbox" name="selected_ids" value="${escapeHtml(profile.platformUid)}" ${idx === 0 ? 'checked' : ''} />
          <span><strong>${escapeHtml(profile.defaultLabel)}</strong> <span class="muted">(${escapeHtml(profile.platformUid)}${escapeHtml(pageMeta)})</span></span>
        </label>
        <label for="label_${escapeHtml(profile.platformUid)}">Account label</label>
        <input
          id="label_${escapeHtml(profile.platformUid)}"
          name="label_${escapeHtml(profile.platformUid)}"
          type="text"
          value="${escapeHtml(defaultVal)}"
          required
        />
      </div>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Select Instagram Profile — Local Video Uploader</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  ${renderNav('accounts')}
  <h1>Select Instagram Account(s)</h1>
  <p class="muted">Multiple Instagram Business/Creator profiles are linked to your Facebook login. Choose which profile(s) to connect:</p>
  ${error ? `<div class="flash err">${escapeHtml(error)}</div>` : ''}
  <form class="card" method="POST" action="/auth/instagram/select">
    <input type="hidden" name="token" value="${escapeHtml(token)}" />
    ${items}
    <button type="submit">Connect Selected Profile(s)</button>
  </form>
</body>
</html>`;
}

export function createApp({
  db,
  config,
  googleLib,
  fetchImpl,
  oauthStates = createOAuthStateStore(),
  igProfileSelections = createOAuthStateStore(),
}) {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  fs.mkdirSync(config.processedDir, { recursive: true });

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(createAuthMiddleware(config));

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
    const youtubeAccounts = listAccounts(db, { platform: 'youtube' });
    const instagramAccounts = listAccounts(db, { platform: 'instagram' });
    res.type('html').send(renderIndexPage({
      jobs,
      youtubeAccounts,
      instagramAccounts,
      hasEnvYouTube: Boolean(config.youtube.refreshToken),
      hasEnvInstagram: Boolean(config.instagram.accessToken && config.instagram.userId),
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

    const accountIds = {};
    for (const platform of validPlatforms) {
      const rawId = req.body[`${platform}_account_id`];
      if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
        const parsedId = Number(rawId);
        const acc = Number.isInteger(parsedId) ? getAccountSummary(db, parsedId) : null;
        if (!acc || acc.platform !== platform) {
          return fail(400, `Invalid ${platform} account selected`);
        }
        accountIds[platform] = acc.id;
      }
    }

    const uploadId = path.parse(req.file.filename).name;
    const jobIds = createJobsForUpload(db, {
      uploadId,
      platforms: validPlatforms,
      accountIds,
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

  // --- Accounts management UI & API ---

  app.get('/accounts', (req, res) => {
    const accounts = listAccounts(db);
    res.type('html').send(renderAccountsPage({
      accounts,
      message: req.query.msg ? String(req.query.msg) : '',
      error: req.query.err ? String(req.query.err) : '',
    }));
  });

  function handleAddAccount(req, res, { jsonMode }) {
    const respondErr = (status, msg) => (
      jsonMode
        ? res.status(status).json({ error: msg })
        : res.redirect(`/accounts?err=${encodeURIComponent(msg)}`)
    );

    const platform = String(req.body.platform || '').trim();
    const label = String(req.body.label || '').trim();
    const platformUid = String(req.body.platform_uid || req.body.platformUid || '').trim() || null;
    const tokenExpiry = String(req.body.token_expiry || req.body.tokenExpiry || '').trim() || null;

    if (platform !== 'youtube' && platform !== 'instagram') {
      return respondErr(400, 'Platform must be youtube or instagram');
    }
    if (!label) {
      return respondErr(400, 'Account label is required');
    }

    const rawCreds = req.body.credentials && typeof req.body.credentials === 'object' && !Array.isArray(req.body.credentials)
      ? req.body.credentials
      : null;

    let credentials;
    let resolvedPlatformUid = platformUid;
    if (platform === 'youtube') {
      const refreshToken = String(rawCreds?.refresh_token ?? req.body.refresh_token ?? '').trim();
      const accessToken = String(rawCreds?.access_token ?? req.body.access_token ?? '').trim();
      if (!refreshToken) {
        return respondErr(400, 'refresh_token is required for YouTube accounts');
      }
      credentials = {
        ...(rawCreds || {}),
        refresh_token: refreshToken,
        access_token: accessToken || null,
      };
    } else {
      const accessToken = String(rawCreds?.access_token ?? req.body.access_token ?? '').trim();
      const igUserId = String(rawCreds?.ig_user_id ?? platformUid ?? '').trim();
      if (!accessToken || !igUserId) {
        return respondErr(400, 'access_token and platform_uid (ig_user_id) are required for Instagram accounts');
      }
      resolvedPlatformUid = resolvedPlatformUid || igUserId;
      credentials = {
        ...(rawCreds || {}),
        access_token: accessToken,
        ig_user_id: igUserId,
      };
    }

    try {
      const account = createAccount(
        db,
        { platform, label, platformUid: resolvedPlatformUid, credentials, tokenExpiry, status: 'active' },
        config.masterKey
      );
      if (jsonMode) return res.status(201).json({ account });
      return res.redirect(`/accounts?msg=${encodeURIComponent(`Added ${platform} account "${label}"`)}`);
    } catch (err) {
      const msg = err.code === 'SQLITE_CONSTRAINT_UNIQUE'
        ? `An account with platform "${platform}" and label "${label}" already exists`
        : err.message;
      return respondErr(err.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 400, msg);
    }
  }

  app.post('/accounts', (req, res) => {
    const wantsJson = req.accepts(['html', 'json']) === 'json';
    return handleAddAccount(req, res, { jsonMode: wantsJson });
  });

  app.post('/accounts/:id/delete', (req, res) => {
    const id = Number(req.params.id);
    const ok = deleteAccount(db, id);
    if (!ok) return res.redirect(`/accounts?err=${encodeURIComponent(`Account #${id} not found`)}`);
    return res.redirect(`/accounts?msg=${encodeURIComponent(`Removed account #${id}`)}`);
  });

  app.get('/api/accounts', (req, res) => {
    const platform = req.query.platform ? String(req.query.platform) : undefined;
    res.json({ accounts: listAccounts(db, { platform }) });
  });

  app.post('/api/accounts', (req, res) => handleAddAccount(req, res, { jsonMode: true }));

  app.delete('/api/accounts/:id', (req, res) => {
    const id = Number(req.params.id);
    const ok = deleteAccount(db, id);
    if (!ok) return res.status(404).json({ error: 'Account not found' });
    return res.json({ deleted: true, id });
  });

  // --- OAuth flows ---

  app.get('/auth/youtube/start', (req, res) => {
    try {
      const label = String(req.query.label || '').trim();
      const state = oauthStates.create({ platform: 'youtube', label });
      const url = buildYouTubeAuthUrl({ config, state, googleLib });
      return res.redirect(url);
    } catch (err) {
      return res.redirect(`/accounts?err=${encodeURIComponent(err.message)}`);
    }
  });

  app.get('/auth/youtube/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) {
      return res.redirect(`/accounts?err=${encodeURIComponent(`YouTube OAuth error: ${error}`)}`);
    }
    const pending = oauthStates.consume(String(state || ''));
    if (!pending || pending.platform !== 'youtube') {
      return res.redirect(`/accounts?err=${encodeURIComponent('Invalid or expired YouTube OAuth state')}`);
    }
    if (!code) {
      return res.redirect(`/accounts?err=${encodeURIComponent('Missing YouTube OAuth authorization code')}`);
    }

    try {
      const exchanged = await exchangeYouTubeCode({
        code: String(code),
        config,
        googleLib,
      });
      const label = pending.label || exchanged.defaultLabel;
      upsertAccount(
        db,
        {
          platform: 'youtube',
          label,
          platformUid: exchanged.platformUid,
          credentials: exchanged.credentials,
          tokenExpiry: exchanged.tokenExpiry,
          status: 'active',
        },
        config.masterKey
      );
      return res.redirect(`/accounts?msg=${encodeURIComponent(`Connected YouTube account "${label}"`)}`);
    } catch (err) {
      return res.redirect(`/accounts?err=${encodeURIComponent(err.message)}`);
    }
  });

  app.get('/auth/instagram/start', (req, res) => {
    try {
      const label = String(req.query.label || '').trim();
      const state = oauthStates.create({ platform: 'instagram', label });
      const url = buildInstagramAuthUrl({ config, state });
      return res.redirect(url);
    } catch (err) {
      return res.redirect(`/accounts?err=${encodeURIComponent(err.message)}`);
    }
  });

  app.get('/auth/instagram/callback', async (req, res) => {
    const { code, state, error, error_description: errorDesc } = req.query;
    if (error) {
      return res.redirect(`/accounts?err=${encodeURIComponent(`Instagram OAuth error: ${errorDesc || error}`)}`);
    }
    const pending = oauthStates.consume(String(state || ''));
    if (!pending || pending.platform !== 'instagram') {
      return res.redirect(`/accounts?err=${encodeURIComponent('Invalid or expired Instagram OAuth state')}`);
    }
    if (!code) {
      return res.redirect(`/accounts?err=${encodeURIComponent('Missing Instagram OAuth authorization code')}`);
    }

    try {
      const exchanged = await exchangeInstagramCode({
        code: String(code),
        config,
        fetchImpl,
      });

      if (exchanged.profiles.length > 1) {
        const selectionToken = igProfileSelections.create({
          profiles: exchanged.profiles,
          tokenExpiry: exchanged.tokenExpiry,
          requestedLabel: pending.label || '',
        });
        return res.redirect(`/auth/instagram/select?token=${encodeURIComponent(selectionToken)}`);
      }

      const label = pending.label || exchanged.defaultLabel;
      upsertAccount(
        db,
        {
          platform: 'instagram',
          label,
          platformUid: exchanged.platformUid,
          credentials: exchanged.credentials,
          tokenExpiry: exchanged.tokenExpiry,
          status: 'active',
        },
        config.masterKey
      );
      return res.redirect(`/accounts?msg=${encodeURIComponent(`Connected Instagram account "${label}"`)}`);
    } catch (err) {
      return res.redirect(`/accounts?err=${encodeURIComponent(err.message)}`);
    }
  });

  app.get('/auth/instagram/select', (req, res) => {
    const token = String(req.query.token || '');
    const pending = igProfileSelections.peek(token);
    if (!pending) {
      return res.redirect(`/accounts?err=${encodeURIComponent('Invalid or expired Instagram profile selection session')}`);
    }
    return res.type('html').send(renderInstagramSelectPage({
      token,
      profiles: pending.profiles,
      requestedLabel: pending.requestedLabel,
      error: req.query.err ? String(req.query.err) : '',
    }));
  });

  app.post('/auth/instagram/select', (req, res) => {
    const token = String(req.body.token || '');
    const pending = igProfileSelections.peek(token);
    if (!pending) {
      return res.redirect(`/accounts?err=${encodeURIComponent('Invalid or expired Instagram profile selection session')}`);
    }

    const rawSelected = req.body.selected_ids;
    const selectedIds = [...new Set(
      Array.isArray(rawSelected) ? rawSelected : rawSelected ? [rawSelected] : []
    )].map((v) => String(v).trim()).filter(Boolean);

    if (selectedIds.length === 0) {
      return res.redirect(
        `/auth/instagram/select?token=${encodeURIComponent(token)}&err=${encodeURIComponent('Select at least one Instagram profile')}`
      );
    }

    const profileMap = new Map(pending.profiles.map((p) => [p.platformUid, p]));
    const chosen = [];
    for (const id of selectedIds) {
      const profile = profileMap.get(id);
      if (!profile) {
        return res.redirect(
          `/auth/instagram/select?token=${encodeURIComponent(token)}&err=${encodeURIComponent('Invalid Instagram profile selected')}`
        );
      }
      const label = String(req.body[`label_${id}`] || '').trim() || profile.defaultLabel;
      chosen.push({ profile, label });
    }

    try {
      const connectedLabels = [];
      for (const { profile, label } of chosen) {
        upsertAccount(
          db,
          {
            platform: 'instagram',
            label,
            platformUid: profile.platformUid,
            credentials: profile.credentials,
            tokenExpiry: pending.tokenExpiry,
            status: 'active',
          },
          config.masterKey
        );
        connectedLabels.push(label);
      }
      igProfileSelections.consume(token);
      return res.redirect(
        `/accounts?msg=${encodeURIComponent(`Connected Instagram account(s): ${connectedLabels.join(', ')}`)}`
      );
    } catch (err) {
      return res.redirect(
        `/auth/instagram/select?token=${encodeURIComponent(token)}&err=${encodeURIComponent(err.message)}`
      );
    }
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
