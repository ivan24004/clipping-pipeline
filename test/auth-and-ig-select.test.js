import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb, listAccounts, getAccountWithCredentials } from '../src/db.js';
import { createApp } from '../src/app.js';

const TEST_KEY_HEX = crypto.randomBytes(32).toString('hex');

function makeTempConfig(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipping-sec-'));
  return {
    root,
    config: loadConfig({
      APP_ROOT: root,
      MASTER_KEY: TEST_KEY_HEX,
      DB_PATH: './data/test.db',
      UPLOADS_DIR: './uploads',
      PROCESSED_DIR: './processed',
      PUBLIC_BASE_URL: 'https://tunnel.example.com',
      IG_APP_ID: 'ig-app-id',
      IG_APP_SECRET: 'ig-app-secret',
      IG_REDIRECT_URI: 'http://localhost:3000/auth/instagram/callback',
      ...overrides,
    }),
  };
}

test('without ADMIN_PASSWORD, tunneled requests are blocked on admin routes but allowed on /processed and /health', async () => {
  const { root, config } = makeTempConfig({ ADMIN_PASSWORD: '' });
  const db = openDb(config.dbPath);
  const app = createApp({ db, config });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    fs.writeFileSync(path.join(config.processedDir, 'clip.mp4'), 'mp4-bytes');

    // Direct localhost access works
    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/accounts`)).status, 200);

    // Tunneled access (Cloudflare / ngrok forwarding headers) is blocked on admin/upload/API routes
    const cfHeaders = { 'CF-Connecting-IP': '203.0.113.10' };
    const xffHeaders = { 'X-Forwarded-For': '203.0.113.10' };

    assert.equal((await fetch(`${baseUrl}/`, { headers: cfHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/accounts`, { headers: xffHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/accounts`, { headers: cfHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/accounts/1`, { method: 'DELETE', headers: xffHeaders })).status, 403);

    // Public endpoints (/health and /processed/:filename) remain reachable through the tunnel
    assert.equal((await fetch(`${baseUrl}/health`, { headers: cfHeaders })).status, 200);
    const procRes = await fetch(`${baseUrl}/processed/clip.mp4`, { headers: cfHeaders });
    assert.equal(procRes.status, 200);
    assert.equal(await procRes.text(), 'mp4-bytes');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('with ADMIN_PASSWORD set, Basic and Bearer auth protect admin routes while /processed stays public', async () => {
  const { root, config } = makeTempConfig({ ADMIN_PASSWORD: 'super-secret-password' });
  const db = openDb(config.dbPath);
  const app = createApp({ db, config });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    fs.writeFileSync(path.join(config.processedDir, 'pub.mp4'), 'public-video');

    // Unauthenticated rejected with 401 + WWW-Authenticate
    const unauth = await fetch(`${baseUrl}/accounts`);
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') || '', /^Basic /);

    // Wrong credentials rejected
    const badBearer = await fetch(`${baseUrl}/api/accounts`, {
      headers: { Authorization: 'Bearer wrong-password' },
    });
    assert.equal(badBearer.status, 401);

    const badBasic = await fetch(`${baseUrl}/accounts`, {
      headers: { Authorization: `Basic ${Buffer.from('admin:wrong').toString('base64')}` },
    });
    assert.equal(badBasic.status, 401);

    // Valid Bearer and Basic succeed even with tunnel headers
    const okBearer = await fetch(`${baseUrl}/api/accounts`, {
      headers: {
        Authorization: 'Bearer super-secret-password',
        'CF-Connecting-IP': '203.0.113.20',
      },
    });
    assert.equal(okBearer.status, 200);

    const okBasic = await fetch(`${baseUrl}/accounts`, {
      headers: {
        Authorization: `Basic ${Buffer.from('owner:super-secret-password').toString('base64')}`,
        'X-Forwarded-For': '203.0.113.20',
      },
    });
    assert.equal(okBasic.status, 200);

    // /processed stays public without auth
    const procRes = await fetch(`${baseUrl}/processed/pub.mp4`);
    assert.equal(procRes.status, 200);
    assert.equal(await procRes.text(), 'public-video');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Instagram OAuth paginates /me/accounts and lets user choose among multiple linked profiles', async () => {
  const { root, config } = makeTempConfig();
  const db = openDb(config.dbPath);

  const mockFetch = async (url) => {
    if (url.includes('code=ig_multi_code')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'short_tok' }) };
    }
    if (url.includes('grant_type=fb_exchange_token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: 'long_tok_multi', expires_in: 5184000 }),
      };
    }
    if (url.includes('/me/accounts') && !url.includes('page=2')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: [
            { id: 'page_no_ig', name: 'Personal Page Without IG' },
          ],
          paging: {
            next: 'https://graph.facebook.com/v21.0/me/accounts?page=2',
          },
        }),
      };
    }
    if (url.includes('page=2')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: [
            {
              id: 'page_a',
              name: 'Page A',
              instagram_business_account: { id: '178414_A', username: 'brand_a' },
            },
            {
              id: 'page_b',
              name: 'Page B',
              instagram_business_account: { id: '178414_B', username: 'brand_b' },
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const app = createApp({ db, config, fetchImpl: mockFetch });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Start OAuth
    const startRes = await fetch(`${baseUrl}/auth/instagram/start`, { redirect: 'manual' });
    assert.equal(startRes.status, 302);
    const state = new URL(startRes.headers.get('location')).searchParams.get('state');

    // 2. Callback finds 2 profiles on page 2 and redirects to /auth/instagram/select
    const cbRes = await fetch(`${baseUrl}/auth/instagram/callback?code=ig_multi_code&state=${state}`, {
      redirect: 'manual',
    });
    assert.equal(cbRes.status, 302);
    const selectLocation = cbRes.headers.get('location');
    assert.match(selectLocation, /^\/auth\/instagram\/select\?token=/);
    const token = new URL(selectLocation, baseUrl).searchParams.get('token');

    // 3. Selection page lists both profiles discovered on page 2
    const selectPage = await fetch(`${baseUrl}${selectLocation}`);
    assert.equal(selectPage.status, 200);
    const html = await selectPage.text();
    assert.match(html, /@brand_a/);
    assert.match(html, /@brand_b/);
    assert.match(html, /178414_A/);
    assert.match(html, /178414_B/);

    // 4. Submit selection choosing only @brand_b with a custom label
    const submitBody = new URLSearchParams({
      token,
      selected_ids: '178414_B',
      label_178414_B: 'Brand B Reels',
    });
    const submitRes = await fetch(`${baseUrl}/auth/instagram/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: submitBody.toString(),
      redirect: 'manual',
    });
    assert.equal(submitRes.status, 302);
    assert.match(submitRes.headers.get('location'), /\/accounts\?msg=/);

    // 5. Only @brand_b was saved, with encrypted credentials
    const accounts = listAccounts(db, { platform: 'instagram' });
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].label, 'Brand B Reels');
    assert.equal(accounts[0].platform_uid, '178414_B');
    const full = getAccountWithCredentials(db, accounts[0].id, TEST_KEY_HEX);
    assert.equal(full.credentials.access_token, 'long_tok_multi');
    assert.equal(full.credentials.ig_user_id, '178414_B');

    // 6. Reusing consumed selection token fails
    const replayRes = await fetch(`${baseUrl}/auth/instagram/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: submitBody.toString(),
      redirect: 'manual',
    });
    assert.equal(replayRes.status, 302);
    assert.match(replayRes.headers.get('location'), /\/accounts\?err=/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
