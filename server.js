'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const MetaApi = require('metaapi.cloud-sdk').default;

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.METAAPI_TOKEN;
const ACCOUNT_IDS = (process.env.METAAPI_ACCOUNT_IDS || process.env.METAAPI_ACCOUNT_ID || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SIGNAL_SECRET = process.env.SIGNAL_SECRET || '';
const TG_TOKEN = process.env.TELEGRAM_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

if (!TOKEN || !ACCOUNT_IDS.length || !ADMIN_PASSWORD) {
  console.error('Missing env: METAAPI_TOKEN, METAAPI_ACCOUNT_IDS and ADMIN_PASSWORD are required.');
  process.exit(1);
}

// ---------- settings ----------
const DEFAULTS = {
  enabled: false, symbol: 'EURUSD', timeframe: '1h',
  fast: 20, slow: 50, rsiPeriod: 14, rsiBuyBelow: 70, rsiSellAbove: 30,
  lot: 0.01, slPoints: 300, tpPoints: 600, maxSpread: 30, maxTrades: 3, maxDailyLossPct: 5,
  closeOnOpposite: true, manageAll: false,
  breakEven: true, beTrigger: 200, beOffset: 20,
  trailing: true, trailStart: 300, trailDist: 200, trailStep: 50
};
const TF_MS = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
let settings = {};
try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (e) { settings = {}; }
for (const id of ACCOUNT_IDS) settings[id] = { ...DEFAULTS, ...(settings[id] || {}) };
function saveSettings() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); }
  catch (e) { console.error('Could not save settings:', e.message); }
}
function sanitize(input) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    if (!(k in input)) continue;
    const d = DEFAULTS[k], v = input[k];
    if (typeof d === 'boolean') out[k] = v === true || v === 'true';
    else if (typeof d === 'number') { const n = Number(v); if (Number.isFinite(n) && n >= 0) out[k] = n; }
    else if (k === 'timeframe') { if (TF_MS[v]) out[k] = v; }
    else out[k] = String(v).trim().slice(0, 20);
  }
  return out;
}

// ---------- MetaApi connections ----------
const api = new MetaApi(TOKEN);
const accts = {};
for (const id of ACCOUNT_IDS) accts[id] = { id, ready: false, error: 'connecting...', logs: [], lastBar: {}, specs: {}, modFail: new Map(), busy: false };

async function tg(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text: 'ADEZ Bot: ' + text })
    });
  } catch (e) { /* ignore */ }
}
function log(id, msg, notify = true) {
  const st = accts[id];
  st.logs.unshift({ t: new Date().toISOString(), m: msg });
  st.logs.length = Math.min(st.logs.length, 100);
  console.log(`[${id.slice(0, 6)}] ${msg}`);
  if (notify) tg(`${st.name || id.slice(0, 6)}: ${msg}`);
}

async function connect(id) {
  const st = accts[id];
  try {
    const account = await api.metatraderAccountApi.getAccount(id);
    st.name = account.name; st.platform = 'MT' + account.version;
    if (account.state !== 'DEPLOYED') await account.deploy();
    await account.waitConnected();
    const conn = account.getRPCConnection();
    await conn.connect();
    await conn.waitSynchronized();
    st.account = account; st.conn = conn; st.ready = true; st.error = null;
    log(id, `Connected (${st.platform})`);
  } catch (e) {
    st.ready = false; st.error = e.message;
    console.error('connect failed', id, e.message);
    setTimeout(() => connect(id), 30000);
  }
}

async function spec(id, symbol) {
  const st = accts[id];
  if (st.specs[symbol]) return st.specs[symbol];
  const s = await st.conn.getSymbolSpecification(symbol);
  const r = {
    digits: s.digits, point: Math.pow(10, -s.digits),
    step: s.volumeStep || 0.01, min: s.minVolume || 0.01, max: s.maxVolume || 100
  };
  st.specs[symbol] = r;
  return r;
}
const rnd = (x, d) => Number(x.toFixed(d));
function normLot(sp, lot) {
  lot = Math.floor(lot / sp.step + 1e-9) * sp.step;
  return rnd(Math.max(sp.min, Math.min(sp.max, lot)), 3);
}
const isMine = p => (p.comment || '').startsWith('ADEZ');
const isBuy = p => p.type === 'POSITION_TYPE_BUY';

function rollDay(st, info) {
  const key = new Date().toISOString().slice(0, 10);
  if (st.dayKey !== key) {
    if (st.dayKey) log(st.id, `New day. Balance ${info.balance.toFixed(2)}, Equity ${info.equity.toFixed(2)}`);
    st.dayKey = key; st.dayStartEquity = info.equity;
  }
}

async function riskCheck(id, symbol) {
  const st = accts[id], s = settings[id];
  const info = await st.conn.getAccountInformation();
  rollDay(st, info);
  if (s.maxDailyLossPct > 0 && st.dayStartEquity > 0 &&
      (st.dayStartEquity - info.equity) / st.dayStartEquity * 100 >= s.maxDailyLossPct) return 'daily loss limit reached';
  const sp = await spec(id, symbol);
  const price = await st.conn.getSymbolPrice(symbol);
  if (s.maxSpread > 0 && (price.ask - price.bid) / sp.point > s.maxSpread) return 'spread too high';
  const pos = await st.conn.getPositions();
  if (pos.filter(isMine).length >= s.maxTrades) return 'max open trades reached';
  return null;
}

async function openTrade(id, { symbol, side, lot, sl, tp }) {
  const st = accts[id], s = settings[id];
  if (!st.ready) throw new Error('Account not connected yet');
  const sp = await spec(id, symbol);
  const price = await st.conn.getSymbolPrice(symbol);
  const buy = side === 'BUY';
  const p = buy ? price.ask : price.bid;
  if (!sl && s.slPoints > 0) sl = buy ? p - s.slPoints * sp.point : p + s.slPoints * sp.point;
  if (!tp && s.tpPoints > 0) tp = buy ? p + s.tpPoints * sp.point : p - s.tpPoints * sp.point;
  sl = sl ? rnd(sl, sp.digits) : undefined;
  tp = tp ? rnd(tp, sp.digits) : undefined;
  lot = normLot(sp, lot || s.lot);
  const opts = { comment: 'ADEZ' };
  const res = buy
    ? await st.conn.createMarketBuyOrder(symbol, lot, sl, tp, opts)
    : await st.conn.createMarketSellOrder(symbol, lot, sl, tp, opts);
  log(id, `Opened ${side} ${symbol} ${lot} lots @ ${p} (${res.stringCode || 'ok'})`);
  return res;
}

async function closeMine(id, symbol, side) {
  const st = accts[id];
  const pos = await st.conn.getPositions();
  for (const p of pos) {
    if (!isMine(p) || p.symbol !== symbol) continue;
    if (side === 'BUY' && !isBuy(p)) continue;
    if (side === 'SELL' && isBuy(p)) continue;
    try {
      await st.conn.closePosition(p.id);
      log(id, `Closed ${p.symbol} ${p.volume} lots, P/L ${(p.profit || 0).toFixed(2)}`);
    } catch (e) { log(id, `Close failed ${p.symbol}: ${e.message}`, false); }
  }
}

// ---------- indicators ----------
function ema(v, period) {
  const k = 2 / (period + 1); let e = v[0]; const out = [e];
  for (let i = 1; i < v.length; i++) { e = v[i] * k + e * (1 - k); out.push(e); }
  return out;
}
function rsiLast(c, p) {
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + (d > 0 ? d : 0)) / p;
    l = (l * (p - 1) + (d < 0 ? -d : 0)) / p;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

// ---------- strategy loop ----------
async function runStrategy(id) {
  const st = accts[id], s = settings[id];
  if (!st.ready || !s.enabled) return;
  const candles = await st.account.getHistoricalCandles(s.symbol, s.timeframe, new Date(), 300);
  if (!candles || candles.length < s.slow + 5) return;
  candles.sort((a, b) => new Date(a.time) - new Date(b.time));
  const tfMs = TF_MS[s.timeframe];
  let closed = candles;
  const lastT = new Date(candles[candles.length - 1].time).getTime();
  if (lastT + tfMs > Date.now()) closed = candles.slice(0, -1);   // drop forming candle
  if (closed.length < s.slow + 5) return;

  const barKey = s.symbol + s.timeframe;
  const barTime = new Date(closed[closed.length - 1].time).getTime();
  if (st.lastBar[barKey] === undefined) { st.lastBar[barKey] = barTime; return; }  // wait for next new bar
  if (st.lastBar[barKey] === barTime) return;
  st.lastBar[barKey] = barTime;

  const closes = closed.map(c => c.close);
  const f = ema(closes, s.fast), sl = ema(closes, s.slow);
  const n = closes.length - 1;
  const up = f[n - 1] <= sl[n - 1] && f[n] > sl[n];
  const dn = f[n - 1] >= sl[n - 1] && f[n] < sl[n];
  const rsi = rsiLast(closes, s.rsiPeriod);
  if (!up && !dn) return;

  if (s.closeOnOpposite) await closeMine(id, s.symbol, up ? 'SELL' : 'BUY');
  const why = await riskCheck(id, s.symbol);
  if (why) { log(id, `Signal ${up ? 'BUY' : 'SELL'} ${s.symbol} skipped: ${why}`, false); return; }
  if (up && rsi < s.rsiBuyBelow) await openTrade(id, { symbol: s.symbol, side: 'BUY' });
  else if (dn && rsi > s.rsiSellAbove) await openTrade(id, { symbol: s.symbol, side: 'SELL' });
  else log(id, `Cross on ${s.symbol} filtered by RSI ${rsi.toFixed(1)}`, false);
}

// ---------- break-even / trailing ----------
async function manage(id) {
  const st = accts[id], s = settings[id];
  if (!st.ready || (!s.breakEven && !s.trailing)) return;
  const positions = await st.conn.getPositions();
  for (const p of positions) {
    if (!s.manageAll && !isMine(p)) continue;
    const sp = await spec(id, p.symbol);
    const buy = isBuy(p), op = p.openPrice, cur = p.currentPrice, sl = p.stopLoss || 0;
    const prof = (buy ? cur - op : op - cur) / sp.point;
    const better = (a, b) => (buy ? a > b : a < b);
    let ns = sl;
    if (s.breakEven && prof >= s.beTrigger) {
      const be = buy ? op + s.beOffset * sp.point : op - s.beOffset * sp.point;
      if (!sl || better(be, ns)) ns = be;
    }
    if (s.trailing && prof >= s.trailStart) {
      const t = buy ? cur - s.trailDist * sp.point : cur + s.trailDist * sp.point;
      if (!sl || better(t, ns)) ns = t;
    }
    ns = rnd(ns, sp.digits);
    if (ns === sl || ns === 0) continue;
    if (sl && !(better(ns, sl) && Math.abs(ns - sl) >= s.trailStep * sp.point)) continue;
    const key = p.id + ':' + ns, now = Date.now();
    if (st.modFail.has(key) && now - st.modFail.get(key) < 300000) continue;
    try { await st.conn.modifyPosition(p.id, ns, p.takeProfit || undefined); }
    catch (e) { st.modFail.set(key, now); }
  }
}

function loop(fn, ms) {
  setInterval(async () => {
    for (const id of ACCOUNT_IDS) {
      const st = accts[id];
      if (st.busy || !st.ready) continue;
      st.busy = true;
      try { await fn(id); } catch (e) { console.error(fn.name, id.slice(0, 6), e.message); }
      st.busy = false;
    }
  }, ms);
}

// ---------- web server ----------
const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const sessions = new Map();
const attempts = new Map();

app.post('/api/login', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.ip;
  const a = attempts.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 900000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 10) return res.status(429).json({ error: 'Too many attempts, try later' });
  if (!safeEq(req.body.password || '', ADMIN_PASSWORD)) {
    a.n++; attempts.set(ip, a);
    return res.status(401).json({ error: 'Wrong password' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + 7 * 86400e3);
  res.json({ token });
});

function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  const exp = sessions.get(t);
  if (!exp || exp < Date.now()) return res.status(401).json({ error: 'Not logged in' });
  next();
}
function pickAccount(req, res, next) {
  const id = (req.body && req.body.account) || req.query.account || ACCOUNT_IDS[0];
  if (!accts[id]) return res.status(400).json({ error: 'Unknown account' });
  req.id = id; next();
}
const wrap = fn => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: e.message }); }
};

app.get('/api/state', auth, pickAccount, wrap(async req => {
  const st = accts[req.id];
  const out = {
    accounts: ACCOUNT_IDS.map(i => ({ id: i, name: accts[i].name || i.slice(0, 8), platform: accts[i].platform, ready: accts[i].ready })),
    account: req.id, ready: st.ready, error: st.error, settings: settings[req.id], logs: st.logs.slice(0, 30)
  };
  if (st.ready) {
    const [info, positions] = await Promise.all([st.conn.getAccountInformation(), st.conn.getPositions()]);
    out.info = {
      balance: info.balance, equity: info.equity, margin: info.margin, freeMargin: info.freeMargin,
      currency: info.currency, leverage: info.leverage, broker: info.broker, server: info.server
    };
    out.dayStartEquity = st.dayStartEquity || null;
    out.positions = positions.map(p => ({
      id: p.id, symbol: p.symbol, side: isBuy(p) ? 'BUY' : 'SELL', volume: p.volume, open: p.openPrice,
      price: p.currentPrice, sl: p.stopLoss || 0, tp: p.takeProfit || 0, profit: p.profit || 0, bot: isMine(p)
    }));
  }
  return out;
}));

app.post('/api/order', auth, pickAccount, wrap(async req => {
  const { symbol, side, lot, sl, tp } = req.body;
  if (!symbol || !['BUY', 'SELL'].includes(side)) throw new Error('symbol and side required');
  await openTrade(req.id, { symbol: String(symbol).trim(), side, lot: Number(lot) || 0, sl: Number(sl) || 0, tp: Number(tp) || 0 });
  return { ok: true };
}));

app.post('/api/close', auth, pickAccount, wrap(async req => {
  await accts[req.id].conn.closePosition(String(req.body.positionId));
  log(req.id, `Closed position ${req.body.positionId} (manual)`);
  return { ok: true };
}));

app.post('/api/closeall', auth, pickAccount, wrap(async req => {
  const st = accts[req.id];
  const pos = await st.conn.getPositions();
  for (const p of pos) { try { await st.conn.closePosition(p.id); } catch (e) { /* continue */ } }
  log(req.id, `Close all requested (${pos.length} positions)`);
  return { ok: true };
}));

app.post('/api/settings', auth, pickAccount, wrap(async req => {
  settings[req.id] = { ...settings[req.id], ...sanitize(req.body.settings || {}) };
  accts[req.id].lastBar = {};
  saveSettings();
  log(req.id, settings[req.id].enabled ? 'Bot ON' : 'Bot OFF (settings saved)', false);
  return { ok: true, settings: settings[req.id] };
}));

// Webhook: POST /api/signal  { "secret":"...", "action":"BUY|SELL|CLOSE", "symbol":"EURUSD", "lot":0.1, "sl":0, "tp":0, "account":"optional" }
app.post('/api/signal', pickAccount, wrap(async req => {
  const sec = req.headers['x-signal-secret'] || req.body.secret || '';
  if (!SIGNAL_SECRET || !safeEq(sec, SIGNAL_SECRET)) throw new Error('Bad secret');
  const act = String(req.body.action || '').toUpperCase();
  const symbol = String(req.body.symbol || '').trim();
  if (!symbol) throw new Error('symbol required');
  if (act === 'CLOSE') { await closeMine(req.id, symbol, null); return { ok: true }; }
  if (!['BUY', 'SELL'].includes(act)) throw new Error('action must be BUY, SELL or CLOSE');
  const why = await riskCheck(req.id, symbol);
  if (why) { log(req.id, `Webhook ${act} ${symbol} blocked: ${why}`); throw new Error(why); }
  await openTrade(req.id, { symbol, side: act, lot: Number(req.body.lot) || 0, sl: Number(req.body.sl) || 0, tp: Number(req.body.tp) || 0 });
  return { ok: true };
}));

app.get('/api/health', (req, res) => res.json({ ok: true }));

process.on('unhandledRejection', e => console.error('unhandled', e && e.message));
app.listen(PORT, () => console.log('ADEZ MT web running on port', PORT));
ACCOUNT_IDS.forEach(connect);
loop(manage, 5000);
loop(runStrategy, 20000);

// ---------- keep alive ----------
// Pings this site's own public URL so free hosts (Render, etc.) don't put it to sleep.
// Uses KEEP_ALIVE_URL, or Render's RENDER_EXTERNAL_URL automatically. Set KEEP_ALIVE=off to disable.
const KEEP_URL = (process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const KEEP_MIN = Math.max(1, Number(process.env.KEEP_ALIVE_MINUTES) || 10);
if (KEEP_URL && process.env.KEEP_ALIVE !== 'off') {
  const ping = async () => {
    try { const r = await fetch(KEEP_URL + '/api/health'); console.log('keep-alive', r.status); }
    catch (e) { console.error('keep-alive failed:', e.message); }
  };
  setInterval(ping, KEEP_MIN * 60e3);
  setTimeout(ping, 30e3);
  console.log(`Keep-alive on: ${KEEP_URL} every ${KEEP_MIN} min`);
}
