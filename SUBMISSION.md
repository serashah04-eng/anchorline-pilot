# SUBMISSION — Anchorline Capital news-driven paper-trading pilot

- **Live dashboard:** https://anchorline-pilot-hazel.vercel.app  (views: `/karthik`, `/family/01`, `/owner`, `/audit`) — verified HTTP 200 on 16 Dec 2026.
- **GitHub repository:** https://github.com/serashah04-eng/anchorline-pilot
- **Email sender / reader address:** _to be filled once the bot Gmail is configured_
- **Scheduler:** GitHub Actions (`.github/workflows/tick.yml`, `market-session.yml`, every 10 min) → `POST /api/tick` with Bearer secret; Vercel crons as backup. Status: APP_URL set; CRON_SECRET repo secret pending.
- **Paper-account connectivity:** verified 16 Dec 2026 (read-only): account ACTIVE, equity $100,000, broker clock reachable.
- **Database:** Neon Postgres attached via Vercel (`DATABASE_URL`); live `/api/status` reports persistentStorage: true.

## Honest timeline
The build was started on 16 Dec 2026 (~22:40 IST), after the stated submission deadline (13 Dec) and after pilot sessions 14 and 15 Dec. No trades were made on those days and none are backdated. With ~2.5 trading days left, the ≥20-completed-trade target is unlikely to be reached; the system will not force trades.

## Tests
`npm test` — 15/15 pass (all **mocked**: risk gate, paper-only guard, exposure, cash, duplicates, market closed, 3-trading-day exit, single learning update, email auth/unsafe/clamping, stale news, kill switch).
Live checks: production build pass; all dashboard routes 200; `/api/tick` without auth → 401; Gemini key → HTTP 200.
Live dry run (16 Dec, market open): real news → Gemini → rubric → risk gate → "[dry] would buy 297 CRTO (~7.9%)"; weaker items skipped with recorded reasons; no order placed.
Not yet automated: fill reconciliation against a broker mock; no-trade-day report (verify via `/api/tick?dry=1&report=1&html=1` with auth).

## Remaining manual actions
1. ~~Alpaca paper keys~~ done.
2. ~~Neon~~ done.
3. Bot Gmail: set `GMAIL_USER`, `GMAIL_APP_PASSWORD` in Vercel.
4. Add GitHub Actions secret `CRON_SECRET` (same value as Vercel's).
5. Share paper key pair + bot email with the assessors via their form.

## Assumptions / limitations
- Family view uses 14 equal shares (demo assumption) unless `FAMILY_SHARES` is set.
- Gemini cost figures are estimates from documented list prices; Vercel/Neon/GitHub free tiers assumed $0.
- Long-only; market orders; stop-loss/take-profit checked every tick (~10 min), not exchange-native.
