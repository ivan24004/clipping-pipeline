# Clipping Pipeline — Local Shorts & Reels Uploader

Self-hosted Node.js web app that accepts a local video upload, normalizes it with `ffmpeg` to 9:16 vertical (`<=60s`, H.264/AAC), and publishes it to **YouTube Shorts** and **Instagram Reels** using only local disk storage.

## Architecture

- **Express server (`src/server.js`, `src/app.js`)**: Minimal HTML upload form with per-platform account pickers streaming multipart uploads directly to `./uploads/`, an `/accounts` management page, OAuth2 consent/callback endpoints (`/auth/youtube/*`, `/auth/instagram/*`), JSON APIs (`/api/jobs`, `/api/accounts`), and a `/processed/:filename` endpoint serving normalized MP4s for Instagram Graph API ingestion.
- **SQLite (`src/db.js`, `better-sqlite3`)**: Stores multi-account records (`accounts`, with AES-256-GCM encrypted `credentials` blobs via `src/crypto.js` and `UNIQUE(platform, label)`) and per-platform upload jobs (`jobs` with `account_id` foreign key). Each selected platform gets its own job row so a YouTube failure never blocks Instagram (and vice versa).
- **Worker (`src/worker.js`, `src/tokenRefresh.js`)**: Polls pending jobs, normalizes each uploaded video once into `./processed/<upload_id>.mp4` via `ffmpeg`, decrypts the selected account's credentials (refreshing YouTube access tokens on demand), uploads independently per platform with exponential backoff retries, and runs a daily background task refreshing tokens expiring within 7 days (including Instagram 60-day long-lived token `fb_exchange_token` refresh).

## Prerequisites

- **Node.js >= 20**
- **ffmpeg** available on `PATH` (or set `FFMPEG_PATH` in `.env`)
- A public HTTPS tunnel (**Cloudflare Tunnel** or **ngrok**) pointing to your local server if publishing to Instagram Reels

## Quick Start

```bash
cp .env.example .env
# Generate a 32-byte MASTER_KEY for encrypting stored account credentials:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# Edit .env with MASTER_KEY, YouTube/Instagram OAuth app credentials, and PUBLIC_BASE_URL
npm install
npm start        # terminal 1: Express server on http://127.0.0.1:3000
npm run worker   # terminal 2: Background normalization, upload & daily token refresh worker
```

Open `http://127.0.0.1:3000/accounts` to connect one or more YouTube and Instagram accounts via OAuth (or add existing tokens manually), then pick target accounts per platform on `http://127.0.0.1:3000/`.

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

### Securing Tunneled Access

- By default (when `ADMIN_PASSWORD` is unset), all routes except `GET /health` and `GET /processed/:filename` reject non-loopback and tunneled requests (detected via `CF-Connecting-IP`, `X-Forwarded-For`, `Forwarded`, or `X-Real-IP`), so tunnel visitors cannot upload videos or manage accounts.
- Set `ADMIN_PASSWORD` in `.env` if you want to access the web UI or API remotely through the tunnel (prompts for HTTP Basic Auth in browsers; also accepts `Authorization: Bearer <ADMIN_PASSWORD>`).
- For defense in depth with named Cloudflare Tunnels, restrict ingress rules to `/processed/*` only.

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

## Reel Idea Generator

`npm run ideas` asks one LLM, in a single call, for Reel ideas for a niche. Every idea is a clip from an existing movie / TV show / stream plus an on-screen text overlay and optionally an existing song (no AI-generated footage or music).

By default it returns 9 ideas, 3 for each audio mode:

- `music_only`: the clip is muted and only the song plays.
- `clip_audio`: only the clip's own sound; `music` is `null`.
- `music_over_clip`: the song is layered over the clip's sound.

Each idea has the `overlayText`, a `clip` (source, type, season / episode / episode title when the model is sure, start cue, end cue, description, and the `searchQuery` that should find it), `audio` (`mode` and `music`: track, artist, version), a `caption`, and `whyItWorks`. The reply's shape is enforced by the model API (OpenAI structured outputs, or a forced tool call on Anthropic) using the schema in `src/agents/schemas.js`; set `LLM_ENFORCE_SCHEMA=false` for endpoints that do not support this.

```bash
npm run ideas -- --niche boardgames            # 9 ideas, 3 per audio mode
npm run ideas -- --niche breakup --per-mode 5  # 15 ideas
npm run ideas -- --dry-run                     # offline smoke test, no API key
```

Output goes to `data/idea-runs/<niche>-<timestamp>/`: `ideas.json` (structured, for handing to a clip-finding step) and `report.md`.

### Configuration

Set `LLM_API_KEY` and `LLM_MODEL` in `.env`. `LLM_PROVIDER=openai` works with any OpenAI-compatible endpoint (set `LLM_BASE_URL` for OpenRouter and similar); `LLM_PROVIDER=anthropic` uses the Anthropic Messages API.

### Cost

A run is one call of roughly 3,000 tokens for 9 ideas (a second call only if the reply is unusable), so a strong model is affordable and names much more recognizable, findable scenes than a small one. The run aborts if it exceeds `IDEA_MAX_TOTAL_TOKENS` (default 200,000) or `IDEA_MAX_COST_USD` (needs `LLM_INPUT_PRICE` and `LLM_OUTPUT_PRICE`, in USD per 1M tokens). The report shows tokens used and, when prices are set, cost.

### Adding a Niche

Copy `src/agents/niches/boardgames.json` to a new file and edit `id`, `name`, `topic` (what the on-screen text must be about), `audience`, `tone`, and optionally `themes`, `clipSources`, and `avoid`, then run `npm run ideas -- --niche <id>` (or pass a path to any `.json` file). The audience and tone also set the voice: `breakup.json` targets under-30s and gets lowercase, slang-heavy text.

### Caveats

- Clips and songs come from the model's memory and are not checked; models can cite scenes that do not exist. Confirm each clip before editing.
- Reusing movie, TV, and stream footage and commercial music can trigger copyright claims; check rights for each clip and track.

## Reel Maker

`npm run make` turns the ideas in an `ideas.json` into finished 1080x1920 MP4s without using a model:

1. **Find the clip:** searches YouTube for the idea's `searchQuery` (through `yt-dlp`) and keeps results under 10 minutes.
2. **Find the section:** downloads each result's English captions and looks for the lines quoted in the idea's start and end cues. A video of 25 seconds or less is used whole when no line matches.
3. **Find the song:** looks up the track and artist in the iTunes Search API and uses its 30-second preview.
4. **Edit:** `ffmpeg` trims the section (3 to 20 seconds), centers it over a blurred copy of itself, writes the on-screen text above it, and applies the idea's audio mode (song only, clip sound only, or song under the clip sound).

```bash
npm run make -- --ideas data/idea-runs/<run>/ideas.json                 # every idea
npm run make -- --ideas data/idea-runs/<run>/ideas.json --idea idea-04  # one idea
```

Videos go to `videos/` next to `ideas.json`, with `manifest.json` and `report.md` listing, per idea, the source video, the section used, the song, and a status:

- `rendered`: both cues were matched in the captions.
- `needs review`: a video was made, but the section or song was a fallback (the note says which).
- `failed`: no usable video or section; the candidates that were tried are listed.

Clips are looked for in this order, with no API keys:

- **Music-only ideas:** a Tenor GIF, then a Giphy GIF (looped to 12 seconds), then YouTube. The GIF must name the show or film in its tags, and the Reel is marked `needs_review` because nothing checks it is the right moment.
- **Ideas where the clip's sound is heard:** a [clip.cafe](https://clip.cafe) clip of the same title whose subtitles contain a quoted line of three or more words, then YouTube.

Tenor, Giphy and clip.cafe are read from their public pages, so a change to those pages makes the maker fall back to YouTube.

If YouTube answers downloads with "Sign in to confirm you're not a bot", set `YT_COOKIES_FILE` to a cookies.txt file exported from a browser signed in to YouTube. The file is a login credential and automated downloads can get the account banned, so use a throwaway account and keep the file outside the repository.

Each Reel is a vertical 1080x1920 video with the clip centered in its own shape (as wide as the Reel, or narrower for tall clips), on a blurred copy of itself. All text stays at least 5% away from the left and right edges; a line that is too wide is shrunk to fit.

When the clip's own sound is heard, subtitles are drawn from the video's timed YouTube captions, at no token cost. A video without captions is still used, but the Reel is marked `needs_review` with a note.

For `music_over_clip` ideas the generator sets `audio.musicVolume` (10-100): the song's level as a percentage of the dialogue's, lower the more talking there is (default 35). Override it for one idea with `--music-volume <5-100>`.

Fix a single idea by hand with `--url <youtube url>` or `--file <video>`, `--start <seconds> --end <seconds>`, and `--music <audio file>`.

`--model-fallback` asks the model (`MAKER_LLM_MODEL`, default `LLM_MODEL`) to place the section from the timed transcript when no quoted line matches, at roughly 1,000 to 3,000 tokens per idea. It is off by default.

Requires `yt-dlp`, `ffmpeg` and `ffprobe` (`pip install -U yt-dlp`). The finished MP4 can be uploaded through the web UI like any other video.

### Caveats

- Nothing checks that the video found is the scene the idea meant; watch every Reel before posting.
- Downloading from YouTube is subject to YouTube's terms of service, and film, TV and music are copyrighted. The song is baked into the file, so platforms may mute or remove the Reel. Clearing rights is your responsibility.
