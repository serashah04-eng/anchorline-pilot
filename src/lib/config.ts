// Central configuration. Secrets come only from environment variables.

export const env = {
  alpacaKey: process.env.ALPACA_API_KEY_ID ?? "",
  alpacaSecret: process.env.ALPACA_API_SECRET_KEY ?? "",
  // Paper endpoint is hard-coded on purpose: this build must never touch a live account.
  alpacaTradingUrl: "https://paper-api.alpaca.markets",
  alpacaDataUrl: "https://data.alpaca.markets",
  alpacaFeed: process.env.ALPACA_DATA_FEED ?? "iex",

  geminiKey: process.env.GEMINI_API_KEY ?? "",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-flash-latest",
  // USD per 1M tokens, used to report running cost. Defaults are Gemini 2.5 Flash paid-tier list prices.
  geminiInputPrice: Number(process.env.GEMINI_INPUT_PRICE_PER_M ?? "0.30"),
  geminiOutputPrice: Number(process.env.GEMINI_OUTPUT_PRICE_PER_M ?? "2.50"),

  gmailUser: (process.env.GMAIL_USER ?? "").trim(),
  gmailAppPassword: (process.env.GMAIL_APP_PASSWORD ?? "").replace(/\s+/g, ""),
  reportTo: (process.env.REPORT_TO ?? "squad_1@pg27.mesaschool.co")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Only these senders may change the pilot's conditions.
  commandFrom: (process.env.COMMAND_FROM ?? "squad_1@pg27.mesaschool.co")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),

  secUserAgent: process.env.SEC_USER_AGENT ?? "",
  cronSecret: process.env.CRON_SECRET ?? "",
  appUrl: (process.env.APP_URL ?? "").replace(/\/$/, ""),

  pilotStart: process.env.PILOT_START ?? "2026-12-14",
  pilotEnd: process.env.PILOT_END ?? "2026-12-18",
  startingCapital: Number(process.env.STARTING_CAPITAL ?? "100000"),
  tradingEnabled: (process.env.TRADING_ENABLED ?? "true") !== "false",
};

export interface Rules {
  maxPositionPct: number; // max % of equity in one stock
  maxHoldDays: number; // must be sold by the close of this trading day (entry day = day 1)
  targetHoldDays: number; // normal planned exit day
  minCashPct: number; // cash that must always stay uninvested
  maxNewTradesPerDay: number;
  minConfidence: number; // 0..1 after source-trust adjustment
  stopLossPct: number;
  takeProfitPct: number;
  maxChasePct: number; // skip if the stock already moved this much today
  minPrice: number;
  targetCompletedTrades: number;
  tradingPaused: boolean;
  blockedSymbols: string[];
  allowedSymbols: string[]; // empty = any
  strategyNotes: string[]; // standing instructions from Karthik for picking trades
  reportNotes: string[]; // standing instructions for the daily report
}

export const DEFAULT_RULES: Rules = {
  maxPositionPct: 10,
  maxHoldDays: 3,
  targetHoldDays: 2,
  minCashPct: 10,
  maxNewTradesPerDay: 6,
  minConfidence: 0.65,
  stopLossPct: 4,
  takeProfitPct: 8,
  maxChasePct: 12,
  minPrice: 5,
  targetCompletedTrades: 20,
  tradingPaused: false,
  blockedSymbols: [],
  allowedSymbols: [],
  strategyNotes: [],
  reportNotes: [],
};

export function configStatus() {
  return {
    alpaca: Boolean(env.alpacaKey && env.alpacaSecret),
    gemini: Boolean(env.geminiKey),
    gmail: Boolean(env.gmailUser && env.gmailAppPassword),
    storage: Boolean(
      process.env.DATABASE_URL || process.env.POSTGRES_URL ||
      (process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN) ||
        (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN),
    ),
    sec: Boolean(env.secUserAgent),
    cronSecret: Boolean(env.cronSecret),
    tradingEnabled: env.tradingEnabled,
    model: env.geminiModel,
    reportTo: env.reportTo,
    pilot: `${env.pilotStart} to ${env.pilotEnd}`,
  };
}
