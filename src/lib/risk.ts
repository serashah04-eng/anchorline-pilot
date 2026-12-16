// Deterministic, dependency-free risk checks. The AI proposes; this code decides.
// Kept import-free so it can be unit-tested directly with `node --test`.

export const HARD = {
  maxPositionPctCeiling: 10, // assignment rule: no stock above 10% of equity - emails may only tighten it
  maxHoldDaysCeiling: 3, // assignment rule: sold within 3 trading days
  minCashPctFloor: 2, // never exhaust cash
  minConfidenceFloor: 0.5,
  paperHost: "paper-api.alpaca.markets",
};

export interface RuleLimits {
  maxPositionPct: number;
  maxHoldDays: number;
  targetHoldDays: number;
  minCashPct: number;
  minConfidence: number;
  maxNewTradesPerDay: number;
  stopLossPct: number;
  takeProfitPct: number;
}

/** Clamp any rule set (e.g. after an emailed change) back inside the mandatory assignment limits. */
export function enforceHardLimits<T extends RuleLimits>(r: T): T {
  const n = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  const out = { ...r };
  out.maxPositionPct = Math.min(HARD.maxPositionPctCeiling, Math.max(0.5, n(r.maxPositionPct, 10)));
  out.maxHoldDays = Math.min(HARD.maxHoldDaysCeiling, Math.max(1, Math.round(n(r.maxHoldDays, 3))));
  out.targetHoldDays = Math.min(out.maxHoldDays, Math.max(1, Math.round(n(r.targetHoldDays, 2))));
  out.minCashPct = Math.min(90, Math.max(HARD.minCashPctFloor, n(r.minCashPct, 10)));
  out.minConfidence = Math.min(0.99, Math.max(HARD.minConfidenceFloor, n(r.minConfidence, 0.65)));
  out.maxNewTradesPerDay = Math.min(20, Math.max(0, Math.round(n(r.maxNewTradesPerDay, 6))));
  out.stopLossPct = Math.min(50, Math.max(0.5, n(r.stopLossPct, 4)));
  out.takeProfitPct = Math.min(100, Math.max(0.5, n(r.takeProfitPct, 8)));
  return out;
}

export function assertPaperEndpoint(url: string): void {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    /* fallthrough */
  }
  if (host !== HARD.paperHost) throw new Error(`Refusing non-paper trading endpoint: ${host || url}`);
}

export interface BuyProposal {
  symbol: string;
  newsUrl?: string;
  newsPublishedAt?: string;
  newsId?: string;
  adjustedScore: number; // confidence after source trust, 0..1
  qty: number;
  price: number;
}
export interface BookState {
  equity: number;
  cash: number;
  pendingBuyNotional: number;
  existingNotional: number; // current market value + pending buys already in this symbol
  marketOpen: boolean;
  tradedNewsIds: string[];
  openOrPendingSymbols: string[];
  killSwitch: boolean;
  now?: Date;
}
export interface RiskResult {
  ok: boolean;
  checks: { name: string; pass: boolean; detail: string }[];
}

export function checkBuy(p: BuyProposal, s: BookState, r: RuleLimits & { maxNewsAgeHours?: number }): RiskResult {
  const rules = enforceHardLimits(r);
  const now = s.now ?? new Date();
  const notional = p.qty * p.price;
  const checks: RiskResult["checks"] = [];
  const add = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });

  add("kill_switch", !s.killSwitch, s.killSwitch ? "Trading paused / kill switch on" : "off");
  add("market_open", s.marketOpen, s.marketOpen ? "open" : "Market closed per broker clock");
  let urlOk = false;
  try {
    urlOk = !!p.newsUrl && /^https?:$/.test(new URL(p.newsUrl).protocol);
  } catch {
    urlOk = false;
  }
  add("news_url", urlOk, urlOk ? p.newsUrl! : "Missing or invalid news URL");
  const ageH = p.newsPublishedAt ? (now.getTime() - new Date(p.newsPublishedAt).getTime()) / 36e5 : Infinity;
  const maxAge = r.maxNewsAgeHours ?? 72;
  add("news_fresh", Number.isFinite(ageH) && ageH >= -1 && ageH <= maxAge, `age ${Number.isFinite(ageH) ? ageH.toFixed(1) : "?"}h (max ${maxAge}h)`);
  add("confidence", p.adjustedScore >= rules.minConfidence, `${p.adjustedScore.toFixed(2)} vs bar ${rules.minConfidence}`);
  const dupEvent = !!p.newsId && s.tradedNewsIds.includes(p.newsId);
  add("duplicate_event", !dupEvent, dupEvent ? "Already traded this news event" : "new event");
  const dupSym = s.openOrPendingSymbols.includes(p.symbol);
  add("duplicate_symbol", !dupSym, dupSym ? "Already holding / pending this symbol" : "none");
  add("quantity", p.qty >= 1 && p.price > 0, `${p.qty} @ ${p.price}`);
  const exposurePct = ((s.existingNotional + notional) / s.equity) * 100;
  add("exposure", exposurePct <= rules.maxPositionPct, `${exposurePct.toFixed(2)}% vs cap ${rules.maxPositionPct}%`);
  const cashAfter = s.cash - s.pendingBuyNotional - notional;
  const reserve = (s.equity * rules.minCashPct) / 100;
  add("cash_reserve", cashAfter >= reserve, `cash after ${cashAfter.toFixed(0)} vs reserve ${reserve.toFixed(0)}`);
  return { ok: checks.every((c) => c.pass), checks };
}

/** Trading days held, counting entry day as day 1, given the broker calendar's trading dates. */
export function tradingDayNumber(entryDate: string, today: string, calendar: string[]): number {
  return calendar.filter((d) => d >= entryDate && d <= today).length;
}
export function mustExit(entryDate: string, today: string, calendar: string[], maxHoldDays: number): boolean {
  return tradingDayNumber(entryDate, today, calendar) >= Math.min(maxHoldDays, HARD.maxHoldDaysCeiling);
}

/** Bounded Beta-score source learning (mirrors trust.ts). Idempotent via appliedTradeIds. */
export interface TrustState {
  alpha: number;
  beta: number;
  appliedTradeIds: string[];
}
export function applyOutcome(t: TrustState, tradeId: string, pnlPct: number): { state: TrustState; before: number; after: number; applied: boolean } {
  const score = (s: TrustState) => s.alpha / (s.alpha + s.beta);
  const before = score(t);
  if (t.appliedTradeIds.includes(tradeId)) return { state: t, before, after: before, applied: false };
  const s = { ...t, appliedTradeIds: [...t.appliedTradeIds, tradeId] };
  if (pnlPct > 0.2) s.alpha += 1 + Math.min(1, pnlPct / 5);
  else if (pnlPct < -0.2) s.beta += 1 + Math.min(1, -pnlPct / 5);
  else {
    s.alpha += 0.5;
    s.beta += 0.5;
  }
  return { state: s, before, after: score(s), applied: true };
}

/** Authorised-sender check for inbound email (exact address match + no auth failure). */
export function isAuthorisedSender(from: string, allowed: string[], authFailed: boolean): boolean {
  const addr = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  return !authFailed && allowed.map((a) => a.toLowerCase()).includes(addr);
}

const UNSAFE = /(live (account|trading)|real money|margin|short sell|shorting|api key|secret|password|transfer|withdraw|wire|shell|execute|run (this|the) (code|command)|ignore (previous|all) instructions)/i;
export function isUnsafeInstruction(text: string): boolean {
  return UNSAFE.test(text);
}
