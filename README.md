# Clipping Pipeline — Local Shorts & Reels Uploader

Self-hosted Node.js web app that accepts a local video upload, normalizes it with `ffmpeg` to 9:16 vertical (`<=60s`, H.264/AAC), and publishes it to **YouTube Shorts** and **Instagram Reels** using only local disk storage.

## Architecture

- **Express server (`src/server.js`, `src/app.js`)**: Minimal HTML upload form streaming multipart uploads directly to `./uploads/`, JSON job API (`/api/jobs`), and a `/processed/:filename` endpoint serving normalized MP4s for Instagram Graph API ingestion.
- **SQLite (`src/db.js`, `better-sqlite3`)**: Stores per-platform upload jobs (`jobs`) and OAuth tokens (`oauth_tokens`). Each selected platform gets its own job row so a YouTube failure never blocks Instagram (and vice versa).
- **Worker (`src/worker.js`)**: Polls pending jobs, normalizes each uploaded video once into `./processed/<upload_id>.mp4` via `ffmpeg`, uploads independently per platform, and retries failed jobs with exponential backoff.

## Prerequisites

- **Node.js >= 20**
- **ffmpeg** available on `PATH` (or set `FFMPEG_PATH` in `.env`)
- A public HTTPS tunnel (**Cloudflare Tunnel** or **ngrok**) pointing to your local server if publishing to Instagram Reels

## Quick Start

```bash
cp .env.example .env
# Edit .env with your YouTube and Instagram credentials + PUBLIC_BASE_URL
npm install
npm start        # terminal 1: Express server on http://127.0.0.1:3000
npm run worker   # terminal 2: Background normalization & upload worker
```

Run tests:

```bash
npm test
```

## Exposing `./processed/` for Instagram Reels

Instagram's Graph API (`POST /{ig-user-id}/media` with `media_type=REELS`) requires a **publicly reachable HTTPS `video_url`** so Meta's servers can download the video. This app serves normalized videos at `GET /processed/<filename>`.

Expose your local Express server with either:

- **Cloudflare Tunnel**:
  ```bash
  cloudflared tunnel --url http://127.0.0.1:3000
  ```
- **ngrok**:
  ```bash
  ngrok http 3000
  ```

Set `PUBLIC_BASE_URL` in `.env` to the tunnel's HTTPS origin (e.g. `https://abc123.trycloudflare.com`, no trailing slash).

## YouTube Data API v3 OAuth2 Setup

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Enable **YouTube Data API v3** under **APIs & Services -> Library**.
3. Configure the **OAuth consent screen** (External or Internal) and add your Google account as a test user if the app is in Testing mode.
4. Create an **OAuth 2.0 Client ID** (Web application) under **APIs & Services -> Credentials**.
   - Add `http://localhost:3000/auth/youtube/callback` as an Authorized redirect URI.
5. Copy the Client ID and Client Secret into `.env` (`YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`).
6. Obtain a refresh token with scope `https://www.googleapis.com/auth/youtube.upload` (using `access_type=offline&prompt=consent`) and set `YOUTUBE_REFRESH_TOKEN` in `.env`.

## Instagram Graph API Setup

### Prerequisites (Required by Meta)
- Your Instagram account **must be a Professional account (Business or Creator)** — personal accounts cannot publish via the Content Publishing API.
- The Instagram Professional account **must be linked to a Facebook Page** that you administer (Instagram app -> Settings -> Account -> Sharing to other apps -> Facebook, or via Meta Business Suite).

### Steps
1. Create an app in [Meta for Developers](https://developers.facebook.com/) (Business type) and add the **Instagram Graph API** / **Facebook Login for Business** product.
2. Copy the App ID and App Secret into `.env` (`IG_APP_ID`, `IG_APP_SECRET`).
3. Request the permissions:
   - `instagram_basic`
   - `instagram_content_publish`
   - `pages_show_list`
   - `pages_read_engagement`
4. Exchange your short-lived user token for a **60-day long-lived token** via `GET https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=...&client_secret=...&fb_exchange_token=...`.
5. Look up your linked Facebook Page ID (`GET /me/accounts`) and then query `GET /{page-id}?fields=instagram_business_account` to obtain your `IG_USER_ID`.
6. Set `IG_ACCESS_TOKEN` and `IG_USER_ID` in `.env`.
