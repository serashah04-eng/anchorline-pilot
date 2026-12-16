// Typed records the system keeps, on top of the key-value store.
import { kvGet, kvSet } from "./store";
import { DEFAULT_RULES, Rules } from "./config";
import type { Scores } from "./rubric";
import { enforceHardLimits } from "./risk";

export type TradeStatus =
  | "planned" // decided before the open, waiting for the market
  | "pending_buy"
  | "open"
  | "pending_sell"
  | "closed"
  | "cancelled";

export interface Trade {
  id: string;
  symbol: string;
  status: TradeStatus;
  createdAt: string;
  decidedOnDate: string; // ET date the decision was made
  qty: number;
  plannedPct: number;
  refPrice: number; // price when the decision was made
  reason: string;
  eventType: string;
  risk: string;
  confidence: number; // model confidence
  adjustedScore: number; // after source trust
  trustAtEntry: number;
  rubric?: Scores; // the 0-5 score per rubric criterion; confidence is their weighted total
  news: {
    id: string;
    headline: string;
    url: string;
    source: string;
    publishedAt: string;
  };
  buyOrderId?: string;
  openedAt?: string;
  openedDate?: string; // ET date of the fill
  entryPrice?: number;
  sellOrderId?: string;
  exitReason?: string;
  closedAt?: string;
  closedDate?: string;
  exitPrice?: number;
  realizedTrimPnl?: number;
  pnl?: number;
  pnlPct?: number;
  lesson?: string;
  cancelReason?: string;
  riskChecks?: { name: string; pass: boolean; detail: string }[];
}

export interface Decision {
  at: string;
  date: string;
  symbol: string;
  action: "buy" | "skip";
  confidence: number;
  adjustedScore?: number;
  rubric?: Scores;
  reason: string;
  headline: string;
  url: string;
  source: string;
}

export interface SourceTrust {
  source: string;
  alpha: number;
  beta: number;
  trades: number;
  wins: number;
  losses: number;
  sumReturnPct: number;
}

export interface CostDay {
  date: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export interface EmailLog {
  at: string;
  direction: "in" | "out";
  from: string;
  to: string;
  subject: string;
  category?: string;
  summary: string;
  applied?: string;
}

export interface RuleChange {
  at: string;
  from: string;
  subject: string;
  summary: string;
  changes: string[];
}

export interface RunLog {
  at: string;
  marketOpen: boolean;
  notes: string[];
  error?: string;
}

const cap = <T,>(arr: T[], n: number) => (arr.length > n ? arr.slice(arr.length - n) : arr);

export const db = {
  rules: async (): Promise<Rules> => enforceHardLimits({ ...DEFAULT_RULES, ...(await kvGet<Partial<Rules>>("rules", {})) }),
  setRules: (r: Rules) => kvSet("rules", enforceHardLimits(r)), // emailed changes can never loosen assignment limits

  ruleChanges: () => kvGet<RuleChange[]>("ruleChanges", []),
  addRuleChange: async (c: RuleChange) => kvSet("ruleChanges", cap([...(await db.ruleChanges()), c], 100)),

  trades: () => kvGet<Trade[]>("trades", []),
  setTrades: (t: Trade[]) => kvSet("trades", t),

  decisions: () => kvGet<Decision[]>("decisions", []),
  addDecisions: async (d: Decision[]) => kvSet("decisions", cap([...(await db.decisions()), ...d], 600)),

  seenNews: () => kvGet<string[]>("seenNews", []),
  addSeenNews: async (ids: string[]) =>
    kvSet("seenNews", cap(Array.from(new Set([...(await db.seenNews()), ...ids])), 4000)),

  trust: () => kvGet<Record<string, SourceTrust>>("trust", {}),
  setTrust: (t: Record<string, SourceTrust>) => kvSet("trust", t),

  costs: () => kvGet<Record<string, CostDay>>("costs", {}),
  setCosts: (c: Record<string, CostDay>) => kvSet("costs", c),

  emails: () => kvGet<EmailLog[]>("emails", []),
  addEmail: async (e: EmailLog) => kvSet("emails", cap([...(await db.emails()), e], 300)),

  processedMail: () => kvGet<string[]>("processedMail", []),
  addProcessedMail: async (id: string) => kvSet("processedMail", cap([...(await db.processedMail()), id], 1000)),

  reportsSent: () => kvGet<Record<string, string>>("reportsSent", {}),
  markReport: async (key: string) => kvSet("reportsSent", { ...(await db.reportsSent()), [key]: new Date().toISOString() }),

  runs: () => kvGet<RunLog[]>("runs", []),
  addRun: async (r: RunLog) => kvSet("runs", cap([...(await db.runs()), r], 300)),

  lastNewsCheck: () => kvGet<string>("lastNewsCheck", ""),
  setLastNewsCheck: (iso: string) => kvSet("lastNewsCheck", iso),
};
