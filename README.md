# ApeScan

**Check before you ape.** ApeScan is a multi-chain token risk scanner. Paste a token address, pick a network, enter how much you plan to buy, and get a plain-language report: rug-pull risk score, honeypot check, red flags, what-if scenarios (5x, 2x, dumps) and a price forecast range.

**Live app:** https://apescan.netlify.app

Built for the CoinGecko API track. All market data comes from CoinGecko's on-chain API (GeckoTerminal data).

## What it checks
- Rug-pull risk score (0-100) and an overall verdict
- Honeypot flag, pool liquidity, holder concentration, trust score, pool age
- Solana only: sell route (Jupiter), mint authority, freeze authority
- "If you had bought" past values over 24 hours, 7 days and 30 days
- "If you buy now" scenarios: 5x and 2x show the estimated cash-out after pool slippage; down 10%, 50% and 90% show the estimated loss
- 7-day and 30-day forecast range (zero-drift model fitted to recent hourly volatility)

## Networks
Solana, Ethereum, BNB Chain, Base, Arbitrum, Polygon, Avalanche, Optimism.

## Run it locally
Needs Node 18 or newer and a CoinGecko API key (a free Demo key works).

```bash
export COINGECKO_API_KEY=your_key_here
npm start
```

Then open http://localhost:3000.

## Deploy on Netlify
1. Push this repo to GitHub and import it in Netlify.
2. Add an environment variable `COINGECKO_API_KEY` with your key (Site configuration > Environment variables).
3. Deploy. The page is `index.html` and the API is the function in `netlify/functions/check.js`, routed at `/api/check` by `netlify.toml`.

If you use a paid CoinGecko plan, also set `COINGECKO_PLAN=analyst`.

## How it works
- `index.html` is the whole front end (no build step).
- `netlify/functions/check.js` is the back end: it fetches token, pool, price-history and token-info data from CoinGecko, runs the risk rules, the scenario maths and the forecast, and returns JSON.
- `server.js` is a tiny Node server that serves the page and the same function, for local use or other hosts.

## Disclaimer
Scenarios and forecasts are hypothetical estimates, not predictions or financial advice. Cash-out figures are rough and leave out fees and multi-pool routing. Crypto tokens can go to zero.
