import { decryptJson } from './crypto.js';
import {
  listAccountsExpiringWithin,
  updateAccountCredentials,
  updateAccountStatus,
} from './db.js';
import {
  refreshInstagramLongLivedToken,
  refreshYouTubeAccessToken,
} from './oauth.js';

function isAlreadyExpired(tokenExpiry, now) {
  if (!tokenExpiry) return false;
  const iso = tokenExpiry.includes('T') ? tokenExpiry : `${tokenExpiry.replace(' ', 'T')}Z`;
  const ts = Date.parse(iso);
  return !Number.isNaN(ts) && ts <= now.getTime();
}

export async function refreshExpiringAccounts({
  db,
  config,
  now = new Date(),
  fetchImpl,
  googleLib,
  logger = console,
}) {
  const candidates = listAccountsExpiringWithin(db, config.tokenRefreshWindowDays, now);
  const summary = { checked: candidates.length, refreshed: 0, failed: 0, errors: [] };

  if (candidates.length === 0) {
    return summary;
  }

  for (const row of candidates) {
    try {
      const creds = decryptJson(row.credentials, config.masterKey);

      if (row.platform === 'instagram') {
        const refreshed = await refreshInstagramLongLivedToken({
          accessToken: creds.access_token,
          config,
          fetchImpl,
        });
        updateAccountCredentials(
          db,
          row.id,
          {
            credentials: {
              ...creds,
              access_token: refreshed.accessToken,
            },
            tokenExpiry: refreshed.tokenExpiry,
            status: 'active',
          },
          config.masterKey
        );
        summary.refreshed += 1;
        logger.info?.(
          `[token-refresh] refreshed instagram account #${row.id} (${row.label}), new expiry=${refreshed.tokenExpiry}`
        );
      } else if (row.platform === 'youtube') {
        const refreshed = await refreshYouTubeAccessToken({
          refreshToken: creds.refresh_token,
          config,
          googleLib,
        });
        updateAccountCredentials(
          db,
          row.id,
          {
            credentials: {
              ...creds,
              access_token: refreshed.accessToken,
              refresh_token: refreshed.refreshToken,
            },
            tokenExpiry: refreshed.tokenExpiry,
            status: 'active',
          },
          config.masterKey
        );
        summary.refreshed += 1;
        logger.info?.(
          `[token-refresh] refreshed youtube account #${row.id} (${row.label}), new expiry=${refreshed.tokenExpiry}`
        );
      }
    } catch (err) {
      const nextStatus = isAlreadyExpired(row.token_expiry, now) ? 'expired' : 'error';
      updateAccountStatus(db, row.id, nextStatus);
      summary.failed += 1;
      summary.errors.push({ accountId: row.id, label: row.label, error: err.message });
      logger.error?.(
        `[token-refresh] failed to refresh ${row.platform} account #${row.id} (${row.label}): ${err.message}`
      );
    }
  }

  return summary;
}

export function startTokenRefreshScheduler({
  db,
  config,
  logger = console,
  runImmediately = true,
  ...deps
}) {
  let running = false;
  let stopped = false;

  async function runOnce() {
    if (running || stopped) return null;
    running = true;
    try {
      return await refreshExpiringAccounts({ db, config, logger, ...deps });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    runOnce().catch((err) => {
      logger.error?.(`[token-refresh] unexpected scheduler error: ${err.message}`);
    });
  }, config.tokenRefreshIntervalMs);

  if (runImmediately) {
    runOnce().catch((err) => {
      logger.error?.(`[token-refresh] initial refresh error: ${err.message}`);
    });
  }

  return {
    runOnce,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
