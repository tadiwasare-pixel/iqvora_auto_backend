# IQVORA Auto-Scraper

A starter full-stack educational research pipeline: topic upload → source retrieval → AI-generated study Q&A → Supabase records → JSONL export → optional Google Drive backup → mobile dashboard.

## Important reality check

This is a working starter, not a promise of unlimited free compute. Free hosting, database, search and AI plans have changing quotas, rate limits and sleep policies. Uptime monitors do not guarantee a free Render instance stays awake. One million topics will almost certainly exceed free-tier limits and may take much longer than the estimates in the original proposal. Start with 20–100 topics, measure throughput and cost, then scale responsibly.

The current source adapters use Wikipedia's summary API and DuckDuckGo Instant Answer API. DuckDuckGo's instant-answer endpoint is not a general web crawler and often returns no answer. The system deliberately does not bypass access controls, paywalls, robots rules or provider limits. Only collect material you are allowed to use, respect source licences, and retain source URLs.

## Architecture

- `backend/server.js`: authenticated REST API, topic import, workers, records, exports and backup trigger.
- `backend/workers/collector.js`: Wikipedia + DuckDuckGo evidence collection and AI provider fallback.
- `backend/workers/drive.js`: optional Google Drive JSONL backup.
- `database/schema.sql`: Supabase schema and atomic topic-claim function.
- `frontend-monitoring/`: responsive dashboard.

## Setup

1. Create a Supabase project.
2. Open Supabase SQL Editor and run `database/schema.sql`.
3. In Supabase project settings, copy the Project URL and **service-role** key. Keep the service-role key private.
4. Install Node.js 20+ locally.
5. In `backend/`, run `npm install`.
6. Copy `.env.example` to `.env`, then fill in `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and a long random `ADMIN_TOKEN`.
7. Add at least one supported AI key: Gemini, Groq or OpenRouter. Keep all keys only in backend environment variables.
8. Run `npm start` from `backend/`.
9. Open `frontend-monitoring/index.html` in a browser, enter the backend URL and admin token, then Connect.
10. Upload a UTF-8 `topics.txt` file with one topic per line, then Start.

For local browser testing, set `DASHBOARD_ORIGIN` to the exact origin serving the frontend. If opening the HTML as a `file://` URL causes CORS issues, serve the folder with a local static server and set the matching origin.

## API endpoints

All `/api/*` endpoints require `Authorization: Bearer <ADMIN_TOKEN>`.

- `GET /health` — health check (no auth)
- `GET /api/status` — totals, progress, events and worker status
- `POST /api/topics/upload` — multipart form field `file`, `.txt` only
- `POST /api/start`, `/api/pause`, `/api/resume`
- `GET /api/records?q=topic`
- `GET /api/export` — JSONL download (currently first 10,000 rows)
- `GET /api/providers` — configured provider flags
- `POST /api/backup` — manual Google Drive backup

## Google Drive

1. Create a Google Cloud project and enable Google Drive API.
2. Create a service account and download its JSON credentials.
3. Create a Drive folder and share it with the service-account email as an editor.
4. Put the service-account JSON on one line in `GOOGLE_SERVICE_ACCOUNT_JSON` and the folder ID in `GOOGLE_DRIVE_FOLDER_ID`.
5. Set `BACKUP_EVERY_RECORDS=1000`.

The sample backup exports up to 10,000 most recent records per run. For production-scale backups, implement paginated incremental exports with a durable backup cursor and verify uploaded files. Do not assume a backup is successful until the API confirms it.

## Deployment

### Render backend
- Create a Web Service from the GitHub repository.
- Root directory: `backend`
- Build command: `npm install`
- Start command: `npm start`
- Add environment variables from `.env.example`.
- Set `DASHBOARD_ORIGIN` to your deployed frontend origin.
- Keep the Supabase service-role key and all AI keys in Render environment variables only.

### Vercel dashboard
- Import the repository.
- Set the project root to `frontend-monitoring`.
- Deploy as a static site.
- Connect using the deployed Render URL and the admin token.

Never commit `.env`, service-role keys, Google credentials or AI keys. Use HTTPS in production.

## Known limitations before production use

- Queue execution state (`currentJobId` and pause state) is held in backend memory. A restart requires operator intervention; add a durable job-resume controller before unattended production.
- The current retry policy marks a topic failed after a provider/source error. A production version should use bounded retries, dead-letter handling and exponential backoff.
- `WORKER_COUNT` is capped at 10, but each worker is rate-limited. More workers do not create more free API quota.
- `MAX_TOPICS_PER_HOUR` is a conservative application throttle, not a provider quota guarantee.
- Provider usage shown in this starter is a call count, not a reliable remaining-quota meter. The providers do not expose a common free-quota endpoint.
- Hugging Face token is included as a configuration placeholder; this starter does not call Hugging Face inference because model availability and free inference access vary.
- Storage usage is not shown because Supabase plan usage is not reliably available through this app's database API.
- JSONL export and Drive backup are capped at 10,000 rows per request. Add cursor-based export/backup for large datasets.
- Search results and AI-generated content must be reviewed for correctness, duplication, licensing and suitability before training a model.

## Suggested first test

Upload 10–20 topics, verify that records contain source URLs and sensible answers, test pause/resume, download JSONL, and test Drive backup. Do not upload one million topics until the small test passes.
