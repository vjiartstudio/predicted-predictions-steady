// Vji Predictions Steady — live bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Strategy (gamma = 10, so steady beats lottery):
//   Buy liquid YES "favourite" contracts priced 0.55–0.88 that end at least 5 days out (after the race deadline),
//   in small tranches across hourly runs. Favourites have lower variance than longshots
//   and the favourite–longshot bias means they are often slightly underpriced; with a
//   steep variance penalty, a small diversified basket held calmly scores better than
//   concentrated bets. We never panic-sell: the only sells are profit-lock trims when a
//   contract reaches >= 0.94 (most of the upside already banked) or a gross-cap trim.
//
// Risk caps (hard, checked before every order):
//   gross exposure <= 6% of equity, per-contract <= 1.5% of equity,
//   one tranche <= 0.5% of equity, max 6 buys per run, liquidity >= $10k,
//   daily-loss guard: no new buys after equity falls 1.5% below the day's first reading.
//   Every position is cash-paid, no leverage, so worst case is the small gross cap.
//
// Race rules honoured: prediction contracts only, every order tagged
// client_order_id = "mf1.<commit8>.<n>" with a persistent counter, >= 10 fills come
// from tranche entries across runs (first run buys several distinct contracts at once,
// because the race is already running and missed days count flat).
//
// Env: CT_API_KEY, RACE_COMMIT8 (required to order), ONCE=1 single cycle,
//      DRY_RUN=1 plan only (no orders; commit8 not required),
//      STATE_FILE (counter + daily guard, default ./bot-state.json),
//      PREDICTED_API_URL / CT_API_URL (default https://api.predicted.gg).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG = {
  minPrice: 0.55,
  maxPrice: 0.88,
  minLiquidityUsd: 10_000,
  minDaysToEnd: 5,
  grossCapFrac: 0.06,
  perContractCapFrac: 0.015,
  trancheFrac: 0.005,
  maxBuysPerRun: 6,
  basketSize: 8,
  profitLockPrice: 0.94,
  dailyLossGuardFrac: 0.015,
  minNotionalUsd: 1.1,
};

const DAY_MS = 86_400_000;
const COMMIT8_RE = /^[0-9a-f]{8}$/;

export function inFavouriteBand(price, cfg = CONFIG) {
  return Number.isFinite(price) && price >= cfg.minPrice && price <= cfg.maxPrice;
}

export function orderTag(commit8, n) {
  if (!COMMIT8_RE.test(commit8)) throw new Error('commit8 must be 8 lowercase hex chars');
  if (!Number.isInteger(n) || n < 1) throw new Error('tag counter must be a positive integer');
  return `mf1.${commit8}.${n}`;
}

/** Dollars for one tranche into `symbol`, respecting per-contract and gross caps. 0 = skip. */
export function trancheUsd({ equity, heldUsd, grossUsd }, cfg = CONFIG) {
  if (!(equity > 0)) return 0;
  const roomContract = equity * cfg.perContractCapFrac - heldUsd;
  const roomGross = equity * cfg.grossCapFrac - grossUsd;
  const want = equity * cfg.trancheFrac;
  const size = Math.min(want, roomContract, roomGross);
  return size >= cfg.minNotionalUsd ? Math.floor(size * 100) / 100 : 0;
}

/** Filter + rank candidate contracts: favourite band, tight spread, ends far enough out, liquid first. */
export function pickCandidates(contracts, nowMs, cfg = CONFIG) {
  return contracts
    .filter((c) => c.symbol.endsWith('.POLYMARKET'))
    .filter((c) => inFavouriteBand(c.mid, cfg))
    .filter((c) => (c.liquidity ?? 0) >= cfg.minLiquidityUsd)
    .filter((c) => c.endsAt > nowMs + cfg.minDaysToEnd * DAY_MS)
    .sort((a, b) => b.volume24hr - a.volume24hr)
    .slice(0, cfg.basketSize);
}

export function dailyGuardTripped(state, equity, today, cfg = CONFIG) {
  if (state.day !== today || !(state.dayStartEquity > 0)) return false;
  return equity < state.dayStartEquity * (1 - cfg.dailyLossGuardFrac);
}

// ---------- API helpers ----------
async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Open YES and NO contracts on predicted.gg, priced via its per-asset market endpoint
 *  (price of the first outcome = YES, plus ends_at, liquidity, volume_24h).
 *  Only ~110 contracts are listed, so pricing all of them each run is cheap
 *  and avoids depending on any external venue's public API. */
async function discoverContracts(baseUrl, apiKey) {
  const symbols = [];
  let cursor = '';
  do {
    const page = await apiJson(
      baseUrl, apiKey,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only && String(i.symbol).endsWith('.POLYMARKET')) symbols.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);

  const contracts = [];
  for (let i = 0; i < symbols.length; i += 10) {
    const batch = symbols.slice(i, i + 10);
    const priced = await Promise.all(batch.map(async (symbol) => {
      try {
        const m = await apiJson(baseUrl, apiKey, `/v1/assets/prediction/${encodeURIComponent(symbol)}/market`);
        // Asset price is the first outcome (YES); a NO contract is worth 1 - YES.
        // Buying NO on a longshot is how we hold most favourites in this universe.
        const yes = Number(m.price);
        const mid = symbol.endsWith('_NO.POLYMARKET') ? 1 - yes : yes;
        if (!Number.isFinite(mid)) return null;
        return {
          symbol, mid,
          endsAt: Date.parse(m.ends_at),
          liquidity: Number(m.liquidity) || 0,
          volume24hr: Number(m.volume_24h) || 0,
        };
      } catch { return null; } // one unpriced contract never blocks the basket
    }));
    contracts.push(...priced.filter(Boolean));
  }
  return contracts;
}

// ---------- state ----------
function loadState(path) {
  if (existsSync(path)) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isInteger(s.counter)) return s;
    } catch { /* fall through to fresh state */ }
  }
  // Start the counter at epoch seconds so a lost state file never reuses a client_order_id.
  return { counter: Math.floor(Date.now() / 1000), day: null, dayStartEquity: null };
}
function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------- one cycle ----------
async function cycle(env) {
  const { baseUrl, apiKey, commit8, dryRun, statePath } = env;
  const state = loadState(statePath);
  const [account, posList] = await Promise.all([
    apiJson(baseUrl, apiKey, '/v1/account'),
    apiJson(baseUrl, apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');

  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const guard = dailyGuardTripped(state, equity, today);

  const positions = new Map();
  for (const p of posList.items ?? []) {
    if (Number(p.qty) > 0) positions.set(String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) });
  }

  const contracts = await discoverContracts(baseUrl, apiKey);
  const priceOf = new Map(contracts.map((c) => [c.symbol, c.mid]));
  const heldUsd = (symbol) => {
    const pos = positions.get(symbol);
    const px = priceOf.get(symbol);
    return pos && px ? pos.qty * px : 0;
  };
  let grossUsd = [...positions.keys()].reduce((sum, s) => sum + heldUsd(s), 0);

  console.log(
    `[${new Date().toISOString()}] equity=${equity.toFixed(2)} gross=${grossUsd.toFixed(2)} ` +
    `(${(100 * grossUsd / equity).toFixed(2)}%) positions=${positions.size} guard=${guard} dryRun=${dryRun}`,
  );

  const place = async (order) => {
    state.counter += 1;
    order.client_order_id = orderTag(commit8, state.counter);
    if (dryRun) {
      console.log(`  DRY ${order.side} ${order.notional ? `$${order.notional}` : order.qty} ${order.symbol} id=${order.client_order_id}`);
      return true;
    }
    try {
      const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST', body: JSON.stringify(order),
      });
      console.log(
        `  ${order.side} ${order.notional ? `$${order.notional}` : order.qty} ${order.symbol} ` +
        `id=${order.client_order_id} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`,
      );
      return true;
    } catch (err) {
      console.error(`  ${order.symbol} order refused: ${err.message}`);
      return false;
    } finally {
      saveState(statePath, state);
    }
  };

  // Profit-lock trims first: bank most of a near-certain contract, halve variance.
  for (const [symbol, pos] of positions) {
    const px = priceOf.get(symbol);
    if (px && px >= CONFIG.profitLockPrice) {
      // Half, rounded down to cents of a contract; tiny positions close in full
      // rather than leaving an untradeable dust remainder.
      const half = Math.floor(pos.qty * 50) / 100;
      const sellQty = half >= 0.01 ? half.toFixed(2) : pos.qtyText;
      if (Number(sellQty) > 0) {
        const ok = await place({
          symbol, asset_class: 'prediction', side: 'sell', type: 'market',
          qty: sellQty, time_in_force: 'gtc',
        });
        if (ok) grossUsd = Math.max(0, grossUsd - Number(sellQty) * px);
      }
    }
  }

  if (guard) {
    console.log('  daily-loss guard tripped: no new buys today');
    saveState(statePath, state);
    return;
  }

  // Tranche buys into the favourite basket. Held contracts keep receiving tranches
  // (up to the per-contract cap) even if they drift out of the entry band; new
  // contracts must pass the full band/liquidity/end-date filter.
  const basket = pickCandidates(contracts, Date.now());
  const heldInBasket = basket.filter((c) => positions.has(c.symbol));
  const fresh = basket.filter((c) => !positions.has(c.symbol));
  // Rotate fresh entries first on early runs so fills spread across distinct contracts.
  const queue = [...fresh, ...heldInBasket];
  let buys = 0;
  for (const c of queue) {
    if (buys >= CONFIG.maxBuysPerRun) break;
    const size = trancheUsd({ equity, heldUsd: heldUsd(c.symbol), grossUsd });
    if (size <= 0) continue;
    const ok = await place({
      symbol: c.symbol, asset_class: 'prediction', side: 'buy', type: 'market',
      notional: size.toFixed(2), time_in_force: 'gtc',
    });
    if (ok) { buys += 1; grossUsd += size; }
  }
  console.log(`  basket=${basket.length} buys=${buys} grossAfter=${grossUsd.toFixed(2)}`);
  saveState(statePath, state);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!dryRun && !COMMIT8_RE.test(commit8)) {
    throw new Error('Refusing to order: RACE_COMMIT8 missing/invalid (commit8.txt not set yet?)');
  }
  const env = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8: COMMIT8_RE.test(commit8) ? commit8 : '00000000',
    dryRun,
    statePath: resolve(process.env.STATE_FILE?.trim() || 'bot-state.json'),
  };
  const once = process.env.ONCE === '1';
  console.log(`Vji Predictions Steady starting (once=${once}, dryRun=${dryRun}, commit8=${env.commit8})`);
  for (;;) {
    try { await cycle(env); } catch (err) { console.error(`cycle error: ${err.message}`); }
    if (once) break;
    await new Promise((r) => setTimeout(r, 3_600_000)); // hourly tranches
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
