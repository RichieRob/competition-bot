#!/usr/bin/env node
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { ethers } = require('ethers');
const { DESCRIPTION, fetchSignal, plan } = require('./strategy');

// Instant competition bot, split in two files:
//
//   strategy.js — the bot's BRAIN: the fair-value model, the knobs, and the
//                 plan() decision function. That is the file to edit.
//   bot.js      — this file: pure plumbing. Wallet creation/loading, RPC
//                 selection, round checking, registration, leaderboard naming,
//                 EIP-712 order signing, the relay loop. You should not need
//                 to touch it to change how the bot trades.
//
// First run: generates a local wallet and asks for a bot name.
// Later runs: reuses .wallet.json. Trades and naming are relayer-driven.
// Registration prefers relayed /register, and falls back to the current round's
// /register-gas + self-register bootstrap when the deployed registry has no registerFor.

const WALLET_PATH = path.join(__dirname, '.wallet.json');

const ADDR = {
  ledger: '0xf8136Ee591047013D10DaeD06C9EBBb8053e6b6c',
  eusdc: '0x32028aE7CCCfe615550A2134fB6a484214b646Ac',
  registry: '0x73cBa2675F0942Dd981EE55eCf9B5A45511643F7',
  registrar2: '0xaCFadF64dEB617Ff5c5028d9D63ea95867f28d14', // gasless registration; isRegistered = union over both registries
  views2: '0x086eB2c11f0DE478FFD6cD2059208298F6332bA7',
  names: '0xBaA46de727d45E8F10Dd023aEBdD2d985d700220',
};

const CHAIN_ID = 11155111n;
const RELAYER_URL = process.env.RELAYER_URL || 'http://138.68.179.246:8788';
const PUBLIC_RPCS = [
  'https://ethereum-sepolia-rpc.publicnode.com',
  'https://rpc.sepolia.org',
  'https://sepolia.drpc.org',
  'https://ethereum-sepolia.blockpi.network/v1/rpc/public',
  'https://endpoints.omniatech.io/v1/eth/sepolia/public',
  'https://1rpc.io/sepolia',
];

// Mechanical run settings (not strategy): loop cadence, view window, name.
// Strategy knobs (budget, edge, sigma, ...) live in strategy.js.
const CFG = {
  runOnce: boolEnv('RUN_ONCE', false),
  intervalMs: numEnv('INTERVAL_MS', 30_000),
  window: BigInt(Math.floor(numEnv('WINDOW', 8))),
  teamName: process.env.TEAM_NAME || '',
};

const LEDGER_ABI = [
  'function metaNonces(address trader) view returns (uint256)',
  'function marketResolved(uint256 marketId) view returns (bool)',
];
const REGISTRY_ABI = ['function register()', 'function isRegistered(address) view returns (bool)'];
const VIEWS2_ABI = [
  'function getHome(address user,uint256 window) view returns (tuple(uint256 totalMarkets,uint256[] liveMarketIds,tuple(uint256[] lo,uint256[] hi,uint256[] positionIds,uint256[] priceWad,uint256 reservePriceWad,uint64 expiry,bool isResolved,uint256 winningPositionId)[] liveHistograms,uint256 eusdcTotalSupply,uint256 startingAllocation,uint256 userFreeBalance,bool userIsRegistered))',
  'function getMarketPage(uint256 marketId,address user) view returns (tuple(uint256[] lo,uint256[] hi,uint256[] positionIds,uint256[] priceWad,uint256 reservePriceWad,uint64 expiry,bool isResolved,uint256 winningPositionId) h, tuple(uint256[] longBalances,uint256[] shortBalances,uint256 claimableAmount,uint256 winningsClaimed,uint256 freeBalance,bool isRegistered) u)',
];

const BUY_ORDER_TYPES = {
  BuyOrder: [
    { name: 'trader', type: 'address' },
    { name: 'marketId', type: 'uint256' },
    { name: 'positionId', type: 'uint256' },
    { name: 'isLong', type: 'bool' },
    { name: 'usdcIn', type: 'uint256' },
    { name: 'minTokensOut', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

function numEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Bad ${name}: ${raw}`);
  return n;
}
function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'y'].includes(raw.toLowerCase());
}
function fmtUsdc(x) { return (Number(x) / 1e6).toFixed(2); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer); }));
}

function sanitiseName(name) {
  const cleaned = String(name || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'InstantBot';
  return cleaned.slice(0, 24);
}

async function loadOrCreateWallet(providerInstance) {
  if (process.env.PRIVATE_KEY) {
    const name = sanitiseName(CFG.teamName || process.env.TEAM_NAME || 'InstantBot');
    return { wallet: new ethers.Wallet(process.env.PRIVATE_KEY, providerInstance), teamName: name, source: 'PRIVATE_KEY env' };
  }

  if (fs.existsSync(WALLET_PATH)) {
    const saved = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8'));
    if (!saved.privateKey) throw new Error(`${WALLET_PATH} exists but has no privateKey`);
    const name = sanitiseName(CFG.teamName || saved.teamName || 'InstantBot');
    return { wallet: new ethers.Wallet(saved.privateKey, providerInstance), teamName: name, source: WALLET_PATH };
  }

  console.log('No PRIVATE_KEY and no .wallet.json found. Creating a fresh bot wallet.');
  const typedName = await ask('Bot name? ');
  const teamName = sanitiseName(CFG.teamName || typedName || 'InstantBot');
  const wallet = ethers.Wallet.createRandom();
  const payload = {
    address: wallet.address,
    privateKey: wallet.privateKey,
    teamName,
    createdAt: new Date().toISOString(),
    warning: 'This file controls the bot wallet. Do not commit it. Keep it private.',
  };
  fs.writeFileSync(WALLET_PATH, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  console.log(`[wallet] generated ${wallet.address}`);
  console.log(`[wallet] saved private key to ${WALLET_PATH}`);
  console.log('[wallet] back this file up if you care about reusing the same leaderboard identity');
  return { wallet: wallet.connect(providerInstance), teamName, source: WALLET_PATH };
}

async function makeProvider() {
  const urls = process.env.RPC_URL ? [process.env.RPC_URL, ...PUBLIC_RPCS] : PUBLIC_RPCS;
  let lastError = null;
  for (const url of urls) {
    const p = new ethers.JsonRpcProvider(url, Number(CHAIN_ID), { staticNetwork: true });
    try {
      const block = await withTimeout(p.getBlockNumber(), 5000, `RPC ${url}`);
      console.log(`[rpc] using ${url} block=${block}`);
      return p;
    } catch (err) {
      lastError = err;
      console.warn(`[rpc] failed ${url}: ${err.message}`);
      try { await p.destroy(); } catch (_) {}
    }
  }
  throw new Error(`No Sepolia RPC responded. Set RPC_URL. Last error: ${lastError ? lastError.message : 'none'}`);
}

async function chainNow(p) {
  return BigInt((await withTimeout(p.getBlock('latest'), 8000, 'get latest block')).timestamp);
}

// Each round is a fresh deployment. The addresses baked into this file are one round's;
// the relayer's /health reports which Ledger it points at, so a mismatch means a new
// round happened and the ADDR block above is stale.
async function checkRelayerRound() {
  const res = await withTimeout(fetch(`${RELAYER_URL}/health`), 10000, 'relayer /health').catch(() => null);
  if (!res || !res.ok) {
    console.warn('[boot] relayer /health unavailable; continuing anyway');
    return;
  }
  const health = await res.json().catch(() => null);
  if (!health || !health.ledger) return;
  if (health.ledger.toLowerCase() !== ADDR.ledger.toLowerCase()) {
    throw new Error(
      `Round mismatch: relayer trades on ledger ${health.ledger} but this bot is built for ${ADDR.ledger}. ` +
      'A new round has been deployed. Update the ADDR block at the top of bot.js with the current addresses ' +
      'from https://competitiondocs.vercel.app/agent-guide.md (section 1).',
    );
  }
  console.log(`[boot] relayer ok ledger=${health.ledger} relayerBalance=${health.balanceEth} ETH`);
}

async function pollRegistered(registrar, wallet, label) {
  for (let i = 0; i < 30; i++) {
    await sleep(i === 0 ? 1000 : 2500);
    const ok = await withTimeout(registrar.isRegistered(wallet.address), 8000, `${label} isRegistered`).catch(() => false);
    if (ok) return true;
  }
  return false;
}

async function tryRelayedRegister(registrar, wallet) {
  console.log('[register] asking relayer to register wallet...');
  // 120s, not 30s: the relayer replies only after the registerFor tx MINES, and that tx
  // waits its turn behind trade batches on the relayer's single send lane (same lesson
  // as the /relay timeout). Even on a lost reply, the tx usually lands — so ALWAYS fall
  // through to the on-chain isRegistered poll below (nonce-truth pattern).
  const res = await withTimeout(fetch(`${RELAYER_URL}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: wallet.address }),
  }), 120000, 'relayer /register').catch((err) => {
    console.warn(`[register] /register did not reply (${err.message}) — the tx may still land; checking on-chain...`);
    return null;
  });
  if (res) {
    const text = await res.text().catch(() => '');
    if (res.ok) {
      console.log(`[register] relayer accepted ${text}`);
    } else if (res.status === 409 && /already registered/i.test(text)) {
      console.log('[register] relayer says this wallet is already registered');
      return true;
    } else {
      console.warn(`[register] /register refused: ${res.status} ${text}`);
      if (res.status === 403) return false; // allowlist refusal is final — don't poll
    }
  }
  const ok = await pollRegistered(registrar, wallet, 'relayed register');
  if (ok) console.log('[register] done via relayer');
  return ok;
}

async function tryGasGrantThenSelfRegister(registry, wallet) {
  console.log("[register] this round's registry needs one direct call: the relayer is sending the bot a tiny gas grant (you don't need to fund anything)...");
  const grant = await withTimeout(fetch(`${RELAYER_URL}/register-gas`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: wallet.address }),
  }), 60000, 'register-gas').catch((err) => {
    console.warn(`[register] gas grant request failed: ${err.message}`);
    return null;
  });
  if (!grant) return false;
  const grantText = await grant.text().catch(() => '');
  if (!grant.ok) {
    console.warn(`[register] gas grant warning: ${grant.status} ${grantText}`);
  } else {
    console.log(`[register] gas grant accepted ${grantText}`);
  }

  console.log("[register] waiting for the relayer's gas grant to arrive (no action needed on your side)...");
  let balance = 0n;
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    balance = await withTimeout(wallet.provider.getBalance(wallet.address), 8000, 'getBalance').catch(() => 0n);
    if (balance > 0n) break;
  }
  if (balance === 0n) {
    console.warn('[register] no Sepolia ETH arrived; not sending an unfunded tx');
    return false;
  }

  console.log(`[register] gas grant received (${ethers.formatEther(balance)} ETH); sending the one register tx...`);
  const tx = await withTimeout(registry.connect(wallet).register(), 20000, 'registry.register send');
  console.log(`[register] tx=${tx.hash}`);
  await withTimeout(tx.wait(), 90000, 'registry.register wait');
  console.log('[register] done; grant consumed, all trading from here is gasless via the relayer');
  return true;
}

async function ensureRegistered(registrar, registry, wallet) {
  console.log('[register] checking registration...');
  // Registrar2.isRegistered answers for BOTH registries (round-1 self-registers included).
  const registered = await withTimeout(registrar.isRegistered(wallet.address), 8000, 'registrar2.isRegistered');
  if (registered) {
    console.log('[register] already registered');
    return;
  }
  if (await tryRelayedRegister(registrar, wallet)) return;
  if (await tryGasGrantThenSelfRegister(registry, wallet)) return;
  throw new Error('Could not register this wallet. /register was unavailable and register-gas did not fund the wallet. Retry, set RELAYER_URL if needed, or use an already registered wallet.');
}

async function setName(wallet, teamName) {
  if (!teamName) return;
  console.log('[name] checking status...');
  const statusRes = await withTimeout(fetch(`${RELAYER_URL}/set-name/status?address=${wallet.address}`), 10000, 'set-name status').catch(() => null);
  if (!statusRes || !statusRes.ok) return;
  const status = await statusRes.json();
  if (status.name === teamName) {
    console.log(`[name] already ${teamName}`);
    return;
  }
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await wallet.signTypedData(
    { name: 'Competition-TeamNames', version: '1', chainId: CHAIN_ID, verifyingContract: ADDR.names },
    { SetName: [
      { name: 'account', type: 'address' },
      { name: 'name', type: 'string' },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ] },
    { account: wallet.address, name: teamName, nonce: BigInt(status.nonce), deadline },
  );
  const res = await withTimeout(fetch(`${RELAYER_URL}/set-name`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: wallet.address, name: teamName, deadline: deadline.toString(), signature }),
  }), 15000, 'set-name post');
  if (res.ok) console.log(`[name] ${teamName}`);
  else console.warn(`[name] relayer returned ${res.status}`);
}

// The relayer replies only after the batch mines (a Sepolia block or more), so the
// /relay call legitimately takes 15-60s. A short local timeout does NOT mean the order
// failed: it usually lands anyway, which then makes the next order's nonce stale. So we
// wait generously, and if the reply is still lost we poll metaNonces to learn the truth.
async function waitForNonceAdvance(ledger, wallet, signedNonce, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await sleep(4000);
    const current = await withTimeout(ledger.metaNonces(wallet.address), 8000, 'metaNonces poll').catch(() => null);
    if (current !== null && current > signedNonce) return true;
  }
  return false;
}

async function relayBuy(wallet, ledger, trade) {
  const nonce = await withTimeout(ledger.metaNonces(wallet.address), 8000, 'metaNonces');
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  const order = { trader: wallet.address, ...trade, nonce, deadline };
  const signature = await wallet.signTypedData(
    { name: 'Sentidex-Ledger', version: '1', chainId: CHAIN_ID, verifyingContract: ADDR.ledger },
    BUY_ORDER_TYPES,
    order,
  );
  const label = `LONG m=${trade.marketId} B${trade.bucket} edge=${(trade.edge * 100).toFixed(2)}% spend=$${fmtUsdc(trade.usdcIn)}`;
  let res;
  try {
    res = await withTimeout(fetch(`${RELAYER_URL}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: {
        trader: order.trader,
        marketId: order.marketId.toString(),
        positionId: order.positionId.toString(),
        isLong: order.isLong,
        usdcIn: order.usdcIn.toString(),
        minTokensOut: order.minTokensOut.toString(),
        nonce: order.nonce.toString(),
        deadline: order.deadline.toString(),
      }, signature }),
    }), 120000, 'relay');
  } catch (err) {
    const landed = await waitForNonceAdvance(ledger, wallet, nonce, 60000);
    if (landed) {
      console.log(`[trade] ${label} landed (relay reply lost: ${err.message})`);
      return;
    }
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `relay ${res.status}`);
  if (data.included === false) throw new Error('order skipped');
  console.log(`[trade] ${label} tx=${data.txHash}`);
}

async function cycle(ctx) {
  console.log('[cycle] reading spot + markets...');
  const [now, spot, home] = await Promise.all([
    chainNow(ctx.provider),
    fetchSignal(),
    withTimeout(ctx.views2.getHome(ctx.wallet.address, CFG.window), 15000, 'views2.getHome'),
  ]);
  const liveIds = Array.from(home.liveMarketIds || []);
  console.log(`\n[cycle] ${new Date().toISOString()} spot=$${spot.toFixed(2)} free=$${fmtUsdc(home.userFreeBalance)} live=${liveIds.length}`);
  for (const marketId of liveIds) {
    const [h, u] = await withTimeout(ctx.views2.getMarketPage(marketId, ctx.wallet.address), 15000, `views2.getMarketPage ${marketId}`);
    const p = plan(marketId, h, u, spot, now);
    const best = p.best ? ` best=B${p.best.i} edge=${(p.best.edge * 100).toFixed(2)}%` : '';
    console.log(`[plan] m=${marketId} ttl=${p.ttl}s${best} trades=${p.trades.length}${p.note ? ` ${p.note}` : ''}`);
    for (const t of p.trades) {
      try { await relayBuy(ctx.wallet, ctx.ledger, t); }
      catch (e) { console.warn(`[trade] failed: ${e.message}`); }
      await sleep(750);
    }
  }
}

async function main() {
  console.log('[boot] selecting RPC...');
  const p = await makeProvider();
  const loaded = await loadOrCreateWallet(p);
  const wallet = loaded.wallet;
  const ledger = new ethers.Contract(ADDR.ledger, LEDGER_ABI, wallet);
  const registry = new ethers.Contract(ADDR.registry, REGISTRY_ABI, p);
  const registrar = new ethers.Contract(ADDR.registrar2, REGISTRY_ABI, p); // isRegistered = union
  const views2 = new ethers.Contract(ADDR.views2, VIEWS2_ABI, p);
  const ctx = { provider: p, wallet, ledger, registry, views2 };
  console.log(`[boot] wallet=${wallet.address}`);
  console.log(`[boot] name=${loaded.teamName}`);
  console.log(`[boot] walletSource=${loaded.source}`);
  console.log(`[boot] rpc=${process.env.RPC_URL ? 'custom first, then fallbacks' : 'public fallback selected above'}`);
  console.log(`[boot] relayer=${RELAYER_URL}`);
  console.log(`[strategy] using the ${DESCRIPTION}`);
  console.log('[strategy] to make it your own, edit strategy.js (bot.js is just plumbing and never needs touching)');
  await checkRelayerRound();
  await ensureRegistered(registrar, registry, wallet);
  await setName(wallet, loaded.teamName).catch((e) => console.warn(`[name] skipped: ${e.message}`));
  while (true) {
    await cycle(ctx).catch((e) => console.error(`[cycle] ${e.stack || e.message}`));
    if (CFG.runOnce) break;
    await sleep(CFG.intervalMs);
  }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
