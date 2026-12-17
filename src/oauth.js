import crypto from 'node:crypto';
import { google } from 'googleapis';

const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

const INSTAGRAM_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
  'pages_show_list',
  'pages_read_engagement',
];

function toSqliteUtc(date) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

async function fetchJson(url, fetchImpl) {
  const res = await fetchImpl(url, { method: 'GET' });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok || data.error) {
    const msg = data?.error?.message || `HTTP ${res.status}: ${text.slice(0, 300)}`;
    throw new Error(`OAuth HTTP error: ${msg}`);
  }
  return data;
}

export function createOAuthStateStore({ ttlMs = 10 * 60 * 1000 } = {}) {
  const store = new Map();

  function prune() {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAt <= now) {
        store.delete(key);
      }
    }
  }

  return {
    create(metadata) {
      prune();
      const state = crypto.randomBytes(24).toString('hex');
      store.set(state, { ...metadata, expiresAt: Date.now() + ttlMs });
      return state;
    },
    peek(state) {
      prune();
      if (!state || !store.has(state)) return null;
      return store.get(state);
    },
    consume(state) {
      prune();
      if (!state || !store.has(state)) return null;
      const entry = store.get(state);
      store.delete(state);
      return entry;
    },
  };
}

export function buildYouTubeAuthUrl({ config, state, googleLib = google }) {
  const { clientId, clientSecret, redirectUri } = config.youtube;
  if (!clientId || !clientSecret) {
    throw new Error('YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET must be configured in .env');
  }
  const oauth2Client = new googleLib.auth.OAuth2(clientId, clientSecret, redirectUri);
  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: YOUTUBE_SCOPES,
    state,
  });
}

export async function exchangeYouTubeCode({ code, config, googleLib = google }) {
  const { clientId, clientSecret, redirectUri } = config.youtube;
  if (!clientId || !clientSecret) {
    throw new Error('YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET must be configured in .env');
  }
  const oauth2Client = new googleLib.auth.OAuth2(clientId, clientSecret, redirectUri);
  const { tokens } = await oauth2Client.getToken(code);
  if (!tokens?.refresh_token) {
    throw new Error('Google OAuth did not return a refresh_token (ensure prompt=consent & access_type=offline)');
  }
  oauth2Client.setCredentials(tokens);

  let platformUid = null;
  let defaultLabel = 'YouTube Account';
  try {
    const youtube = googleLib.youtube({ version: 'v3', auth: oauth2Client });
    const chanRes = await youtube.channels.list({ part: ['id', 'snippet'], mine: true });
    const channel = chanRes?.data?.items?.[0];
    if (channel) {
      platformUid = channel.id || null;
      defaultLabel = channel.snippet?.title || platformUid || defaultLabel;
    }
  } catch {
    // Non-fatal if channel lookup fails; still store refresh_token
  }

  const tokenExpiry = tokens.expiry_date
    ? toSqliteUtc(new Date(tokens.expiry_date))
    : toSqliteUtc(new Date(Date.now() + 3600 * 1000));

  return {
    platformUid,
    defaultLabel,
    tokenExpiry,
    credentials: {
      refresh_token: tokens.refresh_token,
      access_token: tokens.access_token || null,
      scope: tokens.scope || YOUTUBE_SCOPES.join(' '),
      token_type: tokens.token_type || 'Bearer',
    },
  };
}

export async function refreshYouTubeAccessToken({ refreshToken, config, googleLib = google }) {
  const { clientId, clientSecret, redirectUri } = config.youtube;
  if (!clientId || !clientSecret) {
    throw new Error('YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET must be configured in .env');
  }
  if (!refreshToken) {
    throw new Error('YouTube account is missing refresh_token');
  }
  const oauth2Client = new googleLib.auth.OAuth2(clientId, clientSecret, redirectUri);
  oauth2Client.setCredentials({ refresh_token: refreshToken });
  const { credentials } = await oauth2Client.refreshAccessToken();
  const accessToken = credentials?.access_token;
  if (!accessToken) {
    throw new Error('Failed to refresh YouTube access token');
  }
  const tokenExpiry = credentials.expiry_date
    ? toSqliteUtc(new Date(credentials.expiry_date))
    : toSqliteUtc(new Date(Date.now() + 3600 * 1000));

  return {
    accessToken,
    refreshToken: credentials.refresh_token || refreshToken,
    tokenExpiry,
  };
}

export function buildInstagramAuthUrl({ config, state }) {
  const { appId, redirectUri, graphApiVersion } = config.instagram;
  if (!appId) {
    throw new Error('IG_APP_ID must be configured in .env');
  }
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    state,
    scope: INSTAGRAM_SCOPES.join(','),
    response_type: 'code',
  });
  return `https://www.facebook.com/${graphApiVersion || 'v21.0'}/dialog/oauth?${params.toString()}`;
}

export async function exchangeInstagramCode({
  code,
  config,
  fetchImpl = globalThis.fetch,
  maxPages = 20,
}) {
  const { appId, appSecret, redirectUri, graphApiVersion } = config.instagram;
  if (!appId || !appSecret) {
    throw new Error('IG_APP_ID and IG_APP_SECRET must be configured in .env');
  }
  const base = `https://graph.facebook.com/${graphApiVersion || 'v21.0'}`;

  // 1. Exchange code for short-lived token
  const shortParams = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    redirect_uri: redirectUri,
    code,
  });
  const shortRes = await fetchJson(`${base}/oauth/access_token?${shortParams.toString()}`, fetchImpl);
  if (!shortRes.access_token) {
    throw new Error('Instagram OAuth did not return a short-lived access_token');
  }

  // 2. Exchange short-lived token for long-lived (~60-day) token
  const longRes = await refreshInstagramLongLivedToken({
    accessToken: shortRes.access_token,
    config,
    fetchImpl,
  });

  // 3. Discover all linked Facebook Pages -> Instagram Business Accounts across pages
  const pagesParams = new URLSearchParams({
    fields: 'id,name,instagram_business_account{id,username}',
    access_token: longRes.accessToken,
  });

  const seenIgIds = new Set();
  const profiles = [];
  let nextUrl = `${base}/me/accounts?${pagesParams.toString()}`;
  let pageCount = 0;

  while (nextUrl && pageCount < maxPages) {
    pageCount += 1;
    const pagesRes = await fetchJson(nextUrl, fetchImpl);
    const pages = Array.isArray(pagesRes.data) ? pagesRes.data : [];

    for (const page of pages) {
      const igAccount = page.instagram_business_account;
      if (!igAccount?.id || seenIgIds.has(igAccount.id)) continue;
      seenIgIds.add(igAccount.id);

      const igUserId = igAccount.id;
      const username = igAccount.username || null;
      profiles.push({
        platformUid: igUserId,
        defaultLabel: username ? `@${username}` : (page.name || `IG ${igUserId}`),
        pageId: page.id,
        pageName: page.name || null,
        username,
        credentials: {
          access_token: longRes.accessToken,
          ig_user_id: igUserId,
          page_id: page.id,
          username,
        },
      });
    }

    nextUrl = pagesRes.paging?.next || null;
  }

  if (profiles.length === 0) {
    throw new Error(
      'No Instagram Business/Creator account linked to any managed Facebook Page was found'
    );
  }

  return {
    platformUid: profiles[0].platformUid,
    defaultLabel: profiles[0].defaultLabel,
    tokenExpiry: longRes.tokenExpiry,
    credentials: profiles[0].credentials,
    profiles,
  };
}

export async function refreshInstagramLongLivedToken({
  accessToken,
  config,
  fetchImpl = globalThis.fetch,
}) {
  const { appId, appSecret, graphApiVersion } = config.instagram;
  if (!appId || !appSecret) {
    throw new Error('IG_APP_ID and IG_APP_SECRET must be configured in .env');
  }
  if (!accessToken) {
    throw new Error('Instagram account is missing access_token');
  }

  const base = `https://graph.facebook.com/${graphApiVersion || 'v21.0'}`;
  const params = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: accessToken,
  });

  const data = await fetchJson(`${base}/oauth/access_token?${params.toString()}`, fetchImpl);
  if (!data.access_token) {
    throw new Error('Instagram fb_exchange_token did not return an access_token');
  }

  // Meta long-lived tokens default to 60 days (5184000s) if expires_in is omitted
  const expiresInSec = Number(data.expires_in || 60 * 24 * 60 * 60);
  const tokenExpiry = toSqliteUtc(new Date(Date.now() + expiresInSec * 1000));

  return {
    accessToken: data.access_token,
    tokenExpiry,
  };
}
