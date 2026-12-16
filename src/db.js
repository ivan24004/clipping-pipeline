import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      upload_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('youtube', 'instagram')),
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

  return db;
}

export function createJobsForUpload(db, {
  uploadId,
  platforms,
  title,
  description = '',
  originalFilename,
  uploadPath,
  maxAttempts = 3,
}) {
  const insert = db.prepare(`
    INSERT INTO jobs (
      upload_id, platform, title, description,
      original_filename, upload_path, max_attempts
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const tx = db.transaction((items) => {
    const ids = [];
    for (const platform of items) {
      const result = insert.run(
        uploadId,
        platform,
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
    SELECT * FROM jobs
    ORDER BY id DESC
    LIMIT ?
  `).all(limit);
}

export function getJob(db, id) {
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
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

    return db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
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
