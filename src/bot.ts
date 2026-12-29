// Conservative BTC/ETH spot bot for predicted.gg paper trading.
// DRY_RUN=1 (default): fetches real public prices, prints intended orders, sends NOTHING.
// Live only when DRY_RUN=0 AND CT_API_KEY + COMMIT8 are set. Never commit the key.
//
// Strategy (MPPM gamma=10 rewards steadiness, punishes volatility):
//  - 6h/24h trend + hourly-volatility filter per asset; downtrend or vol spike => flat.
//  - Total exposure cap 20% of equity (max 10% per asset), entered/exited in
//    2%-of-equity tranches with a per-asset cooldown. A full in+out cycle on one
//    asset is ~10 fills; two assets ~12-20 — clears the >=10 fills bar through
//    genuine position building/unwinding, not churn. No trades just to make fills.
//  - Daily loss cap: equity <= -0.5% vs UTC day start => flatten + stop for the day.
//  - Flatten window starts 2027-01-05 00:00 Beijing (2027-01-04T16:00Z), selling in
//    tranches each poll so the book is flat well before 03:00 Beijing (19:00Z);
//    after 19:00Z any remainder is sold in one order.
//  - Orders tagged mf1.<COMMIT8>.<n>; n comes from a persistent counter that is
//    reserved (saved) BEFORE sending, so client_order_id is idempotent / never reused.
//  - Venue opening-order limit is 25% of equity; our 2% tranches stay far under it.
// No npm dependencies: global fetch, erasable TS types only (Node >=22.18 type stripping).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

// ---------- config ----------
const DRY_RUN: boolean = process.env.DRY_RUN !== "0"; // default ON; only "0" goes live
const ONCE: boolean = process.env.ONCE === "1";
const POLL_MS: number = Number(process.env.POLL_MS ?? 10 * 60 * 1000);
const COMMIT8: string = (process.env.COMMIT8 ?? "").trim();
const API_KEY: string = process.env.CT_API_KEY ?? ""; // value is never logged
const BASE_URL: string = (process.env.CT_BASE_URL ?? "https://api.predicted.gg").replace(/\/$/, "");
const STATE_FILE: string = process.env.STATE_FILE ?? "state/state.json";
const DRY_EQUITY_USD: number = Number(process.env.DRY_EQUITY_USD ?? 100000);

const SYMBOLS: string[] = ["BTC-USD", "ETH-USD"];
const MAX_PER_ASSET: number = 0.10; // 10% equity each => 20% total cap
const TRANCHE: number = 0.02; // 2% of equity per order
const MIN_TRADE: number = 0.005; // ignore deltas under 0.5% of equity ($500 on $100k)
const COOLDOWN_MS: number = Number(process.env.COOLDOWN_MS ?? 40 * 60 * 1000);
const DAILY_LOSS_CAP: number = 0.005; // -0.5% of day-start equity
const FLATTEN_START_MS: number = Date.parse(process.env.FLATTEN_START ?? "2027-01-04T16:00:00Z"); // 2027-01-05 00:00 Beijing
const FLATTEN_HARD_MS: number = Date.parse(process.env.FLATTEN_HARD ?? "2027-01-04T19:00:00Z"); // 2027-01-05 03:00 Beijing

// ---------- logging ----------
function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, dry_run: DRY_RUN, ...fields }));
}

// ---------- pure strategy helpers (unit-tested in bot.test.ts) ----------
export interface Signal { price: number; ret6h: number; ret24h: number; hourlyVol: number; candles: number; }

export function computeSignal(closes: number[]): Signal {
  if (closes.length < 25) throw new Error(`need >=25 hourly closes, got ${closes.length}`);
  const last: number = closes[closes.length - 1];
  const ret = (hoursAgo: number): number => last / closes[closes.length - 1 - hoursAgo] - 1;
  const logRets: number[] = [];
  for (let i = closes.length - 24; i < closes.length; i++) logRets.push(Math.log(closes[i] / closes[i - 1]));
  const mean: number = logRets.reduce((a, b) => a + b, 0) / logRets.length;
  const hourlyVol: number = Math.sqrt(logRets.reduce((a, r) => a + (r - mean) ** 2, 0) / logRets.length);
  return { price: last, ret6h: ret(6), ret24h: ret(24), hourlyVol, candles: closes.length };
}

// Target exposure as fraction of equity for one asset (0 .. MAX_PER_ASSET).
export function targetFor(sig: Signal): { target: number; reason: string } {
  if (sig.hourlyVol > 0.012) return { target: 0, reason: "vol_spike_flat" };
  if (sig.ret24h < -0.005 || sig.ret6h < -0.01) return { target: 0, reason: "downtrend_flat" };
  let target: number;
  let reason: string;
  if (sig.ret24h >= 0.003 && sig.ret6h >= 0) { target = MAX_PER_ASSET; reason = "strong_uptrend"; }
  else if (sig.ret24h > 0 && sig.ret6h > -0.003) { target = 0.06; reason = "mild_uptrend"; }
  else if (sig.ret24h > -0.005 && sig.ret6h > 0) { target = 0.03; reason = "stabilising_probe"; }
  else return { target: 0, reason: "no_trend_flat" };
  if (sig.hourlyVol > 0.008) { target /= 2; reason += "_vol_halved"; }
  return { target, reason };
}

// USD delta to trade this poll toward target, capped at one tranche.
// Returns 0 when the gap is too small to bother (avoids churn/fees).
export function trancheDeltaUsd(equity: number, positionUsd: number, targetFrac: number): number {
  const gap: number = targetFrac * equity - positionUsd;
  if (Math.abs(gap) < MIN_TRADE * equity) return 0;
  const capped: number = Math.sign(gap) * Math.min(Math.abs(gap), TRANCHE * equity);
  return Math.round(capped * 100) / 100;
}

export function makeTag(commit8: string, n: number): string {
  if (!/^[A-Za-z0-9]{8}$/.test(commit8)) throw new Error("COMMIT8 must be exactly 8 alphanumeric chars");
  return `mf1.${commit8}.${n}`;
}

export function qtyString(usd: number, price: number): string {
  return (Math.abs(usd) / price).toFixed(8).replace(/0+$/, "").replace(/\.$/, ".0");
}

// ---------- persistent state ----------
interface DryBook { cash: number; qty: Record<string, number>; fills: number; }
interface State {
  counter: number; // last reserved order number (live)
  fills: number; // live orders accepted by venue
  dayKey: string; dayStartEquity: number; haltedDay: string;
  lastTradeAt: Record<string, number>;
  entryPrice: Record<string, number>;
  dry: DryBook;
}
function freshState(): State {
  return {
    counter: 0, fills: 0, dayKey: "", dayStartEquity: 0, haltedDay: "",
    lastTradeAt: {}, entryPrice: {},
    dry: { cash: DRY_EQUITY_USD, qty: {}, fills: 0 },
  };
}
function loadState(): State {
  if (!existsSync(STATE_FILE)) return freshState();
  try { return { ...freshState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) }; }
  catch (e) { log("state_load_failed", { error: String(e) }); return freshState(); }
}
function saveState(s: State): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

// ---------- public market data (venue supplies none) ----------
// Coinbase primary; Kraken then Binance fallbacks (Binance is geo-blocked in some regions).
async function fetchJson(url: string): Promise<unknown> {
  const res: Response = await fetch(url, {
    headers: { "User-Agent": "steady-crypto-race-bot/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function hourlyCloses(symbol: string): Promise<{ closes: number[]; source: string }> {
  const errors: string[] = [];
  try { // Coinbase: [[time, low, high, open, close, volume], ...] newest first
    const rows = (await fetchJson(
      `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`)) as number[][];
    const closes: number[] = rows.slice().sort((a, b) => a[0] - b[0]).map((r) => r[4]);
    if (closes.length >= 25) return { closes, source: "coinbase" };
    errors.push(`coinbase only ${closes.length} candles`);
  } catch (e) { errors.push(`coinbase: ${String(e)}`); }
  try { // Kraken: {result:{PAIR:[[time,open,high,low,close,...],...]}}
    const pair: string = symbol === "BTC-USD" ? "XBTUSD" : "ETHUSD";
    const data = (await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`)) as
      { result: Record<string, unknown[][]> };
    const rows: unknown[][] = Object.values(data.result)[0] ?? [];
    const closes: number[] = rows.map((r) => Number(r[4]));
    if (closes.length >= 25) return { closes, source: "kraken" };
    errors.push(`kraken only ${closes.length} candles`);
  } catch (e) { errors.push(`kraken: ${String(e)}`); }
  try { // Binance: [[openTime, open, high, low, close, ...], ...]
    const pair: string = symbol.replace("-USD", "USDT");
    const rows = (await fetchJson(
      `https://api.binance.com/api/v3/klines?symbol=${pair}&interval=1h&limit=100`)) as unknown[][];
    const closes: number[] = rows.map((r) => Number(r[4]));
    if (closes.length >= 25) return { closes, source: "binance" };
    errors.push(`binance only ${closes.length} candles`);
  } catch (e) { errors.push(`binance: ${String(e)}`); }
  throw new Error(`all public price sources failed for ${symbol}: ${errors.join("; ")}`);
}

// ---------- venue API (live only) ----------
async function venue(path: string, init?: RequestInit): Promise<unknown> {
  const res: Response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  const text: string = await res.text();
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
}

// Account/positions payload shapes are parsed defensively (several plausible field names).
function pickNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v: unknown = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}
async function liveEquityAndPositions(): Promise<{ equity: number; qty: Record<string, number> }> {
  const acctRaw: unknown = await venue("/v1/account");
  const acct: Record<string, unknown> =
    (acctRaw as { account?: Record<string, unknown> })?.account ?? (acctRaw as Record<string, unknown>);
  const equity: number | null = pickNumber(acct,
    ["equity", "equity_usd", "total_equity", "nav", "balance", "cash", "cash_usd", "available_cash"]);
  if (equity === null) throw new Error(`cannot find equity in /v1/account keys: ${Object.keys(acct).join(",")}`);

  const posRaw: unknown = await venue("/v1/positions");
  const list: Record<string, unknown>[] = Array.isArray(posRaw)
    ? (posRaw as Record<string, unknown>[])
    : ((posRaw as { positions?: Record<string, unknown>[] }).positions ?? []);
  const qty: Record<string, number> = {};
  for (const p of list) {
    const sym: string = String(p.symbol ?? p.instrument ?? "");
    const q: number | null = pickNumber(p, ["qty", "quantity", "size", "amount", "position_qty"]);
    if (sym && q !== null) qty[sym] = (qty[sym] ?? 0) + (String(p.side ?? "").toLowerCase() === "short" ? -Math.abs(q) : q);
  }
  return { equity, qty };
}

// ---------- one poll ----------
async function poll(state: State): Promise<void> {
  const now: number = Date.now();
  const signals: Record<string, Signal> = {};
  for (const sym of SYMBOLS) {
    const { closes, source } = await hourlyCloses(sym);
    signals[sym] = computeSignal(closes);
    const s: Signal = signals[sym];
    log("signal", {
      symbol: sym, source, price: s.price,
      ret6h_pct: +(s.ret6h * 100).toFixed(3), ret24h_pct: +(s.ret24h * 100).toFixed(3),
      hourly_vol_pct: +(s.hourlyVol * 100).toFixed(3),
    });
  }

  let equity: number;
  let qty: Record<string, number>;
  if (DRY_RUN) {
    qty = { ...state.dry.qty };
    equity = state.dry.cash + SYMBOLS.reduce((a, sym) => a + (qty[sym] ?? 0) * signals[sym].price, 0);
  } else {
    ({ equity, qty } = await liveEquityAndPositions());
  }

  // Daily loss cap bookkeeping (UTC day, matching scoring day boundaries).
  const dayKey: string = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) { state.dayKey = dayKey; state.dayStartEquity = equity; }
  const dayPnlFrac: number = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  const lossCapHit: boolean = dayPnlFrac <= -DAILY_LOSS_CAP;
  if (lossCapHit && state.haltedDay !== dayKey) {
    state.haltedDay = dayKey;
    log("daily_loss_cap_hit", { equity, day_start_equity: state.dayStartEquity, day_pnl_pct: +(dayPnlFrac * 100).toFixed(3) });
  }
  const halted: boolean = state.haltedDay === dayKey;
  const flattening: boolean = now >= FLATTEN_START_MS;
  const hardFlatten: boolean = now >= FLATTEN_HARD_MS;

  const exposureUsd: number = SYMBOLS.reduce((a, sym) => a + Math.abs(qty[sym] ?? 0) * signals[sym].price, 0);
  log("portfolio", {
    equity: +equity.toFixed(2), exposure_usd: +exposureUsd.toFixed(2),
    exposure_pct: +(100 * exposureUsd / equity).toFixed(2),
    day_pnl_pct: +(dayPnlFrac * 100).toFixed(3), halted, flattening,
    fills_so_far: DRY_RUN ? state.dry.fills : state.fills,
    positions: Object.fromEntries(SYMBOLS.map((s) => [s, qty[s] ?? 0])),
  });

  let dryPreviewN: number = state.counter; // dry-run previews tags without burning live counter
  for (const sym of SYMBOLS) {
    const sig: Signal = signals[sym];
    const positionUsd: number = (qty[sym] ?? 0) * sig.price;
    let { target, reason } = targetFor(sig);
    if (flattening || halted) { target = 0; reason = flattening ? "flatten_window" : "daily_loss_halt"; }
    // Per-position stop: -2% from tracked average entry => exit regardless of trend.
    const entry: number = state.entryPrice[sym] ?? 0;
    if (target > 0 && positionUsd > 0 && entry > 0 && sig.price < entry * 0.98) {
      target = 0; reason = "position_stop_-2pct";
    }

    let deltaUsd: number = trancheDeltaUsd(equity, positionUsd, target);
    if (hardFlatten && positionUsd > 0) deltaUsd = -positionUsd; // sell remainder in one go
    else if (deltaUsd < 0 && positionUsd + deltaUsd < MIN_TRADE * equity && positionUsd > 0) {
      deltaUsd = -positionUsd; // don't leave dust behind
    }
    // Total-exposure guard: never let buys push total exposure over 20% of equity.
    if (deltaUsd > 0 && exposureUsd + deltaUsd > 0.20 * equity) {
      deltaUsd = Math.max(0, Math.floor((0.20 * equity - exposureUsd) * 100) / 100);
      if (deltaUsd < MIN_TRADE * equity) deltaUsd = 0;
    }

    const lastAt: number = state.lastTradeAt[sym] ?? 0;
    const inCooldown: boolean = now - lastAt < COOLDOWN_MS && !flattening && !halted;
    log("decision", {
      symbol: sym, price: sig.price, position_usd: +positionUsd.toFixed(2),
      target_pct: +(target * 100).toFixed(2), reason,
      delta_usd: deltaUsd, action: deltaUsd === 0 ? "hold" : inCooldown ? "wait_cooldown" : deltaUsd > 0 ? "buy_tranche" : "sell_tranche",
    });
    if (deltaUsd === 0 || inCooldown) continue;

    const side: string = deltaUsd > 0 ? "buy" : "sell";
    const orderQty: string = qtyString(deltaUsd, sig.price);

    if (DRY_RUN) {
      dryPreviewN += 1;
      const tag: string = COMMIT8 ? makeTag(COMMIT8, dryPreviewN) : `mf1.<COMMIT8>.${dryPreviewN}`;
      log("dry_run_intended_order", {
        client_order_id: tag, symbol: sym, asset_class: "crypto", side,
        qty: orderQty, type: "market", time_in_force: "gtc",
        notional_usd: Math.abs(deltaUsd), ref_price: sig.price, sent: false,
      });
      // Apply to the virtual dry book (0.05% assumed fee) so repeated dry polls
      // show tranche progression. This never touches the venue.
      const fee: number = Math.abs(deltaUsd) * 0.0005;
      state.dry.cash -= deltaUsd + fee;
      state.dry.qty[sym] = (state.dry.qty[sym] ?? 0) + deltaUsd / sig.price;
      if (Math.abs(state.dry.qty[sym]) < 1e-9) delete state.dry.qty[sym];
      state.dry.fills += 1;
      state.lastTradeAt[sym] = now;
      if (side === "buy") state.entryPrice[sym] = entry > 0 && positionUsd > 0
        ? (entry * positionUsd + sig.price * deltaUsd) / (positionUsd + deltaUsd) : sig.price;
      continue;
    }

    // Live: reserve the counter value and persist BEFORE sending (idempotency).
    state.counter += 1;
    const tag: string = makeTag(COMMIT8, state.counter);
    saveState(state);
    const body: Record<string, string> = {
      client_order_id: tag, symbol: sym, asset_class: "crypto", side,
      qty: orderQty, type: "market", time_in_force: "gtc",
    };
    try {
      const ack: unknown = await venue("/v1/orders", { method: "POST", body: JSON.stringify(body) });
      state.fills += 1;
      state.lastTradeAt[sym] = now;
      if (side === "buy") state.entryPrice[sym] = entry > 0 && positionUsd > 0
        ? (entry * positionUsd + sig.price * deltaUsd) / (positionUsd + deltaUsd) : sig.price;
      log("order_sent", { ...body, notional_usd: Math.abs(deltaUsd), ref_price: sig.price, ack });
    } catch (e) {
      // Counter value stays burned: a retry next poll gets a fresh client_order_id,
      // so a possibly-accepted order is never duplicated under the same id.
      log("order_failed", { client_order_id: tag, symbol: sym, side, error: String(e) });
    }
  }
  saveState(state);
}

// ---------- main ----------
async function main(): Promise<void> {
  if (!DRY_RUN) {
    if (!API_KEY) throw new Error("DRY_RUN=0 requires CT_API_KEY in env (never commit it)");
    if (!/^[A-Za-z0-9]{8}$/.test(COMMIT8)) throw new Error("DRY_RUN=0 requires COMMIT8=<8-char commit prefix>");
  }
  log("bot_start", {
    mode: DRY_RUN ? "dry_run_no_orders_sent" : "LIVE_paper_orders",
    poll_ms: POLL_MS, once: ONCE, commit8: COMMIT8 || "(unset)",
    flatten_start: new Date(FLATTEN_START_MS).toISOString(),
    flatten_hard: new Date(FLATTEN_HARD_MS).toISOString(),
    state_file: STATE_FILE,
  });
  const state: State = loadState();
  for (;;) {
    try { await poll(state); }
    catch (e) { log("poll_error", { error: String(e) }); if (ONCE) process.exitCode = 1; }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  log("bot_stop", { fills_so_far: DRY_RUN ? state.dry.fills : state.fills });
}

const invokedDirectly: boolean =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((e) => { log("fatal", { error: String(e) }); process.exitCode = 1; });
}
