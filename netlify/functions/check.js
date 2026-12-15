// ApeScan Netlify Function: one self-contained file (no other files needed).
const F = (() => {
// Pure functions for risk flags, past values, cash-out and forecasts.
// No I/O here, so every piece can be unit tested.

const DAY = 86400;
const Z90 = 1.2815515655446004; // standard normal 90th percentile

// Standard normal CDF via Abramowitz & Stegun 7.1.26 (abs. error < 1.5e-7).
function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

function stdev(values) {
  const n = values.length;
  if (n < 2) return null;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
  return Math.sqrt(variance);
}

// candles: [timestamp, open, high, low, close, volume]. Returns the close at or before `targetTs`, or null.
// Candles may be in any order.
function closeAtOrBefore(candles, targetTs) {
  let best = null;
  for (const c of candles) {
    if (c[0] <= targetTs && (!best || c[0] > best[0])) best = c;
  }
  return best && best[4] ? best : null;
}

// Value of `amount` bought at a past price, valued at today's price.
function pastValue(candles, amount, price, now, days) {
  const c = closeAtOrBefore(candles, now - days * DAY);
  if (!c) return { value: null, change: null, entryPrice: null };
  const value = (amount / c[4]) * price;
  return { value, change: value - amount, entryPrice: c[4] };
}

// Rough cash-out when selling `paper` USD worth into a constant-product pool with `liquidity` USD total.
// Assumes half the pool is the cash side. A rough estimate, not a quote.
// `multiplier` is how much the price moved (5 = 5x, 0.1 = down 90%). When the price moves, the pool's cash
// side moves with it (cash * sqrt(multiplier) in a constant-product pool), so a pump gives a deeper pool and
// a dump gives a shallower one. Without a multiplier (1) it behaves as a plain sell at today's depth.
function cashOutEstimate(paper, liquidity, multiplier = 1) {
  if (!liquidity || !(multiplier > 0)) return null;
  const cash = liquidity / 2;
  // Tokens are worth `paper` after the move. Selling them into the moved pool returns:
  // paper * cash / (cash + paper / sqrt(multiplier))
  return (paper * cash) / (cash + paper / Math.sqrt(multiplier));
}

// Hourly log-return volatility from ascending closes.
function hourlyVolatility(closesAsc) {
  const rets = [];
  for (let i = 1; i < closesAsc.length; i++) {
    if (closesAsc[i] > 0 && closesAsc[i - 1] > 0) rets.push(Math.log(closesAsc[i] / closesAsc[i - 1]));
  }
  return stdev(rets);
}

// Forecast the value of a position over horizons, using a zero-drift lognormal model
// fitted to recent hourly volatility. Median is today's price; 10th and 90th percentiles
// give the range. Fat tails are NOT modelled, so extreme moves are understated.
function forecastPosition(price, amount, sigmaHourly, horizons, minHours = 0) {
  return horizons.map(({ label, days }) => {
    const hours = days * 24;
    if (!sigmaHourly || hours < minHours) return { label, days, value: null };
    const sigmaT = sigmaHourly * Math.sqrt(hours);
    const valueAt = (z) => amount * Math.exp(z * sigmaT); // position value at quantile z
    const p10 = valueAt(-Z90);
    const p50 = amount;
    const p90 = valueAt(Z90);
    // Chance (under the model) that the position is worth at least 2x or at most 50%.
    const chanceDouble = 1 - normCdf(Math.log(2) / sigmaT);
    const chanceHalfOrLess = normCdf(Math.log(0.5) / sigmaT);
    return {
      label, days,
      p10, p50, p90,
      rewardP10: p10 - amount,
      rewardP50: 0,
      rewardP90: p90 - amount,
      chanceDouble,
      chanceHalfOrLess,
    };
  });
}

function verdict(flags, unknown) {
  if (flags.length >= 2) return 'High risk';
  if (flags.length === 1) return 'Be careful';
  if (unknown.length) return 'Not enough data';
  return 'No major red flags found';
}

// The overall verdict can never be softer than the honeypot or rug-pull result.
const VERDICT_ORDER = ['No major red flags found', 'Not enough data', 'Be careful', 'High risk'];
function finalVerdict(verdict, rug) {
  const floor = rug.honeypot === 'flagged' || rug.level === 'Extreme' ? 'High risk' : rug.level === 'High' ? 'Be careful' : null;
  if (!floor) return verdict;
  return VERDICT_ORDER.indexOf(verdict) >= VERDICT_ORDER.indexOf(floor) ? verdict : floor;
}

// Pick at most n evenly spaced points, always keeping the last one.
function downsample(arr, n) {
  if (arr.length <= n) return arr.slice();
  const out = [];
  for (let i = 0; i < n - 1; i++) out.push(arr[Math.round((i * (arr.length - 1)) / (n - 1))]);
  out.push(arr[arr.length - 1]);
  return out;
}

// Honeypot status from the data provider's flag. Only an explicit "no/false" counts as clear.
function honeypotStatus(v) {
  if (v === true || v === 'yes') return 'flagged';
  if (v === false || v === 'no') return 'clear';
  return 'unknown';
}

// Rule-based rug-pull risk score (0-100). Each signal is 'bad', 'ok' or 'unknown'.
// This is a checklist of known warning signs, not a prediction that a rug will happen.
function rugRisk({ sellRoute, mintAuthority, freezeAuthority, honeypot, top10, liquidity, gtScore, poolAgeHours, solana = true }) {
  const unk = (v) => v === null || v === undefined || v === 'unknown' || (typeof v === 'number' && isNaN(v));
  const signals = [];
  const add = (key, name, value, points, badText, okText) => {
    if (unk(value)) return signals.push({ key, name, status: 'unknown', points: 0, text: 'Could not be checked.' });
    signals.push(points > 0
      ? { key, name, status: 'bad', points, text: badText }
      : { key, name, status: 'ok', points: 0, text: okText });
  };
  const hp = sellRoute === 'none' ? 'flagged' : honeypotStatus(honeypot);
  add('honeypot', 'Honeypot', hp === 'unknown' ? null : hp, hp === 'flagged' ? 100 : 0,
    'Flagged as a honeypot. You may not be able to sell.', 'Not flagged as a honeypot.');
  // Sell route (Jupiter), mint authority and freeze authority only exist on Solana, so other chains skip them.
  if (solana) {
    add('sell', 'Sell route', sellRoute === 'ok' || sellRoute === 'none' ? sellRoute : null, sellRoute === 'none' ? 100 : 0,
      'No route was found to sell this token for SOL. You may not be able to sell it.', 'A sell route to SOL exists, so selling looks possible.');
    add('mint', 'Mint authority', mintAuthority, mintAuthority === 'yes' ? 25 : 0,
      'The creator can still create more tokens and dilute you.', 'Creator cannot mint more tokens.');
    add('freeze', 'Freeze authority', freezeAuthority, freezeAuthority === 'yes' ? 20 : 0,
      'The creator can freeze your tokens.', 'Creator cannot freeze tokens.');
  }
  add('holders', 'Holder spread', top10, top10 > 60 ? 25 : top10 > 40 ? 15 : 0,
    `Top 10 holders own ${Number(top10).toFixed(1)}% of supply, so a few wallets can crash the price.`,
    `Top 10 holders own ${Number(top10).toFixed(1)}% of supply.`);
  add('liquidity', 'Liquidity', liquidity, liquidity < 10000 ? 25 : liquidity < 50000 ? 15 : 0,
    `Only $${Math.round(liquidity).toLocaleString('en-US')} in the main pool, so it is easy to drain.`,
    `$${Math.round(liquidity).toLocaleString('en-US')} in the main pool.`);
  add('gt', 'Trust score', gtScore, gtScore < 30 ? 15 : gtScore < 50 ? 10 : 0,
    `Low GeckoTerminal trust score (${Number(gtScore).toFixed(0)}/100).`, `GeckoTerminal trust score ${Number(gtScore).toFixed(0)}/100.`);
  add('age', 'Pool age', poolAgeHours, poolAgeHours < 24 ? 25 : poolAgeHours < 168 ? 15 : 0,
    'The pool is very new. Most rugs happen in the first days.', 'The pool is more than a week old.');

  const score = Math.min(100, signals.reduce((s, x) => s + x.points, 0));
  const unknownCount = signals.filter((x) => x.status === 'unknown').length;
  const anyBad = signals.some((x) => x.status === 'bad');
  let level = score >= 75 ? 'Extreme' : score >= 50 ? 'High' : score >= 25 ? 'Medium' : 'Low';
  if (!anyBad && unknownCount >= 3) level = 'Unknown';
  return { score, level, signals, unknownCount, partial: unknownCount >= 3, honeypot: hp };
}

return {
  DAY, normCdf, stdev, closeAtOrBefore, pastValue, cashOutEstimate,
  hourlyVolatility, forecastPosition, verdict, finalVerdict, downsample, honeypotStatus, rugRisk,
};

})();

// Shared by the local server and the Netlify function. Node 18+, no dependencies.

const KEY = process.env.COINGECKO_API_KEY || ''; // set COINGECKO_API_KEY in Netlify > Site configuration > Environment variables
const PRO = (process.env.COINGECKO_PLAN || 'demo') === 'analyst';
const BASE = PRO ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
// Supported networks (GeckoTerminal / CoinGecko on-chain network ids).
const CHAINS = {
  solana: { label: 'Solana', evm: false },
  eth: { label: 'Ethereum', evm: true },
  bsc: { label: 'BNB Chain', evm: true },
  base: { label: 'Base', evm: true },
  arbitrum: { label: 'Arbitrum', evm: true },
  polygon_pos: { label: 'Polygon', evm: true },
  avax: { label: 'Avalanche', evm: true },
  optimism: { label: 'Optimism', evm: true },
};
const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDR = /^0x[a-fA-F0-9]{40}$/;
const HOURLY_LIMIT = 1000; // about 41 days of hourly candles
const MIN_FORECAST_CANDLES = 48; // need at least 2 days of hourly closes for a volatility estimate
// Horizons are in days; past lookbacks are the same as the forecast horizons.
const HORIZONS = [{ label: '24 hours', days: 1 }, { label: '7 days', days: 7 }, { label: '30 days', days: 30 }];

async function cgBase(url, chainLabel = 'this network') {
  if (!KEY) throw new Error('The server is missing COINGECKO_API_KEY.');
  const r = await fetch(BASE + url, {
    headers: { [PRO ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: KEY || '' },
  });
  if (!r.ok) throw new Error(r.status === 404 ? `Token not found on ${chainLabel}.` : `CoinGecko returned error ${r.status}.`);
  return r.json();
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

const SOL = 'So11111111111111111111111111111111111111112';
// Asks Jupiter whether the token can be sold for SOL. Only an explicit "no route" answer counts as bad.
async function sellCheck(mint, decimals, price, amount) {
  const units = Math.floor((amount / price) * 10 ** decimals);
  if (!Number.isFinite(units) || units < 1) return 'unknown';
  try {
    const r = await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${mint}&outputMint=${SOL}&amount=${BigInt(units)}&slippageBps=500`, { signal: AbortSignal.timeout(4000) });
    const b = await r.json().catch(() => ({}));
    if (r.ok && Number(b.outAmount) > 0) return 'ok';
    if (r.status === 400 && /route|tradable/i.test(`${b.errorCode || ''} ${b.error || ''}`)) return 'none';
  } catch {}
  return 'unknown';
}

const cache = new Map(); // protects the free API quota: same check within 3 minutes is reused
async function analyseCached(network, address, amount) {
  const k = network + '|' + address + '|' + amount, hit = cache.get(k);
  if (hit && Date.now() - hit.t < 180000) return hit.v;
  const v = await analyse(network, address, amount);
  cache.set(k, { t: Date.now(), v });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return v;
}

async function analyse(network, address, amount) {
  const chain = CHAINS[network];
  const NET = `/onchain/networks/${network}`;
  const cg = (url) => cgBase(url, chain.label);
  const token = await cg(`${NET}/tokens/${address}?include=top_pools`);
  const pool = (token.included || []).find((x) => x.type === 'pool');
  if (!pool) throw new Error('No trading pool found for this token.');
  const poolAddr = pool.attributes.address;
  const [sellRoute, info, ohlcv] = await Promise.all([
    chain.evm ? Promise.resolve('unknown') : sellCheck(address, num(token.data.attributes.decimals), num(token.data.attributes.price_usd), amount),
    cg(`${NET}/tokens/${address}/info`),
    cg(`${NET}/pools/${poolAddr}/ohlcv/hour?limit=${HOURLY_LIMIT}&currency=usd&token=${address}`),
  ]);
  const t = token.data.attributes;
  const i = info.data.attributes;
  const price = num(t.price_usd);
  if (!price) throw new Error('No current price for this token.');

  const candles = ohlcv.data.attributes.ohlcv_list; // [ts, open, high, low, close, volume]
  const now = Math.floor(Date.now() / 1000);
  const oldest = candles.length ? Math.min(...candles.map((c) => c[0])) : null;

  const past = HORIZONS.map(({ label, days }) => {
    const r = F.pastValue(candles, amount, price, now, days);
    const reason = r.value === null
      ? (oldest === null || oldest > now - days * F.DAY ? 'Pool is younger than this period.' : 'No candle close for this time.')
      : null;
    return { label, value: r.value, change: r.change, reason };
  });

  const liquidity = num(pool.attributes.reserve_in_usd);
  const scenarios = [['5x', 5], ['2x', 2], ['Down 10%', 0.9], ['Down 50%', 0.5], ['Down 90%', 0.1]].map(([label, m]) => {
    const estimate = F.cashOutEstimate(amount * m, liquidity, m);
    // On the way down it is a loss, not a cash-out: how much of your money you lose.
    return { label, paper: amount * m, estimate, loss: m < 1 ? amount * (1 - m) : null };
  });

  // Forecast: zero-drift lognormal model fitted to recent hourly volatility.
  const closesAsc = candles.slice().sort((a, b) => a[0] - b[0]).map((c) => c[4]);
  const sigmaHourly = closesAsc.length >= MIN_FORECAST_CANDLES ? F.hourlyVolatility(closesAsc) : null;
  const forecast = {
    sigmaHourly,
    horizons: sigmaHourly
      ? F.forecastPosition(price, amount, sigmaHourly, [{ label: '7 days', days: 7 }, { label: '30 days', days: 30 }])
      : null,
    candlesUsed: closesAsc.length,
    note: sigmaHourly
      ? 'Zero-drift model fitted to recent hourly volatility. Real tokens have fat tails, so extreme moves are more likely than shown.'
      : `Not enough price history (need ${MIN_FORECAST_CANDLES} hourly candles, have ${closesAsc.length}).`,
  };

  const top10 = num(i.holders?.distribution_percentage?.top_10);
  const score = num(i.gt_score);
  const flags = [];
  const unknown = [];
  const check = (value, name, bad, text) => {
    if (value === null || value === undefined || value === 'unknown') unknown.push(name);
    else if (bad) flags.push(text);
  };
  if (!chain.evm) {
    check(i.mint_authority, 'mint authority', i.mint_authority === 'yes', 'The creator can still mint more tokens.');
    check(i.freeze_authority, 'freeze authority', i.freeze_authority === 'yes', 'Your tokens can be frozen.');
  }
  check(i.is_honeypot, 'honeypot test', i.is_honeypot === true || i.is_honeypot === 'yes', 'Flagged as a honeypot: you may not be able to sell.');
  check(top10, 'holder spread', top10 > 40, `Top 10 holders own ${top10?.toFixed(1)}% of supply.`);
  check(liquidity, 'liquidity', liquidity < 50000, `Thin liquidity: $${Math.round(liquidity).toLocaleString('en-US')} in the main pool.`);
  check(score, 'GT score', score < 50, `Low GeckoTerminal trust score: ${score?.toFixed(0)}/100.`);

  const createdMs = Date.parse(pool.attributes.pool_created_at);
  const poolAgeHours = isNaN(createdMs) ? null : (Date.now() - createdMs) / 3.6e6;
  const rug = F.rugRisk({
    sellRoute,    mintAuthority: i.mint_authority, freezeAuthority: i.freeze_authority, honeypot: i.is_honeypot,
    top10, liquidity, gtScore: score, poolAgeHours, solana: !chain.evm,
  });

  return {
    rug, honeypot: rug.honeypot, sell: sellRoute, address, network, networkLabel: chain.label,
    chart: F.downsample(candles.slice().sort((a, b) => a[0] - b[0]).slice(-720).map((c) => [c[0], c[4]]), 120),
    name: t.name, symbol: t.symbol, price, liquidity, amount,
    verdict: F.finalVerdict(F.verdict(flags, unknown), rug), flags, unknown, past, scenarios, forecast,
    source: `https://www.geckoterminal.com/${network}/pools/${poolAddr}`,
    checkedAt: new Date().toISOString(),
  };
}

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  const address = q.address || '';
  const amount = Number(q.amount);
  const network = q.network || 'solana';
  try {
    const chain = CHAINS[network];
    if (!chain) throw new Error('That network is not supported.');
    if (!(chain.evm ? EVM_ADDR : SOLANA_ADDR).test(address)) {
      throw new Error(chain.evm ? `Enter a valid ${chain.label} token address (starts with 0x).` : 'Enter a valid Solana token address.');
    }
    if (!(amount > 0 && amount <= 1e9)) throw new Error('Enter an amount above 0.');
    return json(200, await analyseCached(network, address, amount));
  } catch (e) {
    return json(400, { error: e.message });
  }
};
