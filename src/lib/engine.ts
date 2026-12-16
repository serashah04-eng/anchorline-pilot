// The autonomous loop. One "tick" every ~10 minutes does whatever the clock calls for.
import { checkBuy } from "./risk";
import { alpaca, Account, Clock, Snapshot, snapshotChangePct, snapshotPrice } from "./alpaca";
import { analyzeNews } from "./analyst";
import { env, Rules } from "./config";
import { db, Decision, RunLog, Trade } from "./db";
import { applyScheduledRules, getPendingActions, processInbox, setPendingActions } from "./inbox";
import { collectNews, NewsItem } from "./news";
import { buildReport } from "./report";
import { sendMail } from "./mail";
import { acquireLock, kvGet, kvSet, releaseLock } from "./store";
import { addDays, minutesUntil, nyDate } from "./time";
import { learnFromTrade, trustMultiplier, trustScore } from "./trust";
import { checkLink } from "./links";
import { rubricLine } from "./rubric";

export interface TickOptions {
  dry?: boolean; // decide and report, but place no orders, send no email, save nothing
  force?: boolean; // ignore the pilot window (for testing)
  scan?: boolean; // with force: run a news scan now
  report?: boolean; // build (and unless dry, send) a report now
}

interface Ctx {
  clock: Clock;
  today: string;
  tdays: string[];
  isTradingDay: boolean;
  inPilot: boolean;
  lastPilotDay: string;
  rules: Rules;
  trades: Trade[];
  dry: boolean;
  notes: string[];
}

const ACTIVE: Trade["status"][] = ["planned", "pending_buy", "open", "pending_sell"];
// Planned exits happen in the last hour, so even a late or skipped scheduler run still gets several chances.
const EXIT_WINDOW_MIN = 60;

function dayIndex(ctx: Ctx, date: string) {
  const i = ctx.tdays.indexOf(date);
  return i >= 0 ? i : ctx.tdays.filter((d) => d < date).length;
}

function tradeId(symbol: string, today: string) {
  return `AL-${today.replace(/-/g, "")}-${symbol}-${Math.random().toString(36).slice(2, 6)}`;
}

async function sell(ctx: Ctx, t: Trade, qty: number, reason: string) {
  if (ctx.dry) {
    ctx.notes.push(`[dry] would sell ${qty} ${t.symbol}: ${reason}`);
    return;
  }
  const o = await alpaca.submitOrder({
    symbol: t.symbol,
    qty,
    side: "sell",
    client_order_id: `${t.id}-x${Date.now() % 1e6}`,
  });
  t.status = "pending_sell";
  t.sellOrderId = o.id;
  t.exitReason = reason;
  ctx.notes.push(`Sell ${qty} ${t.symbol}: ${reason}`);
  await persist(ctx);
}

/** Save trades right after every order, so a timeout can never leave an order the system does not know about. */
async function persist(ctx: Ctx) {
  if (!ctx.dry) await db.setTrades(ctx.trades);
}

/**
 * Safety net: any position in the account that no active trade record covers (for example an order
 * placed just before a run timed out) is adopted, so the normal exit rules still sell it in time.
 */
/** Official company names for tickers (from the broker, cached), so the AI can spot news tagged with the wrong ticker. */
async function companyNamesFor(symbols: string[]): Promise<Record<string, string>> {
  const cache = await kvGet<Record<string, string>>("assetNames", {});
  const missing = symbols.filter((s) => !(s in cache)).slice(0, 80);
  const found = await Promise.all(missing.map((s) => alpaca.asset(s).then((a) => [s, a.name] as const, () => [s, ""] as const)));
  for (const [s, name] of found) cache[s] = name;
  if (found.length) await kvSet("assetNames", cache).catch(() => undefined);
  return Object.fromEntries(symbols.map((s) => [s, cache[s] ?? ""]));
}

async function adoptUntrackedPositions(ctx: Ctx) {
  const positions = await alpaca.positions();
  const covered = new Set(
    ctx.trades.filter((t) => ["open", "pending_buy", "pending_sell"].includes(t.status)).map((t) => t.symbol),
  );
  const orphans = positions.filter((p) => !covered.has(p.symbol) && Number(p.qty) > 0);
  if (!orphans.length) return;
  const orders = await alpaca.orders("closed", 200).catch(() => []);
  const pastDecisions = await db.decisions().catch(() => [] as Decision[]);
  for (const p of orphans) {
    const buy = orders.find((o) => o.symbol === p.symbol && o.side === "buy" && Number(o.filled_qty) > 0);
    const known = buy ? ctx.trades.find((t) => t.id === buy.client_order_id) : undefined;
    const openedAt = buy?.filled_at ?? new Date().toISOString();
    if (known) {
      // The record exists but missed its fill (e.g. marked cancelled): restore it with its original reason.
      known.status = "open";
      known.qty = Math.floor(Number(p.qty));
      known.entryPrice = Number(p.avg_entry_price);
      known.openedAt = openedAt;
      known.openedDate = nyDate(new Date(openedAt));
      known.cancelReason = undefined;
      ctx.notes.push(`Recovered trade record for ${p.symbol}`);
      continue;
    }
    // Reuse the news that led to the buy if it was recorded; otherwise point to the company's SEC filings,
    // so the trade still has a link that opens and can be checked.
    const why = [...pastDecisions].reverse().find((x) => x.symbol === p.symbol && x.action === "buy" && x.url);
    const news = why
      ? { id: `recovered-${p.symbol}`, headline: why.headline, url: why.url, source: why.source, publishedAt: why.at }
      : {
          id: `recovered-${p.symbol}`,
          headline: `${p.symbol}: company filings at the SEC (original news record was lost)`,
          url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(p.symbol)}&type=8-K&owner=include&count=40`,
          source: "SEC EDGAR",
          publishedAt: openedAt,
        };
    ctx.trades.push({
      id: buy?.client_order_id || tradeId(p.symbol, ctx.today),
      symbol: p.symbol,
      status: "open",
      createdAt: openedAt,
      decidedOnDate: nyDate(new Date(openedAt)),
      qty: Math.floor(Number(p.qty)),
      plannedPct: 0,
      refPrice: Number(p.avg_entry_price),
      reason: why
        ? `Recovered position (trade record restored after an interruption). Original reason: ${why.reason}`
        : "Recovered position: the account held this stock without a matching trade record. It is managed under the normal exit rules so it is sold within the holding limit.",
      eventType: "recovered position",
      risk: "Original news reason unavailable.",
      confidence: 0,
      adjustedScore: 0,
      trustAtEntry: 0.5,
      news,
      buyOrderId: buy?.id,
      openedAt,
      openedDate: nyDate(new Date(openedAt)),
      entryPrice: Number(p.avg_entry_price),
    });
    ctx.notes.push(`Adopted untracked position ${p.symbol} so it is sold on time`);
  }
  await persist(ctx);
}

async function reconcile(ctx: Ctx) {
  for (const t of ctx.trades) {
    try {
      if (t.status === "pending_buy" && t.buyOrderId) {
        const o = await alpaca.order(t.buyOrderId);
        const filled = Number(o.filled_qty);
        if (o.status === "filled" || (["canceled", "expired", "rejected", "done_for_day"].includes(o.status) && filled > 0)) {
          t.status = "open";
          t.qty = filled;
          t.entryPrice = Number(o.filled_avg_price);
          t.openedAt = o.filled_at ?? new Date().toISOString();
          t.openedDate = nyDate(new Date(t.openedAt));
          ctx.notes.push(`Bought ${filled} ${t.symbol} @ ${t.entryPrice}`);
        } else if (["canceled", "expired", "rejected"].includes(o.status)) {
          t.status = "cancelled";
          t.cancelReason = `Buy order ${o.status} by broker`;
        }
      } else if (t.status === "pending_sell" && t.sellOrderId) {
        const o = await alpaca.order(t.sellOrderId);
        const filled = Number(o.filled_qty);
        if (o.status === "filled") {
          t.status = "closed";
          t.exitPrice = Number(o.filled_avg_price);
          t.closedAt = o.filled_at ?? new Date().toISOString();
          t.closedDate = nyDate(new Date(t.closedAt));
          const entry = t.entryPrice ?? t.exitPrice;
          t.pnl = (t.exitPrice - entry) * filled + (t.realizedTrimPnl ?? 0);
          t.pnlPct = ((t.exitPrice - entry) / entry) * 100;
          if (!ctx.dry) t.lesson = await learnFromTrade(t);
          ctx.notes.push(`Closed ${t.symbol}: ${t.pnlPct.toFixed(2)}%`);
        } else if (["canceled", "expired", "rejected"].includes(o.status)) {
          if (filled > 0) {
            t.realizedTrimPnl = (t.realizedTrimPnl ?? 0) + filled * (Number(o.filled_avg_price) - (t.entryPrice ?? 0));
            t.qty -= filled;
          }
          t.status = "open"; // try again next run
          t.sellOrderId = undefined;
        }
      }
    } catch (e) {
      ctx.notes.push(`Reconcile ${t.symbol}: ${String(e).slice(0, 120)}`);
    }
  }
}

async function handlePendingActions(ctx: Ctx) {
  const p = await getPendingActions();
  if (!p.closeAll && !p.closeSymbols.length) return;
  for (const t of ctx.trades) {
    const hit = p.closeAll || p.closeSymbols.includes(t.symbol);
    if (!hit) continue;
    if (t.status === "open") await sell(ctx, t, t.qty, "Instruction from Karthik by email: close position");
    else if (t.status === "planned") {
      t.status = "cancelled";
      t.cancelReason = "Instruction from Karthik by email";
    } else if (t.status === "pending_buy" && t.buyOrderId && !ctx.dry) {
      await alpaca.cancelOrder(t.buyOrderId).catch(() => undefined);
    }
  }
  if (!ctx.dry) await setPendingActions({ closeAll: false, closeSymbols: [] });
}

async function manageExits(ctx: Ctx) {
  const [positions, account] = await Promise.all([alpaca.positions(), alpaca.account()]);
  const equity = Number(account.equity);
  const minsToClose = minutesUntil(ctx.clock.next_close);
  const r = ctx.rules;
  for (const t of ctx.trades.filter((x) => x.status === "open")) {
    const pos = positions.find((p) => p.symbol === t.symbol);
    if (!pos) {
      t.status = "closed";
      t.exitReason = "Position no longer in the account";
      t.closedAt = new Date().toISOString();
      t.closedDate = ctx.today;
      t.exitPrice = t.entryPrice;
      t.pnl = t.realizedTrimPnl ?? 0;
      t.pnlPct = 0;
      continue;
    }
    const held = dayIndex(ctx, ctx.today) - dayIndex(ctx, t.openedDate ?? ctx.today) + 1;
    const upl = Number(pos.unrealized_plpc) * 100;
    const qty = Math.min(t.qty, Math.floor(Number(pos.qty)));
    let reason = "";
    if (held > r.maxHoldDays) reason = `Past the ${r.maxHoldDays}-day holding limit`;
    else if (held >= r.maxHoldDays && minsToClose <= EXIT_WINDOW_MIN) reason = `Holding limit: day ${held} of ${r.maxHoldDays}`;
    else if (held >= Math.min(r.targetHoldDays, r.maxHoldDays) && minsToClose <= EXIT_WINDOW_MIN) reason = `Planned exit near the close of day ${held}`;
    else if (ctx.today === ctx.lastPilotDay && minsToClose <= 75) reason = "Pilot ends today: closing every position";
    else if (upl <= -r.stopLossPct) reason = `Stop-loss: down ${upl.toFixed(2)}%`;
    else if (upl >= r.takeProfitPct) reason = `Take-profit: up ${upl.toFixed(2)}%`;
    if (reason) {
      await sell(ctx, t, qty, reason);
      continue;
    }
    // Strict cap: as soon as a position is above the per-stock limit (it grew, or the limit was lowered
    // by email), trim it back to 95% of the limit so it does not drift straight back over.
    const cap = (equity * r.maxPositionPct) / 100;
    const mv = Number(pos.market_value);
    const price = Number(pos.current_price);
    if (mv > cap && price > 0) {
      const n = Math.ceil((mv - cap * 0.95) / price);
      if (n >= qty) {
        await sell(ctx, t, qty, `Above the ${r.maxPositionPct}% per-stock limit`);
      } else if (n >= 1 && !ctx.dry) {
        await alpaca.submitOrder({ symbol: t.symbol, qty: n, side: "sell", client_order_id: `${t.id}-t${Date.now() % 1e6}` });
        t.qty -= n;
        t.realizedTrimPnl = (t.realizedTrimPnl ?? 0) + n * (price - (t.entryPrice ?? price));
        ctx.notes.push(`Trimmed ${n} ${t.symbol} to stay under ${r.maxPositionPct}% of the portfolio`);
        await persist(ctx);
      }
    }
  }
}

async function placeBuy(ctx: Ctx, t: Trade, account: { cash: number; equity: number }, snap?: Snapshot): Promise<boolean> {
  const r = ctx.rules;
  const price = snapshotPrice(snap);
  if (!price) {
    t.status = "cancelled";
    t.cancelReason = "No live price available";
    return false;
  }
  try {
    const asset = await alpaca.asset(t.symbol);
    if (!asset.tradable || asset.status !== "active" || /OTC/i.test(asset.exchange)) {
      t.status = "cancelled";
      t.cancelReason = `Not tradable on a major exchange (${asset.exchange})`;
      return false;
    }
  } catch {
    t.status = "cancelled";
    t.cancelReason = "Symbol not found at the broker";
    return false;
  }
  const pendingNotional = ctx.trades
    .filter((x) => x.status === "pending_buy")
    .reduce((s, x) => s + x.qty * x.refPrice, 0);
  const investable = account.cash - pendingNotional - (account.equity * r.minCashPct) / 100;
  // Size at most 85% of the per-stock limit, leaving room for the open-price move and normal drift.
  const pctTarget = Math.min(r.maxPositionPct * 0.85, r.maxPositionPct * (0.4 + 0.45 * t.adjustedScore));
  const notional = Math.min((account.equity * pctTarget) / 100, investable);
  if (notional < account.equity * 0.02) {
    t.status = "cancelled";
    t.cancelReason = `Not enough free cash after keeping ${r.minCashPct}% aside`;
    return false;
  }
  const qty = Math.floor(notional / price);
  if (qty < 1) {
    t.status = "cancelled";
    t.cancelReason = "Position size rounds to zero shares";
    return false;
  }
  t.qty = qty;
  t.refPrice = price;
  t.plannedPct = Math.round(((qty * price) / account.equity) * 1000) / 10;
  // Final deterministic gate (risk.ts): news link, 10% cap incl. pending, cash reserve, duplicate event, kill switch.
  const gate = checkBuy(
    { symbol: t.symbol, newsUrl: t.news.url, newsPublishedAt: t.news.publishedAt, newsId: t.news.id, adjustedScore: t.adjustedScore, qty, price },
    {
      equity: account.equity,
      cash: account.cash,
      pendingBuyNotional: pendingNotional,
      existingNotional: ctx.trades.filter((x) => x !== t && x.symbol === t.symbol && ["open", "pending_buy"].includes(x.status)).reduce((s, x) => s + x.qty * (x.entryPrice ?? x.refPrice), 0),
      marketOpen: true,
      tradedNewsIds: ctx.trades.filter((x) => x !== t && x.status !== "cancelled" && x.status !== "planned").map((x) => x.news.id),
      openOrPendingSymbols: [],
      killSwitch: r.tradingPaused,
    },
    { ...r, minConfidence: 0.5, maxNewsAgeHours: 24 * 7 },
  );
  t.riskChecks = gate.checks;
  if (!gate.ok) {
    t.status = "cancelled";
    t.cancelReason = "Risk gate: " + gate.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`).join("; ");
    return false;
  }
  if (ctx.dry || !env.tradingEnabled) {
    ctx.notes.push(`[dry] would buy ${qty} ${t.symbol} (~${t.plannedPct}%)`);
    return true;
  }
  const o = await alpaca.submitOrder({ symbol: t.symbol, qty, side: "buy", client_order_id: t.id });
  t.status = "pending_buy";
  t.buyOrderId = o.id;
  account.cash -= qty * price;
  ctx.notes.push(`Buy order ${qty} ${t.symbol} (~${t.plannedPct}% of portfolio)`);
  if (!ctx.trades.includes(t)) ctx.trades.push(t);
  await persist(ctx);
  return true;
}

async function liveAccount(): Promise<{ cash: number; equity: number }> {
  const a: Account = await alpaca.account();
  return { cash: Number(a.cash), equity: Number(a.equity) };
}

async function executePlans(ctx: Ctx) {
  const plans = ctx.trades.filter((t) => t.status === "planned" && t.decidedOnDate === ctx.today);
  if (!plans.length) return;
  const snaps = await alpaca.snapshots(plans.map((p) => p.symbol));
  const acct = await liveAccount();
  for (const t of plans) {
    const chg = snapshotChangePct(snaps[t.symbol]);
    if (chg !== undefined && chg > ctx.rules.maxChasePct) {
      t.status = "cancelled";
      t.cancelReason = `Opened up ${chg.toFixed(1)}% already, so the news looked priced in`;
      continue;
    }
    if (ctx.rules.tradingPaused || ctx.rules.blockedSymbols.includes(t.symbol)) {
      t.status = "cancelled";
      t.cancelReason = "Conditions changed by email before the open";
      continue;
    }
    await placeBuy(ctx, t, acct, snaps[t.symbol]);
  }
}

function expirePlans(ctx: Ctx) {
  for (const t of ctx.trades) {
    if (t.status === "planned" && t.decidedOnDate < ctx.today) {
      t.status = "cancelled";
      t.cancelReason = "Plan expired without being executed";
    }
  }
}

async function scanAndTrade(ctx: Ctx, mode: "premarket" | "live") {
  const r = ctx.rules;
  const now = new Date();
  const last = await db.lastNewsCheck();
  const floor = now.getTime() - 30 * 36e5;
  const since = new Date(last ? Math.max(new Date(last).getTime() - 10 * 60e3, floor) : floor);
  const { items, errors } = await collectNews(since);
  errors.forEach((e) => ctx.notes.push(`News source error: ${e}`));
  const seen = new Set(await db.seenNews());
  const fresh = items.filter((n) => !seen.has(n.id));
  const holdings = ctx.trades.filter((t) => ACTIVE.includes(t.status)).map((t) => t.symbol);
  const allowed = (s: string) =>
    !holdings.includes(s) && !r.blockedSymbols.includes(s) && (!r.allowedSymbols.length || r.allowedSymbols.includes(s));
  let candidates = fresh.filter((n) => n.symbols.some(allowed)).slice(0, 120);

  const finish = async (note: string) => {
    ctx.notes.push(note);
    if (!ctx.dry) {
      await db.addSeenNews(fresh.map((n) => n.id));
      await db.setLastNewsCheck(now.toISOString());
      const stats = await kvGet<Record<string, { reviewed: number; scans: number; note: string }>>("scanStats", {});
      const d = stats[ctx.today] ?? { reviewed: 0, scans: 0, note: "" };
      d.reviewed += fresh.length;
      d.scans += 1;
      if (note) d.note = note;
      stats[ctx.today] = d;
      await kvSet("scanStats", stats);
    }
  };

  if (!candidates.length) return finish(`News scan: ${fresh.length} new items, none usable`);

  const syms = Array.from(new Set(candidates.flatMap((n) => n.symbols.filter(allowed).slice(0, 2))));
  const snaps = await alpaca.snapshots(syms).catch(() => ({}) as Record<string, Snapshot>);
  candidates = candidates
    .filter((n) => n.symbols.some((s) => allowed(s) && (snapshotPrice(snaps[s]) ?? 0) >= r.minPrice))
    .slice(0, 70);
  if (!candidates.length) return finish(`News scan: ${fresh.length} new items, none about a listed stock above ${r.minPrice}`);
  const companyNames = await companyNamesFor(Array.from(new Set(candidates.flatMap((n) => n.symbols.slice(0, 3)))));

  const trust = await db.trust();
  const closed = ctx.trades.filter((t) => t.status === "closed");
  const pilotDays = ctx.tdays.filter((d) => d >= env.pilotStart && d <= env.pilotEnd);
  const dayNo = Math.max(1, pilotDays.indexOf(ctx.today) + 1);
  const activeCount = ctx.trades.filter((t) => ["open", "pending_buy", "pending_sell"].includes(t.status)).length;
  const expected = (r.targetCompletedTrades * dayNo) / Math.max(1, pilotDays.length);
  const behind = closed.length + activeCount < expected;
  const pacing = `Pilot day ${dayNo} of ${pilotDays.length}. ${closed.length} trades completed, ${activeCount} open; the committee wants at least ${r.targetCompletedTrades} completed by the end, but never at the cost of trading without a good reason.`;

  const analysis = await analyzeNews({
    items: candidates,
    snaps,
    trust,
    rules: r,
    holdings,
    recentClosed: closed,
    pacing,
    companyNames,
  });

  const todayCount = ctx.trades.filter((t) => t.decidedOnDate === ctx.today && t.status !== "cancelled").length;
  let slots = Math.max(0, r.maxNewTradesPerDay - todayCount);
  const bar = Math.max(0.55, r.minConfidence - (behind ? 0.05 : 0));
  const decisions: Decision[] = [];
  const buys: { pick: (typeof analysis.picks)[number]; item: NewsItem; adjusted: number; trust: number }[] = [];

  for (const p of analysis.picks) {
    const item = candidates[p.item];
    const symbol = (p.symbol || item.symbols[0]).toUpperCase();
    const ts = trustScore(trust[item.source]);
    const adjusted = Math.min(1, Math.max(0, p.confidence * trustMultiplier(ts)));
    const base: Decision = {
      at: now.toISOString(),
      date: ctx.today,
      symbol,
      action: "skip",
      confidence: p.confidence,
      adjustedScore: adjusted,
      rubric: p.rubric.scores,
      reason: p.reason,
      headline: item.headline,
      url: item.url,
      source: item.source,
    };
    const breakdown = rubricLine(p.rubric.scores, p.confidence);
    if (p.rubric.dealbreaker) {
      decisions.push({ ...base, reason: `Dealbreaker: ${p.rubric.dealbreaker}. ${p.reason}` });
      continue;
    }
    if (p.rubric.failedMustHave) {
      decisions.push({ ...base, reason: `Rubric minimum not met: ${p.rubric.failedMustHave} (${breakdown}). ${p.reason}` });
      continue;
    }
    if (!item.symbols.includes(symbol) || !allowed(symbol)) {
      decisions.push({ ...base, reason: `Skipped: ${symbol} is held, blocked or not in the news item. ${p.reason}` });
      continue;
    }
    if (adjusted < bar) {
      decisions.push({
        ...base,
        reason: `Below the bar: rubric ${Math.round(p.confidence * 100)}% × source trust multiplier ${trustMultiplier(ts).toFixed(2)} = ${Math.round(adjusted * 100)}% < ${Math.round(bar * 100)}% (${breakdown}). ${p.reason}`,
      });
      continue;
    }
    const chg = snapshotChangePct(snaps[symbol]);
    if (chg !== undefined && chg > r.maxChasePct) {
      decisions.push({ ...base, reason: `Already up ${chg.toFixed(1)}% today, likely priced in. ${p.reason}` });
      continue;
    }
    buys.push({ pick: { ...p, symbol }, item, adjusted, trust: ts });
  }

  buys.sort((a, b) => b.adjusted - a.adjusted);
  const acct = mode === "live" ? await liveAccount() : null;
  for (const b of buys) {
    const d: Decision = {
      at: now.toISOString(),
      date: ctx.today,
      symbol: b.pick.symbol,
      action: "buy",
      confidence: b.pick.confidence,
      adjustedScore: b.adjusted,
      rubric: b.pick.rubric.scores,
      reason: b.pick.reason,
      headline: b.item.headline,
      url: b.item.url,
      source: b.item.source,
    };
    if (slots <= 0) {
      decisions.push({ ...d, action: "skip", reason: `Daily limit of ${r.maxNewTradesPerDay} new trades reached. ${b.pick.reason}` });
      continue;
    }
    if (ctx.trades.some((t) => ACTIVE.includes(t.status) && t.symbol === b.pick.symbol)) continue;
    // Every trade must be checkable later: only trade on news whose link actually opens.
    const link = await checkLink(b.item.url);
    if (!link.ok) {
      decisions.push({ ...d, action: "skip", reason: `News link does not open (${link.reason}), so the trade could not be checked later. ${b.pick.reason}` });
      ctx.notes.push(`Skipped ${b.pick.symbol}: news link does not open (${link.reason})`);
      continue;
    }
    const t: Trade = {
      id: tradeId(b.pick.symbol, ctx.today),
      symbol: b.pick.symbol,
      status: "planned",
      createdAt: now.toISOString(),
      decidedOnDate: ctx.today,
      qty: 0,
      plannedPct: 0,
      refPrice: snapshotPrice(snaps[b.pick.symbol]) ?? 0,
      reason: b.pick.reason,
      eventType: b.pick.eventType,
      risk: b.pick.risk,
      confidence: b.pick.confidence,
      adjustedScore: b.adjusted,
      trustAtEntry: b.trust,
      rubric: b.pick.rubric.scores,
      news: { id: b.item.id, headline: b.item.headline, url: b.item.url, source: b.item.source, publishedAt: b.item.publishedAt },
    };
    if (acct) {
      const ok = await placeBuy(ctx, t, acct, snaps[t.symbol]);
      if (!ok) {
        decisions.push({ ...d, action: "skip", reason: `${t.cancelReason}. ${b.pick.reason}` });
        continue;
      }
    } else {
      const eq = (await liveAccount()).equity;
      t.plannedPct = Math.round(Math.min(r.maxPositionPct * 0.85, r.maxPositionPct * (0.4 + 0.45 * b.adjusted)) * 10) / 10;
      t.qty = t.refPrice ? Math.floor((eq * t.plannedPct) / 100 / t.refPrice) : 0;
      ctx.notes.push(`Planned for the open: ${t.symbol} (~${t.plannedPct}%)`);
    }
    if (!ctx.trades.includes(t)) ctx.trades.push(t);
    decisions.push(d);
    slots -= 1;
  }

  if (!ctx.dry) {
    await db.addDecisions(decisions);
    const notes = await kvGet<Record<string, string>>("marketNotes", {});
    notes[ctx.today] = analysis.marketNote;
    await kvSet("marketNotes", notes);
  } else {
    ctx.notes.push(`[dry] decisions: ${JSON.stringify(decisions.map((d) => [d.symbol, d.action, d.adjustedScore?.toFixed(2), d.reason.slice(0, 170)]))}`);
  }
  await finish(`News scan (${mode}): ${fresh.length} new items, ${candidates.length} analysed, ${buys.length} passed the bar. ${analysis.marketNote}`);
}

export async function tick(opts: TickOptions = {}): Promise<{ run: RunLog; report?: { subject: string; html: string } }> {
  const at = new Date().toISOString();
  const dry = Boolean(opts.dry);
  if (!(await acquireLock("tick", 280))) return { run: { at, marketOpen: false, notes: ["Another run is in progress"] } };
  const notes: string[] = [];
  let marketOpen = false;
  let error: string | undefined;
  let report: { subject: string; html: string } | undefined;
  try {
    const clock = await alpaca.clock();
    marketOpen = clock.is_open;
    const today = nyDate();
    const cal = await alpaca.calendar(addDays(env.pilotStart, -21), addDays(env.pilotEnd, 14));
    const tdays = cal.map((c) => c.date);
    const pilotDays = tdays.filter((d) => d >= env.pilotStart && d <= env.pilotEnd);
    const ctx: Ctx = {
      clock,
      today,
      tdays,
      isTradingDay: tdays.includes(today),
      inPilot: today >= env.pilotStart && today <= env.pilotEnd,
      lastPilotDay: pilotDays[pilotDays.length - 1] ?? env.pilotEnd,
      rules: await db.rules(),
      trades: await db.trades(),
      dry,
      notes,
    };

    await processInbox(notes, dry);
    await applyScheduledRules(notes, dry).catch((e) => notes.push(`Scheduled rules failed: ${String(e).slice(0, 120)}`));
    ctx.rules = await db.rules(); // an email may have just changed them

    await reconcile(ctx);
    if (!dry) await adoptUntrackedPositions(ctx).catch((e) => notes.push(`Position check failed: ${String(e).slice(0, 120)}`));
    await handlePendingActions(ctx);
    if (clock.is_open) await manageExits(ctx);
    expirePlans(ctx);

    const minsToClose = minutesUntil(clock.next_close);
    const minsToOpen = minutesUntil(clock.next_open);
    const openDate = nyDate(new Date(clock.next_open));
    const entryCutoff = today === ctx.lastPilotDay ? 120 : 60;
    const canEnter = env.tradingEnabled && !ctx.rules.tradingPaused;
    try {
      if (opts.force && opts.scan) {
        if (clock.is_open) await executePlans(ctx);
        await scanAndTrade(ctx, clock.is_open ? "live" : "premarket");
      } else if (canEnter && ctx.inPilot && ctx.isTradingDay) {
        if (clock.is_open && minsToClose > entryCutoff) {
          await executePlans(ctx);
          await scanAndTrade(ctx, "live");
        } else if (!clock.is_open && openDate === today && minsToOpen <= 150) {
          await scanAndTrade(ctx, "premarket");
        }
      } else if (ctx.rules.tradingPaused) {
        notes.push("New buys are paused by instruction");
      }
    } catch (e) {
      notes.push(`Scan failed: ${String(e).slice(0, 200)}`);
    }

    if (!dry) await db.setTrades(ctx.trades);

    // Reports
    const sent = await db.reportsSent();
    let kind: "daily" | "final" | "manual" | null = null;
    let key = "";
    if (opts.report) {
      kind = "manual";
      key = `manual-${at}`;
    } else if (ctx.inPilot && ctx.isTradingDay && !sent[`daily-${today}`]) {
      const preOpen = !clock.is_open && openDate === today && minsToOpen <= 75;
      const lateButOpen = clock.is_open && minutesUntil(clock.next_close) > 120;
      if (preOpen || lateButOpen) {
        kind = "daily";
        key = `daily-${today}`;
      }
    }
    if (!kind && today >= ctx.lastPilotDay && !clock.is_open && !sent["final"] && (today > ctx.lastPilotDay || openDate > today)) {
      kind = "final";
      key = "final";
    }
    if (kind) {
      const r = await buildReport(kind, { today, clock, trades: ctx.trades, rules: ctx.rules, pilotDays });
      report = { subject: r.subject, html: r.html };
      if (!dry && env.gmailUser && env.gmailAppPassword) {
        await sendMail({ to: env.reportTo, subject: r.subject, html: r.html, text: r.text, log: { category: `report:${kind}`, summary: r.summaryLine } });
        await db.markReport(key);
        notes.push(`Sent ${kind} report to ${env.reportTo.join(", ")}`);
      } else {
        notes.push(`Built ${kind} report (not sent${dry ? ": dry run" : ": Gmail not configured"})`);
      }
    }
  } catch (e) {
    error = String(e instanceof Error ? e.message : e).slice(0, 400);
  } finally {
    const run: RunLog = { at, marketOpen, notes, error };
    if (!dry) await db.addRun(run).catch(() => undefined);
    await releaseLock("tick");
  }
  return { run: { at, marketOpen, notes, error }, report };
}
