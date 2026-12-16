# BUILD_STATUS — Anchorline pilot (updated 16 Dec 2026, ~23:30 IST)

Base: fork of `asmijain-creator/anchorline-news-pilot` (attribution kept; no LICENSE file in the original). Own repo: `serashah04-eng/anchorline-pilot`.

| Requirement | Existing implementation | Status | Changes made | Test result |
|---|---|---|---|---|
| Alpaca paper only | `alpaca.ts` hard-codes paper URL | complete | + `assertPaperEndpoint` guard on every trading call | T7 pass (mocked) |
| Real news ingestion | `news.ts`: Alpaca/Benzinga, PR Newswire, SEC 8-K | complete | — | needs live keys |
| AI analysis, schema-validated | `analyst.ts`, `gemini.ts`, `rubric.ts` (JSON + 5-part rubric) | complete | — | Gemini key live-checked (HTTP 200) |
| Deterministic risk gate | inline in `engine.ts#placeBuy` | complete | + `risk.ts#checkBuy` final gate; result saved on trade (`riskChecks`) | T1–T6, T8, stale, kill switch pass |
| 10% cap incl. pending, cash reserve | `placeBuy` + trims | complete | gate re-checks exposure incl. pending | T4, T5 pass |
| 3-trading-day exit | `manageExits` (broker calendar) | complete | emailed limits clamped to ≤3 | T9 pass |
| Fill reconciliation | `engine.ts` reconcile, adopts untracked positions | complete | — | not unit-tested (needs broker mock) |
| Source reliability learning | `trust.ts` Beta(2,2) | complete | idempotent mirror in `risk.ts#applyOutcome` | T11 pass |
| Inbound email instructions | `inbox.ts` (IMAP, sender + auth check, Gemini → bounded rules, reply) | complete | + `enforceHardLimits` on every saved rule set | T12–T14 pass |
| Daily report pre-open | `report.ts`, once per period | complete | — | verify with `?dry=1&report=1&html=1` |
| Dashboards ×3 | `/karthik`, `/family/01`, `/owner`, `/audit` | complete | — | live 200 |
| Persistent DB | Upstash Redis | partial→complete when Neon attached | `store.ts` now Neon Postgres (jsonb KV + locks, auto-migrate), Upstash/local fallback | Neon attached, live persistentStorage: true |
| Scheduler | GitHub Actions every 10 min + Vercel crons | partial | APP_URL secret set | secrets set; first live tick OK |
| Cron endpoint auth | Bearer CRON_SECRET | complete | — | live: no-auth → 401 |
| Production build | next build | complete | — | pass |
| Gmail send/read | nodemailer + imapflow | complete | — | live: daily report sent 16 Dec |
