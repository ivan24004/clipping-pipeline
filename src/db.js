import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { encryptJson, decryptJson } from './crypto.js';

export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL CHECK(platform IN ('youtube', 'instagram')),
      label TEXT NOT NULL,
      platform_uid TEXT,
      credentials TEXT NOT NULL,
      token_expiry TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK(status IN ('active', 'expiring', 'expired', 'error', 'revoked')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(platform, label)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      upload_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('youtube', 'instagram')),
      account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      original_filename TEXT NOT NULL,
      upload_path TEXT NOT NULL,
      processed_path TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'processing', 'uploading', 'completed', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_retry_at TEXT,
      remote_id TEXT,
      remote_url TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_status_retry
      ON jobs (status, next_retry_at, id);

    CREATE INDEX IF NOT EXISTS idx_jobs_upload_id
      ON jobs (upload_id);

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      platform TEXT PRIMARY KEY CHECK(platform IN ('youtube', 'instagram')),
      access_token TEXT,
      refresh_token TEXT,
      platform_uid TEXT,
      expires_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Safe migration for databases created before account_id existed
  const jobCols = db.prepare('PRAGMA table_info(jobs)').all();
  if (!jobCols.some((c) => c.name === 'account_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_account_id ON jobs (account_id)');

  return db;
}

export function createJobsForUpload(db, {
  uploadId,
  platforms,
  accountIds = {},
  title,
  description = '',
  originalFilename,
  uploadPath,
  maxAttempts = 3,
}) {
  const insert = db.prepare(`
    INSERT INTO jobs (
      upload_id, platform, account_id, title, description,
      original_filename, upload_path, max_attempts
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const tx = db.transaction((items) => {
    const ids = [];
    for (const platform of items) {
      const accountId = accountIds[platform] ?? null;
      const result = insert.run(
        uploadId,
        platform,
        accountId,
        title,
        description,
        originalFilename,
        uploadPath,
        maxAttempts
      );
      ids.push(Number(result.lastInsertRowid));
    }
    return ids;
  });

  return tx(platforms);
}

export function listJobs(db, { limit = 50 } = {}) {
  return db.prepare(`
    SELECT jobs.*, accounts.label AS account_label
    FROM jobs
    LEFT JOIN accounts ON accounts.id = jobs.account_id
    ORDER BY jobs.id DESC
    LIMIT ?
  `).all(limit);
}

export function getJob(db, id) {
  return db.prepare(`
    SELECT jobs.*, accounts.label AS account_label
    FROM jobs
    LEFT JOIN accounts ON accounts.id = jobs.account_id
    WHERE jobs.id = ?
  `).get(id);
}

export function claimNextDueJob(db) {
  const tx = db.transaction(() => {
    const job = db.prepare(`
      SELECT * FROM jobs
      WHERE status = 'pending'
        AND (next_retry_at IS NULL OR datetime(next_retry_at) <= datetime('now'))
      ORDER BY id ASC
      LIMIT 1
    `).get();

    if (!job) return null;

    db.prepare(`
      UPDATE jobs
      SET status = 'processing', updated_at = datetime('now')
      WHERE id = ?
    `).run(job.id);

    return getJob(db, job.id);
  });

  return tx();
}

export function setProcessedPathForUpload(db, uploadId, processedPath) {
  db.prepare(`
    UPDATE jobs
    SET processed_path = ?, updated_at = datetime('now')
    WHERE upload_id = ?
  `).run(processedPath, uploadId);
}

export function markJobUploading(db, id) {
  db.prepare(`
    UPDATE jobs
    SET status = 'uploading', updated_at = datetime('now')
    WHERE id = ?
  `).run(id);
}

export function markJobCompleted(db, id, { remoteId, remoteUrl }) {
  db.prepare(`
    UPDATE jobs
    SET status = 'completed',
        remote_id = ?,
        remote_url = ?,
        error = NULL,
        next_retry_at = NULL,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(remoteId || null, remoteUrl || null, id);
}

export function recordJobFailure(db, id, errorMessage, retryBaseMs = 30000) {
  const job = getJob(db, id);
  if (!job) return null;

  const nextAttempts = job.attempts + 1;
  const shouldRetry = nextAttempts < job.max_attempts;
  const delayMs = retryBaseMs * Math.pow(2, nextAttempts - 1);
  const nextRetryIso = shouldRetry
    ? new Date(Date.now() + delayMs).toISOString().replace('T', ' ').slice(0, 19)
    : null;

  db.prepare(`
    UPDATE jobs
    SET status = ?,
        attempts = ?,
        next_retry_at = ?,
        error = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(
    shouldRetry ? 'pending' : 'failed',
    nextAttempts,
    nextRetryIso,
    String(errorMessage || 'Unknown error'),
    id
  );

  return getJob(db, id);
}

export function retryJobNow(db, id) {
  const result = db.prepare(`
    UPDATE jobs
    SET status = 'pending',
        attempts = 0,
        next_retry_at = NULL,
        error = NULL,
        updated_at = datetime('now')
    WHERE id = ? AND status = 'failed'
  `).run(id);
  return result.changes > 0;
}

export function upsertOAuthToken(db, { platform, accessToken, refreshToken, platformUid, expiresAt }) {
  db.prepare(`
    INSERT INTO oauth_tokens (platform, access_token, refresh_token, platform_uid, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(platform) DO UPDATE SET
      access_token = COALESCE(excluded.access_token, oauth_tokens.access_token),
      refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
      platform_uid = COALESCE(excluded.platform_uid, oauth_tokens.platform_uid),
      expires_at = COALESCE(excluded.expires_at, oauth_tokens.expires_at),
      updated_at = datetime('now')
  `).run(platform, accessToken ?? null, refreshToken ?? null, platformUid ?? null, expiresAt ?? null);
}

export function getOAuthToken(db, platform) {
  return db.prepare('SELECT * FROM oauth_tokens WHERE platform = ?').get(platform);
}

// --- Multi-account helpers ---

export function normalizeTokenExpiry(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(candidate)) {
    candidate = `${candidate.replace(' ', 'T')}Z`;
  } else {
    // Expand compact UTC offsets like +0800 / -0500 to +08:00 / -05:00
    candidate = candidate.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  }

  const ts = Date.parse(candidate);
  if (Number.isNaN(ts)) {
    throw new Error(`Invalid token_expiry timestamp: "${trimmed}"`);
  }
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

export function createAccount(db, {
  platform,
  label,
  platformUid = null,
  credentials,
  tokenExpiry = null,
  status = 'active',
}, masterKey) {
  const normalizedExpiry = normalizeTokenExpiry(tokenExpiry);
  const encrypted = encryptJson(credentials, masterKey);
  const result = db.prepare(`
    INSERT INTO accounts (platform, label, platform_uid, credentials, token_expiry, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(platform, label.trim(), platformUid, encrypted, normalizedExpiry, status);

  return getAccountSummary(db, Number(result.lastInsertRowid));
}

export function upsertAccount(db, {
  platform,
  label,
  platformUid = null,
  credentials,
  tokenExpiry = null,
  status = 'active',
}, masterKey) {
  const trimmedLabel = label.trim();
  const existing = db.prepare(`
    SELECT id, platform_uid FROM accounts
    WHERE platform = ? AND label = ?
  `).get(platform, trimmedLabel);

  if (existing && existing.platform_uid && platformUid && existing.platform_uid !== platformUid) {
    throw new Error(
      `Account label "${trimmedLabel}" is already bound to a different ${platform} account (${existing.platform_uid}); choose a different label or remove the existing account first`
    );
  }

  const normalizedExpiry = normalizeTokenExpiry(tokenExpiry);
  const encrypted = encryptJson(credentials, masterKey);
  db.prepare(`
    INSERT INTO accounts (platform, label, platform_uid, credentials, token_expiry, status)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, label) DO UPDATE SET
      platform_uid = COALESCE(excluded.platform_uid, accounts.platform_uid),
      credentials = excluded.credentials,
      token_expiry = excluded.token_expiry,
      status = excluded.status
  `).run(platform, trimmedLabel, platformUid, encrypted, normalizedExpiry, status);

  return db.prepare(`
    SELECT id, platform, label, platform_uid, token_expiry, status, created_at
    FROM accounts
    WHERE platform = ? AND label = ?
  `).get(platform, trimmedLabel);
}

export function listAccounts(db, { platform } = {}) {
  if (platform) {
    return db.prepare(`
      SELECT id, platform, label, platform_uid, token_expiry, status, created_at
      FROM accounts
      WHERE platform = ?
      ORDER BY label ASC, id ASC
    `).all(platform);
  }
  return db.prepare(`
    SELECT id, platform, label, platform_uid, token_expiry, status, created_at
    FROM accounts
    ORDER BY platform ASC, label ASC, id ASC
  `).all();
}

export function getAccountSummary(db, id) {
  return db.prepare(`
    SELECT id, platform, label, platform_uid, token_expiry, status, created_at
    FROM accounts
    WHERE id = ?
  `).get(id);
}

export function getAccountWithCredentials(db, id, masterKey) {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  if (!row) return null;
  return {
    ...row,
    credentials: decryptJson(row.credentials, masterKey),
  };
}

export function updateAccountCredentials(db, id, {
  credentials,
  tokenExpiry,
  status = 'active',
  platformUid,
}, masterKey) {
  const normalizedExpiry = normalizeTokenExpiry(tokenExpiry);
  const encrypted = encryptJson(credentials, masterKey);
  db.prepare(`
    UPDATE accounts
    SET credentials = ?,
        token_expiry = ?,
        status = ?,
        platform_uid = COALESCE(?, platform_uid)
    WHERE id = ?
  `).run(encrypted, normalizedExpiry, status, platformUid ?? null, id);
  return getAccountSummary(db, id);
}

export function updateAccountStatus(db, id, status) {
  db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(status, id);
  return getAccountSummary(db, id);
}

export function deleteAccount(db, id) {
  const tx = db.transaction((accountId) => {
    db.prepare(`
      UPDATE jobs
      SET status = 'failed',
          error = 'Target account was removed',
          next_retry_at = NULL,
          updated_at = datetime('now')
      WHERE account_id = ?
        AND status IN ('pending', 'processing', 'uploading')
    `).run(accountId);

    const result = db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
    return result.changes > 0;
  });

  return tx(id);
}

export function listAccountsExpiringWithin(db, windowDays = 7, now = new Date()) {
  const cutoffIso = new Date(now.getTime() + windowDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  return db.prepare(`
    SELECT * FROM accounts
    WHERE status != 'revoked'
      AND (token_expiry IS NULL OR datetime(token_expiry) <= datetime(?))
    ORDER BY id ASC
  `).all(cutoffIso);
}
