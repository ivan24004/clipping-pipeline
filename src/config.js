import 'dotenv/config';
import path from 'node:path';

export function loadConfig(env = process.env) {
  const cwd = env.APP_ROOT || process.cwd();
  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '127.0.0.1',
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    adminPassword: env.ADMIN_PASSWORD || '',
    masterKey: env.MASTER_KEY || '',
    dbPath: path.resolve(cwd, env.DB_PATH || './data/uploader.db'),
    uploadsDir: path.resolve(cwd, env.UPLOADS_DIR || './uploads'),
    processedDir: path.resolve(cwd, env.PROCESSED_DIR || './processed'),
    workerPollIntervalMs: Number(env.WORKER_POLL_INTERVAL_MS || 5000),
    workerMaxAttempts: Number(env.WORKER_MAX_ATTEMPTS || 3),
    workerRetryBaseMs: Number(env.WORKER_RETRY_BASE_MS || 30000),
    tokenRefreshIntervalMs: Number(env.TOKEN_REFRESH_INTERVAL_MS || 24 * 60 * 60 * 1000),
    tokenRefreshWindowDays: Number(env.TOKEN_REFRESH_WINDOW_DAYS || 7),
    ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
    youtube: {
      clientId: env.YOUTUBE_CLIENT_ID || '',
      clientSecret: env.YOUTUBE_CLIENT_SECRET || '',
      redirectUri: env.YOUTUBE_REDIRECT_URI || 'http://localhost:3000/auth/youtube/callback',
      refreshToken: env.YOUTUBE_REFRESH_TOKEN || '',
      defaultPrivacy: env.YOUTUBE_DEFAULT_PRIVACY || 'public',
    },
    instagram: {
      graphApiVersion: env.IG_GRAPH_API_VERSION || 'v21.0',
      appId: env.IG_APP_ID || '',
      appSecret: env.IG_APP_SECRET || '',
      redirectUri: env.IG_REDIRECT_URI || 'http://localhost:3000/auth/instagram/callback',
      accessToken: env.IG_ACCESS_TOKEN || '',
      userId: env.IG_USER_ID || '',
      pollIntervalMs: Number(env.IG_POLL_INTERVAL_MS || 5000),
      pollTimeoutMs: Number(env.IG_POLL_TIMEOUT_MS || 180000),
    },
  };
}
