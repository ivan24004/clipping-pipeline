import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import {
  parseMasterKey,
  encrypt,
  decrypt,
  encryptJson,
  decryptJson,
} from '../src/crypto.js';
import {
  openDb,
  createAccount,
  upsertAccount,
  listAccounts,
  getAccountWithCredentials,
  deleteAccount,
  createJobsForUpload,
  getJob,
  listAccountsExpiringWithin,
} from '../src/db.js';
import { refreshExpiringAccounts } from '../src/tokenRefresh.js';
import { processNextJob } from '../src/worker.js';
import { createApp } from '../src/app.js';

const TEST_KEY_HEX = crypto.randomBytes(32).toString('hex');
const TEST_KEY_B64 = crypto.randomBytes(32).toString('base64');

function makeTempConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipping-multi-'));
  return {
    root,
    config: loadConfig({
      APP_ROOT: root,
      MASTER_KEY: TEST_KEY_HEX,
      DB_PATH: './data/test.db',
      UPLOADS_DIR: './uploads',
      PROCESSED_DIR: './processed',
      PUBLIC_BASE_URL: 'https://tunnel.example.com',
      YOUTUBE_CLIENT_ID: 'yt-client',
      YOUTUBE_CLIENT_SECRET: 'yt-secret',
      YOUTUBE_REDIRECT_URI: 'http://localhost:3000/auth/youtube/callback',
      YOUTUBE_REFRESH_TOKEN: 'legacy-yt-rt',
      IG_APP_ID: 'ig-app-id',
      IG_APP_SECRET: 'ig-app-secret',
      IG_REDIRECT_URI: 'http://localhost:3000/auth/instagram/callback',
      TOKEN_REFRESH_WINDOW_DAYS: '7',
    }),
  };
}

test('crypto module encrypts/decrypts with AES-256-GCM and rejects tampering', () => {
  assert.equal(parseMasterKey(TEST_KEY_HEX).length, 32);
  assert.equal(parseMasterKey(TEST_KEY_B64).length, 32);
  assert.throws(() => parseMasterKey('too-short'), /MASTER_KEY/);
  assert.throws(() => parseMasterKey(''), /MASTER_KEY/);

  const obj = { refresh_token: 'rt_secret_123', access_token: 'at_456' };
  const c1 = encryptJson(obj, TEST_KEY_HEX);
  const c2 = encryptJson(obj, TEST_KEY_HEX);
  assert.notEqual(c1, c2, 'each encryption should use a fresh random IV');
  assert.doesNotMatch(c1, /rt_secret_123/);
  assert.deepEqual(decryptJson(c1, TEST_KEY_HEX), obj);

  // Wrong key fails
  assert.throws(() => decryptJson(c1, TEST_KEY_B64));

  // Tampered ciphertext fails auth tag verification
  const parts = c1.split(':');
  const flipped = Buffer.from(parts[3], 'base64');
  flipped[0] ^= 0xff;
  parts[3] = flipped.toString('base64');
  assert.throws(() => decrypt(parts.join(':'), TEST_KEY_HEX));

  // Plain string helper works with base64 key
  const encStr = encrypt('hello-secret', TEST_KEY_B64);
  assert.equal(decrypt(encStr, TEST_KEY_B64), 'hello-secret');
});

test('accounts table enforces UNIQUE(platform, label), encrypts credentials, and links jobs.account_id', () => {
  const db = openDb(':memory:');
  try {
    const yt1 = createAccount(db, {
      platform: 'youtube',
      label: 'Main',
      platformUid: 'UC_111',
      credentials: { refresh_token: 'yt_rt_1' },
      tokenExpiry: '2026-12-30 00:00:00',
    }, TEST_KEY_HEX);

    // Same label on different platform is allowed
    const ig1 = createAccount(db, {
      platform: 'instagram',
      label: 'Main',
      platformUid: '178414001',
      credentials: { access_token: 'ig_at_1', ig_user_id: '178414001' },
      tokenExpiry: '2026-12-30 00:00:00',
    }, TEST_KEY_HEX);

    // Duplicate (platform, label) rejected by createAccount
    assert.throws(() => {
      createAccount(db, {
        platform: 'youtube',
        label: 'Main',
        credentials: { refresh_token: 'dup' },
      }, TEST_KEY_HEX);
    }, /UNIQUE constraint failed/);

    // upsertAccount rejects rebinding an existing label to a different platform_uid
    assert.throws(() => {
      upsertAccount(db, {
        platform: 'youtube',
        label: 'Main',
        platformUid: 'UC_DIFFERENT',
        credentials: { refresh_token: 'other_rt' },
      }, TEST_KEY_HEX);
    }, /already bound to a different youtube account/);

    // upsertAccount allows refreshing credentials for the same platform_uid
    const refreshedYt = upsertAccount(db, {
      platform: 'youtube',
      label: 'Main',
      platformUid: 'UC_111',
      credentials: { refresh_token: 'yt_rt_1' },
      tokenExpiry: '2026-12-31 00:00:00',
    }, TEST_KEY_HEX);
    assert.equal(refreshedYt.id, yt1.id);

    // Raw DB column is encrypted
    const rawRow = db.prepare('SELECT credentials FROM accounts WHERE id = ?').get(yt1.id);
    assert.ok(rawRow.credentials.startsWith('v1:'));
    assert.doesNotMatch(rawRow.credentials, /yt_rt_1/);

    // Decrypted helper recovers original JSON
    const fullYt = getAccountWithCredentials(db, yt1.id, TEST_KEY_HEX);
    assert.equal(fullYt.credentials.refresh_token, 'yt_rt_1');

    // listAccounts never exposes credentials blob
    const summaries = listAccounts(db);
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].credentials, undefined);

    // jobs.account_id FK links cleanly and sets NULL on account deletion
    const [ytJobId, igJobId] = createJobsForUpload(db, {
      uploadId: 'u-fk',
      platforms: ['youtube', 'instagram'],
      accountIds: { youtube: yt1.id, instagram: ig1.id },
      title: 'FK test',
      originalFilename: 'a.mp4',
      uploadPath: '/tmp/a.mp4',
    });
    assert.equal(getJob(db, ytJobId).account_id, yt1.id);
    assert.equal(getJob(db, ytJobId).account_label, 'Main');
    assert.equal(getJob(db, igJobId).account_id, ig1.id);

    assert.equal(deleteAccount(db, yt1.id), true);
    const removedJob = getJob(db, ytJobId);
    assert.equal(removedJob.account_id, null);
    assert.equal(removedJob.status, 'failed');
    assert.match(removedJob.error, /Target account was removed/);
  } finally {
    db.close();
  }
});

test('daily token refresh updates IG long-lived & YT tokens expiring within 7 days only', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);
  try {
    const now = new Date('2026-06-01T00:00:00Z');

    // IG expiring in 3 days with compact UTC offset -> normalized to UTC and refreshed via fb_exchange_token
    const igExpiring = createAccount(db, {
      platform: 'instagram',
      label: '@soon',
      platformUid: '178414_soon',
      credentials: { access_token: 'old_ig_token', ig_user_id: '178414_soon' },
      tokenExpiry: '2026-06-04T08:00:00+0800',
    }, TEST_KEY_HEX);
    assert.equal(igExpiring.token_expiry, '2026-06-04 00:00:00');

    // IG expiring in 45 days -> should NOT refresh
    const igFresh = createAccount(db, {
      platform: 'instagram',
      label: '@fresh',
      platformUid: '178414_fresh',
      credentials: { access_token: 'fresh_ig_token', ig_user_id: '178414_fresh' },
      tokenExpiry: '2026-07-16 00:00:00',
    }, TEST_KEY_HEX);

    // YT expiring in 1 hour -> should refresh
    const ytExpiring = createAccount(db, {
      platform: 'youtube',
      label: 'Channel A',
      platformUid: 'UC_A',
      credentials: { refresh_token: 'yt_rt_a', access_token: 'old_yt_at' },
      tokenExpiry: '2026-06-01 01:00:00',
    }, TEST_KEY_HEX);

    assert.equal(listAccountsExpiringWithin(db, 7, now).length, 2);

    let igExchangeUrl = '';
    const mockFetch = async (url) => {
      igExchangeUrl = url;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: 'new_long_lived_ig_token',
          expires_in: 5184000,
        }),
      };
    };

    const mockGoogle = {
      auth: {
        OAuth2: class {
          setCredentials() {}
          async refreshAccessToken() {
            return {
              credentials: {
                access_token: 'new_yt_at',
                expiry_date: Date.now() + 3600 * 1000,
              },
            };
          }
        },
      },
    };

    const summary = await refreshExpiringAccounts({
      db,
      config,
      now,
      fetchImpl: mockFetch,
      googleLib: mockGoogle,
      logger: {},
    });

    assert.equal(summary.checked, 2);
    assert.equal(summary.refreshed, 2);
    assert.equal(summary.failed, 0);
    assert.match(igExchangeUrl, /grant_type=fb_exchange_token/);
    assert.match(igExchangeUrl, /fb_exchange_token=old_ig_token/);

    const updatedIg = getAccountWithCredentials(db, igExpiring.id, TEST_KEY_HEX);
    assert.equal(updatedIg.credentials.access_token, 'new_long_lived_ig_token');
    assert.equal(updatedIg.status, 'active');

    const untouchedIg = getAccountWithCredentials(db, igFresh.id, TEST_KEY_HEX);
    assert.equal(untouchedIg.credentials.access_token, 'fresh_ig_token');

    const updatedYt = getAccountWithCredentials(db, ytExpiring.id, TEST_KEY_HEX);
    assert.equal(updatedYt.credentials.access_token, 'new_yt_at');
    assert.equal(updatedYt.credentials.refresh_token, 'yt_rt_a');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker resolves account credentials per job and refreshes YouTube token on demand', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);
  try {
    fs.mkdirSync(config.uploadsDir, { recursive: true });
    const uploadPath = path.join(config.uploadsDir, 'u-multi.mp4');
    fs.writeFileSync(uploadPath, 'raw');

    const ytAcc = createAccount(db, {
      platform: 'youtube',
      label: 'Second Channel',
      platformUid: 'UC_2',
      credentials: { refresh_token: 'rt_channel_2' },
      tokenExpiry: '2020-01-01 00:00:00', // expired -> triggers on-demand refresh
    }, TEST_KEY_HEX);

    const igAcc = createAccount(db, {
      platform: 'instagram',
      label: '@brand2',
      platformUid: '178414_brand2',
      credentials: { access_token: 'ig_tok_brand2', ig_user_id: '178414_brand2' },
      tokenExpiry: '2099-01-01 00:00:00',
    }, TEST_KEY_HEX);

    createJobsForUpload(db, {
      uploadId: 'u-multi',
      platforms: ['youtube', 'instagram'],
      accountIds: { youtube: ytAcc.id, instagram: igAcc.id },
      title: 'Multi-account clip',
      originalFilename: 'clip.mp4',
      uploadPath,
    });

    const normalizeVideoImpl = async ({ outputPath }) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, 'norm');
      return outputPath;
    };

    let receivedYtCreds;
    let receivedIgCreds;
    let onDemandRefreshCalls = 0;

    await processNextJob({
      db,
      config,
      normalizeVideoImpl,
      refreshYouTubeAccessTokenImpl: async ({ refreshToken }) => {
        onDemandRefreshCalls += 1;
        assert.equal(refreshToken, 'rt_channel_2');
        return {
          accessToken: 'fresh_on_demand_yt_token',
          refreshToken,
          tokenExpiry: '2099-01-01 00:00:00',
        };
      },
      uploadToYouTubeImpl: async ({ credentials }) => {
        receivedYtCreds = credentials;
        return { remoteId: 'yt_2', remoteUrl: 'https://youtube.com/shorts/yt_2' };
      },
      logger: {},
    });

    await processNextJob({
      db,
      config,
      normalizeVideoImpl,
      uploadToInstagramImpl: async ({ credentials }) => {
        receivedIgCreds = credentials;
        return { remoteId: 'ig_2', remoteUrl: 'https://www.instagram.com/reel/ig_2/' };
      },
      logger: {},
    });

    assert.equal(onDemandRefreshCalls, 1);
    assert.equal(receivedYtCreds.accessToken, 'fresh_on_demand_yt_token');
    assert.equal(receivedYtCreds.refreshToken, 'rt_channel_2');
    assert.equal(receivedIgCreds.accessToken, 'ig_tok_brand2');
    assert.equal(receivedIgCreds.igUserId, '178414_brand2');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Express OAuth flows, /accounts management UI, and upload form account pickers', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);

  const mockGoogle = {
    auth: {
      OAuth2: class {
        generateAuthUrl(opts) {
          return `https://accounts.google.com/o/oauth2/v2/auth?state=${opts.state}&access_type=${opts.access_type}`;
        }
        async getToken(code) {
          assert.equal(code, 'yt_auth_code');
          return {
            tokens: {
              refresh_token: 'yt_oauth_rt',
              access_token: 'yt_oauth_at',
              expiry_date: Date.now() + 3600 * 1000,
            },
          };
        }
        setCredentials() {}
      },
    },
    youtube: () => ({
      channels: {
        list: async () => ({
          data: { items: [{ id: 'UC_OAUTH_1', snippet: { title: 'Creator Studio' } }] },
        }),
      },
    }),
  };

  const mockFetch = async (url) => {
    if (url.includes('code=ig_auth_code')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'short_ig_tok' }) };
    }
    if (url.includes('grant_type=fb_exchange_token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'long_ig_tok', expires_in: 5184000 }),
      };
    }
    if (url.includes('/me/accounts')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: [{
            id: 'page_1',
            name: 'Brand Page',
            instagram_business_account: { id: '178414_oauth', username: 'brand_reels' },
          }],
        }),
      };
    }
    throw new Error(`Unexpected OAuth fetch URL: ${url}`);
  };

  const app = createApp({ db, config, googleLib: mockGoogle, fetchImpl: mockFetch });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. YouTube OAuth start -> callback
    const ytStart = await fetch(`${baseUrl}/auth/youtube/start?label=My%20YT`, { redirect: 'manual' });
    assert.equal(ytStart.status, 302);
    const ytRedirect = new URL(ytStart.headers.get('location'));
    const ytState = ytRedirect.searchParams.get('state');
    assert.ok(ytState);

    const ytCb = await fetch(`${baseUrl}/auth/youtube/callback?code=yt_auth_code&state=${ytState}`, {
      redirect: 'manual',
    });
    assert.equal(ytCb.status, 302);
    assert.match(ytCb.headers.get('location'), /\/accounts\?msg=/);

    // 2. Instagram OAuth start -> callback
    const igStart = await fetch(`${baseUrl}/auth/instagram/start`, { redirect: 'manual' });
    assert.equal(igStart.status, 302);
    const igRedirect = new URL(igStart.headers.get('location'));
    const igState = igRedirect.searchParams.get('state');
    assert.ok(igState);

    const igCb = await fetch(`${baseUrl}/auth/instagram/callback?code=ig_auth_code&state=${igState}`, {
      redirect: 'manual',
    });
    assert.equal(igCb.status, 302);
    assert.match(igCb.headers.get('location'), /\/accounts\?msg=/);

    // 3. Reusing consumed state is rejected
    const replay = await fetch(`${baseUrl}/auth/instagram/callback?code=ig_auth_code&state=${igState}`, {
      redirect: 'manual',
    });
    assert.match(replay.headers.get('location'), /\/accounts\?err=/);

    // 4. Verify accounts listed on /accounts and /api/accounts
    const apiAccs = await (await fetch(`${baseUrl}/api/accounts`)).json();
    assert.equal(apiAccs.accounts.length, 2);
    const ytAcc = apiAccs.accounts.find((a) => a.platform === 'youtube');
    const igAcc = apiAccs.accounts.find((a) => a.platform === 'instagram');
    assert.equal(ytAcc.label, 'My YT');
    assert.equal(ytAcc.platform_uid, 'UC_OAUTH_1');
    assert.equal(igAcc.label, '@brand_reels');
    assert.equal(igAcc.platform_uid, '178414_oauth');

    const accPageHtml = await (await fetch(`${baseUrl}/accounts`)).text();
    assert.match(accPageHtml, /My YT/);
    assert.match(accPageHtml, /@brand_reels/);

    // 5. Upload form shows per-platform account pickers (and keeps configured .env default selectable)
    const uploadFormHtml = await (await fetch(`${baseUrl}/`)).text();
    assert.match(uploadFormHtml, /name="youtube_account_id"/);
    assert.match(uploadFormHtml, /name="instagram_account_id"/);
    assert.match(uploadFormHtml, /My YT/);
    assert.match(uploadFormHtml, /@brand_reels/);
    assert.match(uploadFormHtml, /Default \(\.env credentials\)/);

    // 6. Upload with selected account IDs stores account_id FK on jobs
    const form = new FormData();
    form.append('title', 'Picked Account Video');
    form.append('platforms', 'youtube');
    form.append('platforms', 'instagram');
    form.append('youtube_account_id', String(ytAcc.id));
    form.append('instagram_account_id', String(igAcc.id));
    form.append('video', new Blob(['video-bytes'], { type: 'video/mp4' }), 'v.mp4');

    const uploadRes = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploadJson = await uploadRes.json();
    const ytJob = uploadJson.jobs.find((j) => j.platform === 'youtube');
    const igJob = uploadJson.jobs.find((j) => j.platform === 'instagram');
    assert.equal(ytJob.account_id, ytAcc.id);
    assert.equal(igJob.account_id, igAcc.id);

    // 7. Reject incomplete JSON credentials on /api/accounts
    const badYtRes = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'youtube', label: 'Incomplete YT', credentials: {} }),
    });
    assert.equal(badYtRes.status, 400);

    const badIgRes = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'instagram', label: 'Incomplete IG', credentials: { access_token: 'tok' } }),
    });
    assert.equal(badIgRes.status, 400);

    const badExpiryRes = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: 'youtube',
        label: 'Bad Expiry YT',
        credentials: { refresh_token: 'rt_ok' },
        token_expiry: 'not-a-timestamp',
      }),
    });
    assert.equal(badExpiryRes.status, 400);

    // 8. Delete account via API
    const delRes = await fetch(`${baseUrl}/api/accounts/${ytAcc.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await (await fetch(`${baseUrl}/api/accounts`)).json()).accounts.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
