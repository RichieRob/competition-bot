// ============================================================================
// strategy.js — THE BOT'S BRAIN. This is the file to edit.
// ============================================================================
//
// bot.js is pure plumbing (wallet, relayer, signing, registration) and never
// needs touching. Everything the bot *decides* lives here.
//
// The DEFAULT strategy shipped in this file:
//   - fetches BTC spot from Binance (the "signal"),
//   - models the fair probability of each price bucket with a normal
//     distribution centred on spot (sigma scales with time-to-expiry),
//   - compares that fair value to the market's live LMSR price,
//   - buys Long on the top-edge buckets only (long-only, top-edge buys).
//
// To make the bot your own:
//   - tune the knobs in STRATEGY below (all overridable via env vars), or
//   - replace fetchSignal() / bucketProbs() with your own model, or
//   - rewrite plan() entirely. Its contract is simple:
//       plan(marketId, h, u, spot, now) must return
//         { ttl, trades: [{ marketId, positionId, isLong, usdcIn, minTokensOut,
//                           bucket, edge }], note }
//       where usdcIn is a 1e6-scaled bigint (use usdc(12.5) for $12.50).
//       Every trade you return is signed and relayed by bot.js.
//
// This file is deliberately self-contained: no imports, small local helpers.

const STRATEGY = {
  // Per-cycle spend cap: the most the bot will deploy in one pass over markets.
  budget: usdc(numEnv('BUDGET_USDC', 25)),
  // Portfolio cap: target total value deployed across buckets, weighted by the
  // model's probabilities. Buckets already at target are skipped.
  maxDeployed: usdc(numEnv('MAX_DEPLOYED_USDC', 500)),
  // Never spend the balance below this floor.
  cashReserve: usdc(numEnv('CASH_RESERVE_USDC', 100)),
  // Ignore trades smaller than this (avoids dust orders).
  minTrade: usdc(numEnv('MIN_TRADE_USDC', 2)),
  // Only buy when model probability exceeds market price by at least this much
  // (0.01 = 1 percentage point of probability).
  minEdge: numEnv('MIN_EDGE', 0.01),
  // Buy at most this many buckets per market per cycle, best edge first.
  topK: Math.max(1, Math.floor(numEnv('TOP_K', 3))),
  // Volatility model: sigma over 1 hour as a fraction of spot, and a floor so
  // sigma never collapses to zero right before expiry.
  sigma1h: numEnv('SIGMA_1H', 0.0075),
  sigmaFloor: numEnv('SIGMA_FLOOR', 0.0008),
  // Stop trading a market this many seconds before it expires.
  expiryBufferSec: numEnv('EXPIRY_BUFFER_SEC', 90),
};

// One line describing this strategy; bot.js prints it at boot.
const DESCRIPTION = 'default strategy: normal-distribution fair value vs LMSR price, long-only, top-edge buys';

// The signal: BTC spot from Binance. Swap this out if your model uses a
// different feed (or several). It just needs to resolve to a number.
async function fetchSignal() {
  const res = await withTimeout(fetch('https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT'), 8000, 'Binance spot');
  if (!res.ok) throw new Error(`Binance ${res.status}`);
  const data = await res.json();
  return Number(data.price);
}

// The decision function. bot.js calls it once per live market per cycle with:
//   h    — the market histogram (bucket ranges, position ids, live LMSR prices)
//   u    — your balances in this market (long/short token balances, free cash)
//   spot — whatever fetchSignal() returned
//   now  — chain timestamp (bigint seconds)
// Returns the trades to place this cycle. Long-only by design: buys buckets
// where model probability beats the LMSR price by minEdge, best edge first.
function plan(marketId, h, u, spot, now) {
  const ttl = Math.max(0, Number(h.expiry - now));
  if (ttl <= STRATEGY.expiryBufferSec) return { ttl, trades: [], note: 'near expiry' };

  // Sigma widens with time-to-expiry (sqrt-time scaling, floored).
  const sigmaFrac = Math.max(STRATEGY.sigmaFloor, STRATEGY.sigma1h * Math.sqrt(Math.max(ttl / 3600, 1 / 60)));
  const probs = bucketProbs(h, spot, spot * sigmaFrac);
  const free = u.freeBalance;
  const spendable = free > STRATEGY.cashReserve ? free - STRATEGY.cashReserve : 0n;
  let budget = spendable < STRATEGY.budget ? spendable : STRATEGY.budget;

  // Score every bucket: edge = model probability minus market probability, and
  // deficit = how far current holdings are below the probability-weighted target.
  const rows = h.positionIds.map((positionId, i) => {
    const pm = Number(h.priceWad[i]) / 1e18; // market's implied probability
    const pt = probs[i];                     // model's fair probability
    const longValue = (u.longBalances[i] * h.priceWad[i]) / (10n ** 18n);
    const targetValue = (STRATEGY.maxDeployed * BigInt(Math.round(pt * 1e9))) / 1_000_000_000n;
    const deficit = targetValue > longValue ? targetValue - longValue : 0n;
    return { i, positionId, pm, pt, edge: pt - pm, deficit };
  });

  // Keep the topK buckets whose edge clears minEdge, then spend the budget on
  // them in edge order.
  const candidates = rows
    .filter((r) => r.edge > STRATEGY.minEdge && r.deficit >= STRATEGY.minTrade)
    .sort((a, b) => b.edge - a.edge)
    .slice(0, STRATEGY.topK);

  const trades = [];
  for (const r of candidates) {
    if (budget < STRATEGY.minTrade) break;
    const spend = r.deficit < budget ? r.deficit : budget;
    trades.push({ marketId, positionId: r.positionId, isLong: true, usdcIn: spend, minTokensOut: 0n, bucket: r.i, edge: r.edge });
    budget -= spend;
  }

  const best = [...rows].sort((a, b) => b.edge - a.edge)[0];
  return { ttl, sigmaFrac, best, trades, note: null };
}

// ---------------------------------------------------------------------------
// Model internals for the default strategy. Replace or delete freely.
// ---------------------------------------------------------------------------

// Fair probability of each bucket: mass of a normal distribution (centred on
// spot, width sigma) that falls inside the bucket's [lo, hi) dollar range.
function bucketProbs(h, spot, sigma) {
  const max = (1n << 256n) - 1n;
  const out = [];
  for (let i = 0; i < h.positionIds.length; i++) {
    const lo = h.lo[i] === 0n ? -Infinity : Number(h.lo[i]);
    const hi = h.hi[i] === max ? Infinity : Number(h.hi[i]);
    const pLo = lo === -Infinity ? 0 : cdf(lo, spot, sigma);
    const pHi = hi === Infinity ? 1 : cdf(hi, spot, sigma);
    out.push(Math.max(0, pHi - pLo));
  }
  const sum = out.reduce((a, b) => a + b, 0) || 1;
  return out.map((p) => p / sum);
}

function erf(x) {
  const s = x < 0 ? -1 : 1;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const ax = Math.abs(x), t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-ax * ax);
  return s * y;
}
function cdf(x, mean, sigma) { return 0.5 * (1 + erf((x - mean) / (sigma * Math.SQRT2))); }

// ---------------------------------------------------------------------------
// Small local helpers (kept here so this file has zero imports).
// ---------------------------------------------------------------------------

function numEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Bad ${name}: ${raw}`);
  return n;
}
function usdc(x) { return BigInt(Math.max(0, Math.round(x * 1e6))); }
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

module.exports = { STRATEGY, DESCRIPTION, fetchSignal, plan };
