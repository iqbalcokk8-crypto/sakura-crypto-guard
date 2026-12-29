// Sakura Crypto Guard - live paper-trading bot for predicted-crypto-week-02.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg; signal prices come from Kraken's public API.
//
// One-line strategy: volatility-normalised multi-horizon momentum on liquid
// crypto perps (BTC/ETH/SOL core, HYPE/XRP/DOGE only on a strong signal),
// moderate gross exposure because MPPM(gamma = 10) punishes variance, with
// flip hysteresis, a per-UTC-split loss guard and a profit lock. Every race
// order is tagged mf1.<commit8>.<n> with a persistent, never-reused sequence.
//
// Required env: CT_API_KEY, RACE_COMMIT8. Optional: PREDICTED_API_URL,
// BOT_STATE_PATH, ONCE=1 (single tick, for cron), DRY_RUN=1 (plan, no
// orders), POLL_INTERVAL_SEC (loop mode, default 600).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Core majors trade on any clear signal; satellites need a stronger one.
export const ASSETS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', kraken: 'XBTUSD', krakenKey: 'XXBTZUSD', capFrac: 0.65, satellite: false },
  { symbol: 'ETH-PERP.HYPERLIQUID', kraken: 'ETHUSD', krakenKey: 'XETHZUSD', capFrac: 0.55, satellite: false },
  { symbol: 'SOL-PERP.HYPERLIQUID', kraken: 'SOLUSD', krakenKey: 'SOLUSD', capFrac: 0.45, satellite: false },
  { symbol: 'HYPE-PERP.HYPERLIQUID', kraken: 'HYPEUSD', krakenKey: 'HYPEUSD', capFrac: 0.3, satellite: true },
  { symbol: 'XRP-PERP.HYPERLIQUID', kraken: 'XRPUSD', krakenKey: 'XXRPZUSD', capFrac: 0.3, satellite: true },
  { symbol: 'DOGE-PERP.HYPERLIQUID', kraken: 'DOGEUSD', krakenKey: 'XDGUSD', capFrac: 0.3, satellite: true },
];

export const CONFIG = {
  grossCapFrac: 1.6,
  netCapFrac: 1.05,
  chunkFrac: 0.2,
  rebalanceBandFrac: 0.035,
  deadband: 0.42,
  satelliteThreshold: 1.15,
  flipThreshold: 1.05,
  flipCooldownMs: 4 * 60 * 60 * 1000,
  dayLossGuardFrac: -0.01,
  profitLockArmFrac: 0.012,
  profitLockGivebackFrac: 0.0045,
  maxSpreadFrac: 0.0015,
  horizons: [3, 9, 27],
  horizonWeights: [0.4, 0.35, 0.25],
  endFlattenAtMs: Date.parse('2027-01-04T21:04:00Z'),
};

// ---------- pure helpers (unit-tested in test.mjs) ----------

export function parseDecimal(text) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(text).trim());
  if (!m) throw new Error(`not a decimal: ${text}`);
  const frac = m[3] ?? '';
  return { neg: m[1] === '-', digits: BigInt(m[2] + frac), scale: frac.length };
}

function formatScaled(digits, scale) {
  const s = digits.toString().padStart(scale + 1, '0');
  if (scale === 0) return s;
  const whole = s.slice(0, -scale);
  const frac = s.slice(-scale).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/**
 * Floor |qtyText| to a whole multiple of the venue qty_increment using exact
 * BigInt decimal arithmetic. A held quantity that is itself a multiple of
 * the increment therefore closes with exactly zero remainder, and float dust
 * can never strand a residual position.
 */
export function floorQtyToIncrement(qtyText, incrementText) {
  const qty = parseDecimal(qtyText);
  const inc = parseDecimal(incrementText);
  if (inc.digits === 0n) throw new Error('qty_increment is zero');
  const scale = Math.max(qty.scale, inc.scale);
  const qtyScaled = qty.digits * 10n ** BigInt(scale - qty.scale);
  const incScaled = inc.digits * 10n ** BigInt(scale - inc.scale);
  const units = qtyScaled / incScaled;
  return formatScaled(units * incScaled, scale);
}

/**
 * Volatility-normalised momentum score from hourly closes (oldest first).
 * Each horizon return is divided by realised hourly vol * sqrt(horizon), so
 * the score reads roughly as a z-value. Horizons that agree in sign get a
 * small bonus; disagreement is discounted, which damps whipsaw entries.
 */
export function computeScore(closes, cfg = CONFIG) {
  const need = Math.max(...cfg.horizons) + 2;
  if (!Array.isArray(closes) || closes.length < need) return null;
  const rets = [];
  for (let i = Math.max(1, closes.length - 72); i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const hourlyVol = Math.max(Math.sqrt(variance), 0.0015);
  const last = closes[closes.length - 1];
  let score = 0;
  const signs = [];
  cfg.horizons.forEach((h, i) => {
    const past = closes[closes.length - 1 - h];
    const z = Math.log(last / past) / (hourlyVol * Math.sqrt(h));
    const capped = Math.max(-3, Math.min(3, z));
    signs.push(Math.sign(capped));
    score += cfg.horizonWeights[i] * capped;
  });
  const agree = signs.every((s) => s === signs[0] && s !== 0);
  return score * (agree ? 1.1 : 0.9);
}

/**
 * Desired signed weight (fraction of equity) for one asset. Satellites stay
 * flat unless the signal clears the stronger threshold. Reversing a held
 * position needs a stronger score than opening one, plus an expired
 * cooldown; otherwise the target is flat and any reversal starts next tick.
 */
export function desiredWeight(score, asset, currentWeight, lastFlipAt, nowMs, cfg = CONFIG) {
  if (score === null || !Number.isFinite(score)) return currentWeight;
  if (asset.satellite && Math.abs(score) < cfg.satelliteThreshold && currentWeight === 0) return 0;
  const mag = Math.min(1, Math.max(0, (Math.abs(score) - cfg.deadband) / 1.15));
  let want = Math.sign(score) * mag * asset.capFrac;
  const reversing = currentWeight !== 0 && want !== 0 && Math.sign(want) !== Math.sign(currentWeight);
  if (reversing && Math.abs(score) < cfg.flipThreshold) want = 0;
  if (reversing && lastFlipAt && nowMs - lastFlipAt < cfg.flipCooldownMs) want = 0;
  return want;
}

/**
 * Cap gross exposure, then net directional exposure. Six correlated crypto
 * longs are mostly one beta bet, so the net cap scales the whole book down
 * proportionally instead of letting correlation hide inside the gross cap.
 */
export function applyCaps(weights, cfg = CONFIG) {
  let out = [...weights];
  const gross = out.reduce((a, w) => a + Math.abs(w), 0);
  if (gross > cfg.grossCapFrac && gross > 0) out = out.map((w) => (w * cfg.grossCapFrac) / gross);
  const net = out.reduce((a, w) => a + w, 0);
  if (Math.abs(net) > cfg.netCapFrac && net !== 0) out = out.map((w) => (w * cfg.netCapFrac) / Math.abs(net));
  return out;
}

export function utcSplitKey(date) {
  return date.toISOString().slice(0, 10);
}

export function guardDecision(splitPnlFrac, peakFrac, cfg = CONFIG) {
  if (splitPnlFrac <= cfg.dayLossGuardFrac) return 'halt-day-loss';
  if (peakFrac >= cfg.profitLockArmFrac && peakFrac - splitPnlFrac >= cfg.profitLockGivebackFrac) {
    return 'halt-profit-lock';
  }
  return 'trade';
}

export function isEndFlatten(nowMs, cfg = CONFIG) {
  return nowMs >= cfg.endFlattenAtMs;
}

/**
 * Plan one chunked qty order toward a target value, or null when close
 * enough or inputs are unusable. Closing orders never exceed the held
 * quantity, and a final close floors the exact held quantity to the venue
 * increment so the remainder is provably zero.
 */
export function planOrder({ symbol, equity, currentQtyText, currentValue, targetValue, price, instrument, cfg = CONFIG, forceFlatten = false }) {
  if (!(equity > 0) || !(price > 0) || !instrument) return null;
  if (!Number.isFinite(currentValue) || !Number.isFinite(targetValue)) return null;
  const delta = targetValue - currentValue;
  if (!forceFlatten && Math.abs(delta) < cfg.rebalanceBandFrac * equity) return null;
  if (forceFlatten && currentValue === 0) return null;
  const step = Math.sign(delta) * Math.min(Math.abs(delta), cfg.chunkFrac * equity);
  if (step === 0) return null;
  const currentQty = Number(currentQtyText);
  if (!Number.isFinite(currentQty)) return null;
  const closing = currentValue !== 0 && Math.sign(step) !== Math.sign(currentValue);
  let qtyWanted = Math.abs(step) / price;
  if (closing) qtyWanted = Math.min(qtyWanted, Math.abs(currentQty));
  const isFinalClose = closing && Math.abs(step) >= Math.abs(currentValue) - 1e-9;
  let qtyText;
  try {
    qtyText = isFinalClose
      ? floorQtyToIncrement(String(Math.abs(currentQtyText)), instrument.qty_increment)
      : floorQtyToIncrement(qtyWanted.toFixed(10), instrument.qty_increment);
  } catch {
    return null;
  }
  const qty = Number(qtyText);
  if (!(qty > 0)) return null;
  const minQty = Number(instrument.min_qty ?? 0);
  if (qty < minQty && !isFinalClose) return null;
  // Skip dust top-ups: a sub-$750 non-closing order costs a fill and spread
  // for no meaningful exposure change. Final closes are always allowed.
  if (!isFinalClose && qty * price < 750) return null;
  return { symbol, side: step > 0 ? 'buy' : 'sell', qty: qtyText };
}

// ---------- runtime ----------

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fresh state below */ }
  }
  return { seq: 0, splitKey: null, splitAnchorEquity: null, splitPeakFrac: 0, haltedSplit: null, haltReason: null, lastFlipAt: {}, lastSign: {}, lastReported: null };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function krakenTickers() {
  const query = ASSETS.map((a) => a.kraken).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?pair=${query}`);
  if (!doc.result) throw new Error(`Kraken ticker: ${(doc.error ?? []).join(', ')}`);
  const out = new Map();
  for (const asset of ASSETS) {
    const t = doc.result[asset.krakenKey];
    if (!t) continue;
    const bid = Number(t.b?.[0]);
    const ask = Number(t.a?.[0]);
    if (bid > 0 && ask > 0) {
      const mid = (bid + ask) / 2;
      out.set(asset.symbol, { bid, ask, mid, spreadFrac: (ask - bid) / mid });
    }
  }
  return out;
}

async function krakenHourlyCloses(asset) {
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${asset.kraken}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC ${asset.symbol}: ${(doc.error ?? []).join(', ')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const rows = doc.result[key] ?? [];
  return rows.slice(0, -1).map((r) => Number(r[4])).filter((n) => n > 0);
}

async function tick(state) {
  const now = new Date();
  const nowMs = now.getTime();
  const [account, posList, instrumentsDoc] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
    api(state, '/v1/instruments?asset_class=crypto'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const instruments = new Map((instrumentsDoc.items ?? []).map((i) => [i.symbol, i]));
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qtyText: String(p.qty ?? '0'), qty: Number(p.qty ?? 0) }]));

  const splitKey = utcSplitKey(now);
  if (state.persist.splitKey !== splitKey) {
    state.persist.splitKey = splitKey;
    state.persist.splitAnchorEquity = equity;
    state.persist.splitPeakFrac = 0;
    if (state.persist.haltedSplit !== splitKey) state.persist.haltReason = null;
  }
  const anchor = state.persist.splitAnchorEquity || equity;
  const splitPnlFrac = equity / anchor - 1;
  state.persist.splitPeakFrac = Math.max(state.persist.splitPeakFrac ?? 0, splitPnlFrac);
  let guard = guardDecision(splitPnlFrac, state.persist.splitPeakFrac);
  if (state.persist.haltedSplit === splitKey) guard = state.persist.haltReason ?? guard;
  if (guard !== 'trade' && state.persist.haltedSplit !== splitKey) {
    state.persist.haltedSplit = splitKey;
    state.persist.haltReason = guard;
  }
  const endFlatten = isEndFlatten(nowMs);
  const halted = guard !== 'trade' || endFlatten;
  const haltLabel = endFlatten ? 'end-flatten' : guard;

  const tickers = await krakenTickers();
  const desired = new Map();
  if (!halted) {
    const raw = [];
    for (const asset of ASSETS) {
      const inst = instruments.get(asset.symbol);
      const pos = positions.get(asset.symbol) ?? { qtyText: '0', qty: 0 };
      const price = tickers.get(asset.symbol)?.mid;
      if (!inst || !inst.tradable || inst.close_only || inst.asset_class !== 'crypto' || !price) {
        raw.push(0);
        continue;
      }
      const currentWeight = (pos.qty * price) / equity;
      let score = null;
      try {
        score = computeScore(await krakenHourlyCloses(asset));
      } catch (err) {
        console.error(`[${now.toISOString()}] ${asset.symbol} price history failed: ${err.message}`);
      }
      const want = desiredWeight(score, asset, currentWeight, state.persist.lastFlipAt[asset.symbol], nowMs);
      raw.push(want);
      console.log(`[${now.toISOString()}] ${asset.symbol} score=${score === null ? 'n/a' : score.toFixed(3)} weight=${currentWeight.toFixed(3)} want=${want.toFixed(3)}`);
    }
    applyCaps(raw).forEach((w, i) => desired.set(ASSETS[i].symbol, w));
  } else {
    ASSETS.forEach((a) => desired.set(a.symbol, 0));
  }

  let accepted = 0;
  let planned = 0;
  for (const asset of ASSETS) {
    const inst = instruments.get(asset.symbol);
    const pos = positions.get(asset.symbol) ?? { qtyText: '0', qty: 0 };
    if (!inst || !inst.tradable || inst.asset_class !== 'crypto') continue;
    const price = tickers.get(asset.symbol)?.mid;
    if (!price) continue;
    const currentValue = pos.qty * price;
    const targetValue = (desired.get(asset.symbol) ?? 0) * equity;
    const order = planOrder({
      symbol: asset.symbol, equity, currentQtyText: pos.qtyText, currentValue,
      targetValue, price, instrument: inst, forceFlatten: halted,
    });
    if (!order) continue;
    const opening = currentValue === 0 || Math.sign(targetValue - currentValue) === Math.sign(currentValue);
    const spread = tickers.get(asset.symbol)?.spreadFrac ?? 0;
    if (!halted && opening && spread > CONFIG.maxSpreadFrac) {
      console.log(`[${now.toISOString()}] ${asset.symbol} skipped: spread ${(spread * 10000).toFixed(1)}bp too wide to open`);
      continue;
    }
    planned += 1;
    const seq = state.persist.seq + 1;
    const clientOrderId = `mf1.${state.commit8}.${seq}`;
    const body = {
      client_order_id: clientOrderId,
      symbol: asset.symbol,
      asset_class: 'crypto',
      side: order.side,
      type: 'market',
      time_in_force: 'gtc',
      qty: order.qty,
    };
    if (state.dryRun) {
      state.drySeq = (state.drySeq ?? state.persist.seq) + 1;
      body.client_order_id = `mf1.${state.commit8}.${state.drySeq}`;
      console.log(`[${now.toISOString()}] DRY ${JSON.stringify(body)}`);
      continue;
    }
    state.persist.seq = seq;
    saveState(state.statePath, state.persist);
    try {
      const res = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      accepted += 1;
      const status = res.order?.status ?? 'accepted';
      const filled = res.order?.filled_qty ?? 'unknown';
      console.log(`[${now.toISOString()}] ${order.side} ${order.qty} ${asset.symbol} tag=${clientOrderId} status=${status} filled_qty=${filled}`);
      const heldSign = Math.sign(currentValue);
      const prevSign = state.persist.lastSign?.[asset.symbol] ?? 0;
      if (heldSign !== 0 && prevSign !== 0 && heldSign !== prevSign) state.persist.lastFlipAt[asset.symbol] = nowMs;
      if (heldSign !== 0) state.persist.lastSign[asset.symbol] = heldSign;
    } catch (err) {
      console.error(`[${now.toISOString()}] ${asset.symbol} order refused: ${err.message}`);
    }
  }

  const bucket = Math.round(splitPnlFrac / 0.005);
  const reportKey = `${haltLabel}|${bucket}|${accepted > 0 ? 'traded' : 'idle'}`;
  const summary = {
    at: now.toISOString(), equity, splitKey,
    splitPnlFrac: Number(splitPnlFrac.toFixed(5)),
    guard: haltLabel, planned, accepted,
    positions: [...positions.entries()].filter(([, p]) => p.qty !== 0).map(([s, p]) => `${s}:${p.qtyText}`),
  };
  console.log(`TICK ${JSON.stringify(summary)}`);
  if (state.persist.lastReported !== reportKey) {
    state.persist.lastReported = reportKey;
    console.log(`REPORT ${JSON.stringify(summary)}`);
  }
  saveState(state.statePath, state.persist);
  return summary;
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const statePath = resolve(process.env.BOT_STATE_PATH?.trim() || 'bot-state.json');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    dryRun: process.env.DRY_RUN === '1',
    statePath,
    persist: loadState(statePath),
  };
  const once = process.env.ONCE === '1';
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600);
  console.log(`Sakura Crypto Guard starting commit8=${commit8} dryRun=${state.dryRun} once=${once}`);
  while (true) {
    try {
      await tick(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
      const key = `error|${err.message.slice(0, 80)}`;
      if (state.persist.lastReported !== key) {
        state.persist.lastReported = key;
        console.log(`REPORT ${JSON.stringify({ at: new Date().toISOString(), error: err.message })}`);
        saveState(state.statePath, state.persist);
      }
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
