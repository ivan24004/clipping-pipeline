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

## Reel Idea Agents

`npm run ideas` runs two LLM agents in a feedback loop to produce Reel ideas for a niche. Every idea is a clip from an existing movie / TV show / stream plus an on-screen text overlay (no AI-generated footage or music).

The agents exchange JSON whose shape is enforced by the model API (OpenAI structured outputs, or a forced tool call on Anthropic) using the schemas in `src/agents/schemas.js`; set `LLM_ENFORCE_SCHEMA=false` for endpoints that do not support this.

1. The **idea generator** proposes 100 ideas (4 parallel batches of 25). Each has the on-screen text, a caption, a broad `scene` (what kind of scene the text needs, plus optional source hints), and `audio`: a `mode` of `clip_audio` (the clip's own sound, no music), `music_over_clip`, or `music_only` (clip muted), and a `musicIdea` for the music modes. It does not name exact episodes or quotes.
2. The **evaluator** estimates each idea's chance of reaching the viral target (default 100K views / 20K likes / 20K shares), then ranks and comments on the best 20.
3. For each of those 20 the evaluator looks for real footage that matches: it returns a `clip` (source, type, season / episode / episode title, and a `section` with start cue, end cue, description, approximate timestamp) that can be handed to another agent, and a real song (`audio.music`: track, artist, version) when the idea wants music. Ideas with no real scene are dropped; a music idea with no song falls back to `clip_audio`.
4. The comments, the scenes found, and the evaluator's guidance feed the next round. This repeats 5 times.
5. The evaluator picks the final 10 from all shortlisted ideas for human review.

### Web search

`npm run ideas -- --web-search` (or `IDEA_WEB_SEARCH=true`) lets the evaluator search the web in step 3 instead of relying on the model's memory. A scene is then kept only if its `clip.sourceUrl` is a page the search actually returned, and the queries used are saved with each idea (`match.queries`). The generator never searches. This uses the OpenAI Responses API `web_search` tool (`LLM_PROVIDER=openai` only), makes one search-enabled call per shortlisted idea, and search calls may be billed separately from tokens. The linked page is not checked against the quoted lines, so a human still needs to verify each clip.

```bash
npm run ideas -- --niche boardgames            # full run: 5 x 100 ideas -> top 10
npm run ideas -- --dry-run --rounds 2 --ideas 10 --top 3 --final 2   # offline smoke test, no API key
```

Output goes to `data/idea-runs/<niche>-<timestamp>/`: `round-N.json` (all ideas, shortlist, comments), `final.json`, and `report.md`.

### Configuration

Set `LLM_API_KEY` and `LLM_MODEL` in `.env`. `LLM_PROVIDER=openai` works with any OpenAI-compatible endpoint (set `LLM_BASE_URL` for OpenRouter and similar); `LLM_PROVIDER=anthropic` uses the Anthropic Messages API.

### Cost

A full run makes 126 LLM calls (20 generator, 6 evaluator, 100 scene lookups). With web search, each lookup costs roughly 10K tokens, so raise `IDEA_MAX_TOTAL_TOKENS` or lower `--top`. To keep it cheap, set `IDEA_GENERATOR_MODEL` to a small model and `IDEA_EVALUATOR_MODEL` to a stronger one; the generator produces most of the tokens. The run aborts if it exceeds `IDEA_MAX_TOTAL_TOKENS` (default 1,500,000) or `IDEA_MAX_COST_USD` (needs the `IDEA_*_PRICE` values, in USD per 1M tokens, plus `IDEA_WEB_SEARCH_PRICE`, in USD per 1,000 searches, when web search is on). The report shows tokens used and, when prices are set, cost.

### Adding a Niche

Copy `src/agents/niches/boardgames.json` to a new file, edit `id`, `name`, `audience`, `tone`, `themes`, `clipSources`, `avoid`, and optionally `viralTarget`, then run `npm run ideas -- --niche <id>` (or pass a path to any `.json` file).

### Caveats

- Virality percentages are model estimates, not calibrated predictions.
- Models can cite scenes that do not exist. Confirm each clip before editing.
- Reusing movie, TV, and stream footage and commercial music can trigger copyright claims; check rights for each clip and track.
