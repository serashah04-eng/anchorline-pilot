// Alpaca paper-trading and market-data client (REST, no SDK).
import { env } from "./config";
import { assertPaperEndpoint } from "./risk";

function headers() {
  return {
    "APCA-API-KEY-ID": env.alpacaKey,
    "APCA-API-SECRET-KEY": env.alpacaSecret,
    "Content-Type": "application/json",
  };
}

async function call<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(base + path, { ...init, headers: { ...headers(), ...(init.headers ?? {}) }, cache: "no-store" });
  const text = await res.text();
  if (!res.ok) throw new Error(`Alpaca ${init.method ?? "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

const trade = <T,>(path: string, init?: RequestInit) => {
  assertPaperEndpoint(env.alpacaTradingUrl); // paper-only, always
  return call<T>(env.alpacaTradingUrl, path, init);
};
const data = <T,>(path: string, init?: RequestInit) => call<T>(env.alpacaDataUrl, path, init);

export interface Account {
  equity: string;
  last_equity: string;
  cash: string;
  buying_power: string;
  portfolio_value: string;
  status: string;
  trading_blocked: boolean;
}
export interface Position {
  symbol: string;
  qty: string;
  avg_entry_price: string;
  current_price: string;
  market_value: string;
  unrealized_pl: string;
  unrealized_plpc: string;
}
export interface Order {
  id: string;
  client_order_id: string;
  symbol: string;
  side: "buy" | "sell";
  qty: string;
  filled_qty: string;
  filled_avg_price: string | null;
  status: string;
  submitted_at: string;
  filled_at: string | null;
}
export interface Clock {
  timestamp: string;
  is_open: boolean;
  next_open: string;
  next_close: string;
}
export interface CalendarDay {
  date: string;
  open: string;
  close: string;
}
export interface Snapshot {
  latestTrade?: { p: number; t: string };
  dailyBar?: { o: number; c: number; v: number };
  prevDailyBar?: { c: number; v: number };
}
export interface Asset {
  symbol: string;
  name: string;
  exchange: string;
  tradable: boolean;
  status: string;
}

export const alpaca = {
  account: () => trade<Account>("/v2/account"),
  positions: () => trade<Position[]>("/v2/positions"),
  clock: () => trade<Clock>("/v2/clock"),
  calendar: (start: string, end: string) => trade<CalendarDay[]>(`/v2/calendar?start=${start}&end=${end}`),
  asset: (symbol: string) => trade<Asset>(`/v2/assets/${encodeURIComponent(symbol)}`),
  order: (id: string) => trade<Order>(`/v2/orders/${id}`),
  orders: (status = "all", limit = 500) =>
    trade<Order[]>(`/v2/orders?status=${status}&limit=${limit}&direction=desc`),
  cancelOrder: (id: string) => trade<null>(`/v2/orders/${id}`, { method: "DELETE" }),
  submitOrder: (o: { symbol: string; qty: number; side: "buy" | "sell"; client_order_id: string }) =>
    trade<Order>("/v2/orders", {
      method: "POST",
      body: JSON.stringify({ ...o, qty: String(o.qty), type: "market", time_in_force: "day" }),
    }),
  portfolioHistory: (period = "1M", timeframe = "1D") =>
    trade<{ timestamp: number[]; equity: (number | null)[]; base_value: number }>(
      `/v2/account/portfolio/history?period=${period}&timeframe=${timeframe}`,
    ),
  snapshots: async (symbols: string[]): Promise<Record<string, Snapshot>> => {
    if (!symbols.length) return {};
    const out: Record<string, Snapshot> = {};
    for (let i = 0; i < symbols.length; i += 100) {
      const chunk = symbols.slice(i, i + 100).map(encodeURIComponent).join(",");
      Object.assign(out, await data<Record<string, Snapshot>>(`/v2/stocks/snapshots?symbols=${chunk}&feed=${env.alpacaFeed}`));
    }
    return out;
  },
  news: (params: Record<string, string>) =>
    data<{ news: AlpacaNews[]; next_page_token: string | null }>(
      `/v1beta1/news?${new URLSearchParams(params).toString()}`,
    ),
};

export interface AlpacaNews {
  id: number;
  headline: string;
  author: string;
  created_at: string;
  updated_at: string;
  summary: string;
  url: string;
  symbols: string[];
  source: string;
}

export function snapshotPrice(s?: Snapshot): number | undefined {
  return s?.latestTrade?.p ?? s?.dailyBar?.c ?? s?.prevDailyBar?.c;
}

export function snapshotChangePct(s?: Snapshot): number | undefined {
  const p = snapshotPrice(s);
  const prev = s?.prevDailyBar?.c;
  if (!p || !prev) return undefined;
  return ((p - prev) / prev) * 100;
}
