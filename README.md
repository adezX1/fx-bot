# ADEZ MT Bot (web)

Website to manage and automate MT4 and MT5 accounts (any broker). Works in any browser on PC and Android, and can be installed to the home screen.

## 1. MetaApi (the bridge to your broker)
1. Create an account at https://metaapi.cloud and copy your API token.
2. Add your MT4/MT5 account (broker server name, login, investor/trading password). Copy the Account ID.
   Use a DEMO account first.

## 2. Run locally
```
npm install
cp .env.example .env     # then fill it in
export $(grep -v '^#' .env | xargs) && npm start
```
Open http://localhost:3000

## 3. Deploy (Render, Railway, any Node host)
- Build command: `npm install`  Start command: `npm start`
- Add the environment variables from `.env.example`
- Open the https URL on your PC or phone. On Android Chrome: menu > Install app.
- If your host sleeps on a free plan, the auto bot pauses; use a paid always-on plan for live trading.
- Add a persistent disk for DATA_DIR if you want settings to survive redeploys.

## Webhook (TradingView / Telegram bot)
POST /api/signal with header `x-signal-secret: <SIGNAL_SECRET>`
```
{"action":"BUY","symbol":"EURUSD","lot":0.1,"sl":0,"tp":0}
{"action":"CLOSE","symbol":"EURUSD"}
```
Symbol names must match your broker exactly (e.g. EURUSDm).

## Risk
No bot guarantees profit. The default EMA/RSI strategy is only a template. Always test on demo first.

## Keep alive
Free hosts sleep after ~15 min without visitors, which pauses the auto bot.
- The server pings itself every 10 min. On Render it uses RENDER_EXTERNAL_URL automatically; elsewhere set KEEP_ALIVE_URL to your site's https address.
- For extra safety, also add a free monitor (UptimeRobot or cron-job.org) hitting https://YOUR-SITE/api/health every 5 min. A self-ping alone can fail if the host already put the site to sleep.
- Free plans have monthly hour limits, so for live trading use an always-on paid plan.
