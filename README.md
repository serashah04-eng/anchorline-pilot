# Anchorline Capital: News-Driven Pilot

An autonomous system that reads company news and regulator filings, makes careful, explainable
**paper** trades in US stocks (Alpaca paper account, $100,000 of pretend money), emails a report every
evening before the US open, follows changes to the pilot's conditions sent by email, learns which
news sources to trust, and shows everything on a live dashboard. It runs 14 to 18 December 2026 with
nobody at the keyboard.

> Paper trading only. The code talks only to `paper-api.alpaca.markets`. This is a learning exercise,
> not investment advice.

## How it works

```
GitHub Actions (every 10 min, around the clock)
        │  POST /api/tick  (Bearer CRON_SECRET)
        ▼
Next.js on Vercel ── one "tick" ──────────────────────────────────────────────┐
  1. Read Gmail inbox → Gemini interprets Karthik's emails → update rules,     │
     reply with what was applied (only from the authorised address)           │
  2. Reconcile orders with Alpaca (fills → open/closed, record P&L)           │
  3. Closed trade → update that news source's trust score (learning)          │
  4. Exits: planned exit near the close of day 2, hard limit day 3,           │
     stop-loss / take-profit, everything sold on the last pilot day,          │
     trim if a position grows past the per-stock cap                         │
  5. News scan: Alpaca/Benzinga news + PR Newswire + SEC 8-K filings          │
     → filter → live prices → Gemini picks (reason, risk, confidence)         │
     → confidence × source trust ≥ bar → size ≤ 90% of the cap, keep cash     │
     Pre-market: trades are *planned*; at the open they are re-checked        │
     (skipped if already up too much) and placed                              │
  6. ~19:15 IST: daily email report to Karthik; final summary after Fri close │
        │                                                                     │
        ▼                                                                     │
Upstash Redis: trades, reasons, decisions, trust, costs, emails, rule log ◄───┘
Dashboards: /karthik (full picture + daily cost) · /family/01 (one family's share) · /owner (summary)
```

### The pilot's rules, and where they're enforced

| Rule | Where |
|---|---|
| Every buy comes from a specific news event, with a written reason and link | `analyst.ts` prompt + `Trade.news` / `Trade.reason`, shown on `/karthik` and in emails |
| Sold within 3 trading days | `manageExits` in `engine.ts`: normal exit near the close of day 2, forced on day 3 |
| No stock above 10% of the portfolio | Buy size ≤ 90% of the cap (`placeBuy`), plus a trim if a position drifts above it |
| Never run out of cash | Buys use **cash only** (never margin or buying power), keep `minCashPct` aside, long-only |
| ≥ 20 completed trades, but no trade without a good reason | Up to 6 new trades a day, a confidence bar, and a slightly lower bar when behind pace (never below 0.55) |
| Learns from closed trades | `trust.ts`: Beta(2,2) score per source; a win raises it, a loss lowers it; it multiplies the next trades' confidence by 0.6–1.4 |
| Follows changes emailed by Karthik | `inbox.ts`: Gemini turns the email into structured rule changes, which are range-checked, saved, logged and confirmed by reply |
| Ignores other or unsafe emails | Only `COMMAND_FROM` may change rules. It refuses live money, margin, shorting, revealing keys or >25% in one stock |

## Setup (about 30 minutes)

You need: GitHub, Vercel, an **Alpaca paper** account, a **Gemini API key**, and a **Gmail** account for the bot.

1. **Alpaca**: sign up at alpaca.markets, choose **Paper Trading**, then generate an API key ID and secret on the paper dashboard.
2. **Gemini**: create an API key at aistudio.google.com.
3. **Gmail App Password**: in the bot's Google Account, turn on 2-Step Verification, then go to Security → App passwords → create one (16 characters).
4. **Push this repo to GitHub** (public, so the graders can open it).
5. **Vercel**: Add New → Project → import the repo → Deploy.
   - Storage → **Upstash for Redis** → Create (free) → connect to the project. This adds `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
   - Settings → Environment Variables: add everything from `.env.example`. Set `APP_URL` to the deployment URL and `CRON_SECRET` to a long random string.
   - Redeploy.
6. **GitHub Actions secrets** (repo → Settings → Secrets and variables → Actions): add `APP_URL` and `CRON_SECRET`, with the same values as in Vercel.
7. **Test it** (Actions → Pilot scheduler → Run workflow, or `curl`):
   - `GET /api/status` shows which integrations are configured.
   - `/api/news-preview` (with the Bearer header) shows what the news sources return.
   - `/api/tick?dry=1&force=1&scan=1&report=1&html=1` runs a full scan and builds a report without trading, emailing or saving.
   - `/api/tick?force=1&report=1` sends a real test report email.

```bash
curl -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/tick?dry=1&force=1&scan=1&report=1&html=1"
```

## Running cost

Gemini tokens are recorded on every call and priced at paid-tier list rates (configurable). On the free
tier the actual bill is $0. Vercel Hobby, Upstash free, GitHub Actions, Alpaca paper and the news feeds cost nothing.
`/karthik` shows the cost per day.

## Local development

```bash
cp .env.example .env.local   # fill in keys; without Upstash it stores state in .data/store.json
npm install
npm run dev
```

## Fork notes (this deployment)
Forked from https://github.com/asmijain-creator/anchorline-news-pilot (all credit to the original author). Changes: Neon Postgres store (`DATABASE_URL`), `src/lib/risk.ts` deterministic gate + hard-limit clamping, mocked tests (`npm test`). See BUILD_STATUS.md and SUBMISSION.md.
