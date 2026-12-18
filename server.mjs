import http from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { agentConfigured, researchAgent } from './agent.mjs';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const tickers = ['SPY', 'QQQ', 'DIA', 'IWM', 'XLV', 'XLP'];
const defaults = { strategy: 'momentum', exposure: 40, cap: 20, slots: 3, lookback: 20, trendFilter: true, enabled: true };
const demo = process.env.PAPER_DEMO === '1';
const dataDir = resolve(process.env.PAPER_DATA_DIR || (demo ? 'paper-demo-data' : 'paper-data'));
const statePath = resolve(dataDir, 'account.json');
const port = Number(process.env.PORT || 8787);
const key = process.env.TWELVE_DATA_API_KEY;
const hosted = process.env.RENDER === 'true';
const hostedUrl = hosted ? new URL(process.env.RENDER_EXTERNAL_URL) : null;
const password = process.env.MARKET_LAB_PASSWORD;
if (hosted && (!password || password.length < 16 || hostedUrl.protocol !== 'https:' || !process.env.PAPER_DATA_DIR)) {
  throw new Error('Render requires HTTPS, MARKET_LAB_PASSWORD of at least 16 characters, and PAPER_DATA_DIR.');
}
const digest = value => createHash('sha256').update(value).digest();
const auth = hosted ? digest('Basic ' + Buffer.from('marketlab:' + password).toString('base64')) : null;
const sessionSeconds = 7 * 86400;
const signSession = expiry => createHmac('sha256', password).update('marketlab-session:' + expiry).digest('hex');
function hasSession(req) {
  const value = (req.headers.cookie || '').match(/(?:^|;\s*)__Host-marketlab=(\d+)\.([0-9a-f]{64})(?:;|$)/);
  return Boolean(value && Number(value[1]) > Math.floor(Date.now() / 1000) &&
    timingSafeEqual(Buffer.from(value[2], 'hex'), Buffer.from(signSession(value[1]), 'hex')));
}
const appAssets = new Map([
  ['/app.webmanifest', 'application/manifest+json'],
  ['/install.js', 'text/javascript; charset=utf-8'],
  ['/sw.js', 'text/javascript; charset=utf-8'],
  ['/robot-192.png', 'image/png'],
  ['/robot-512.png', 'image/png']
]);
const loginPage = () => readFileSync(new URL('./login.html', import.meta.url), 'utf8');
let loginFailures = [];
const startingCash = 10000;
const fee = 0.001;
const pollMs = 4 * 60 * 60 * 1000;
const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', dateStyle: 'short' });

function initial() {
  return { settings: defaults, cash: startingCash, holdings: {}, pending: null, lastDate: null, trades: [], history: [], research: null, lastCheck: null, nextCheck: null, error: null };
}

function load() {
  try { return JSON.parse(readFileSync(statePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return initial(); }
}

let state = load();
let busy = false;
function commit(next) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(statePath + '.tmp', JSON.stringify(next, null, 2));
  renameSync(statePath + '.tmp', statePath);
  state = next;
}

function marketRows(values, cutoff) {
  const rows = new Map();
  for (const bar of values) {
    const date = bar.datetime;
    const open = Number(bar.open);
    const close = Number(bar.close);
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date < cutoff && open > 0 && close > 0 && Number.isFinite(open) && Number.isFinite(close)) {
      rows.set(date, { date, open, close });
    }
  }
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchDaily(symbols, outputsize) {
  if (!key) throw new Error('Set TWELVE_DATA_API_KEY or use demo mode.');
  const query = new URLSearchParams({ symbol: symbols, interval: '1day', outputsize: String(outputsize), country: 'United States', adjust: 'splits', apikey: key });
  let response;
  try { response = await fetch('https://api.twelvedata.com/time_series?' + query, { signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error('Market-data request timed out or could not connect. Check your network.'); }
  if (!response.ok) throw new Error('Market-data provider returned HTTP ' + response.status + '. Check your key and quota.');
  try { return await response.json(); }
  catch { throw new Error('The market-data provider returned an unreadable response.'); }
}

const historyCache = new Map();
async function priceHistory(symbol) {
  const cached = historyCache.get(symbol);
  if (cached && Date.now() - cached.time < 15 * 60000) return cached.result;
  if (historyCache.size >= 32) historyCache.delete(historyCache.keys().next().value);
  const result = (async () => {
    const data = demo ? null : await fetchDaily(symbol, 600);
    const cutoff = ny.format(new Date());
    let bars;
    if (demo) {
      const cursor = new Date(cutoff + 'T00:00:00Z');
      const seed = [...symbol].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 0) % 61;
      bars = [];
      while (bars.length < 600) {
        cursor.setUTCDate(cursor.getUTCDate() - 1);
        const i = bars.length;
        if (cursor.getUTCDay() % 6) bars.push({ date: cursor.toISOString().slice(0, 10), close: 170 + seed - i * .16 + 8 * Math.sin(i / 18 + seed) });
      }
      bars.reverse();
    } else {
      if (!Array.isArray(data?.values)) throw new Error('No price history for ' + symbol + '. Check the ticker and your data plan or quota.');
      if (data.meta?.currency && data.meta.currency !== 'USD') throw new Error('Choose a U.S. symbol quoted in USD.');
      bars = marketRows(data.values, cutoff).map(({ date, close }) => ({ date, close }));
      if (!bars.length) throw new Error('No completed daily bars available for ' + symbol + '.');
    }
    return { symbol, demo, bars };
  })();
  const entry = { time: Date.now(), result };
  historyCache.set(symbol, entry);
  try { return await result; }
  catch (error) {
    if (historyCache.get(symbol) === entry) historyCache.delete(symbol);
    throw error;
  }
}

async function getMarket() {
  if (demo) {
    const dates = [];
    const cursor = new Date();
    while (dates.length < 90) {
      cursor.setUTCDate(cursor.getUTCDate() - 1);
      if (cursor.getUTCDay() % 6) dates.unshift(cursor.toISOString().slice(0, 10));
    }
    return Object.fromEntries(tickers.map((symbol, index) => [symbol, dates.map((date, i) => {
      const close = 90 + index * 41 + i * (0.31 + index * 0.04) + 3 * Math.sin(i / 7 + index);
      return { date, close, open: close * 0.998 };
    })]));
  }
  const data = await fetchDaily(tickers.join(','), 90);
  return Object.fromEntries(tickers.map(symbol => {
    if (!Array.isArray(data[symbol]?.values)) throw new Error('No usable bars for ' + symbol + '. Check market-data access and quota.');
    return [symbol, marketRows(data[symbol].values, ny.format(new Date()))];
  }));
}

function fill(next, target, bars, date) {
  const equity = next.cash + tickers.reduce((sum, symbol) => sum + (next.holdings[symbol] || 0) * bars[symbol].open, 0);
  const orders = tickers.map(symbol => ({
    symbol, price: bars[symbol].open,
    shares: Math.floor(equity * (target[symbol] || 0) / bars[symbol].open) - (next.holdings[symbol] || 0)
  })).sort((a, b) => a.shares - b.shares);

  for (const order of orders) {
    const { symbol, price } = order;
    const shares = order.shares > 0 ? Math.min(order.shares, Math.floor(next.cash / (price * (1 + fee)))) : order.shares;
    if (!shares) continue;
    const cost = Math.abs(shares) * price * fee;
    next.cash -= shares * price + cost;
    next.holdings[symbol] = (next.holdings[symbol] || 0) + shares;
    next.trades.push({ date, symbol, shares, price, cost });
  }
}

function evaluate(next, market) {
  const series = Object.fromEntries(tickers.map(symbol => [symbol, new Map(market[symbol].map(bar => [bar.date, bar]))]));
  const latestDates = tickers.map(symbol => market[symbol].at(-1)?.date);
  const date = latestDates[0];
  if (!date || latestDates.some(latest => latest !== date)) throw new Error('Latest session differs across symbols. Waiting for a complete snapshot.');
  if (Date.now() - Date.parse(date + 'T20:00:00Z') > 5 * 86400000) throw new Error('Market data is stale. Orders paused.');
  if (next.lastDate && date <= next.lastDate) return false;

  const common = market.SPY.filter(bar => tickers.every(symbol => series[symbol].has(bar.date))).map(bar => bar.date);
  const { settings } = next;
  const days = next.lastDate ? common.filter(day => day > next.lastDate) : [date];
  if (next.pending && settings.enabled) fill(next, next.pending.target, Object.fromEntries(tickers.map(symbol => [symbol, series[symbol].get(days[0])])), days[0]);
  for (const day of days) {
    const equity = next.cash + tickers.reduce((sum, symbol) => sum + (next.holdings[symbol] || 0) * series[symbol].get(day).close, 0);
    const spy = series.SPY.get(day).close;
    next.history.push({ date: day, equity, spy, flow: next.netFlow || 0, nav: equity / (next.units ?? startingCash) });
    if (days.length > 1) break; // Only the first missed session has a previously queued decision.
  }
  if (days.length > 1) {
    const equity = next.cash + tickers.reduce((sum, symbol) => sum + (next.holdings[symbol] || 0) * series[symbol].get(date).close, 0);
    next.history.push({ date, equity, spy: series.SPY.get(date).close, flow: next.netFlow || 0, nav: equity / (next.units ?? startingCash) });
  }
  const scores = tickers.map(symbol => {
    const bars = market[symbol];
    const close = bars.at(-1).close;
    const prior = bars.at(-1 - settings.lookback)?.close;
    if (!prior || bars.length < 50) throw new Error('Insufficient price history for ' + symbol);
    const avg = bars.slice(-50).reduce((sum, bar) => sum + bar.close, 0) / 50;
    const deviation = close / avg - 1;
    const momentum = close / prior - 1;
    return { symbol, close, momentum, deviation, score: settings.strategy === 'momentum' ? momentum : -deviation };
  }).sort((a, b) => b.score - a.score);
  const spy = scores.find(row => row.symbol === 'SPY');
  const allowed = !settings.trendFilter || spy.deviation >= 0;
  const selected = allowed ? scores.filter(row => row.score > 0).slice(0, settings.slots) : [];
  const target = Object.fromEntries(selected.map(row => [row.symbol, Math.min(settings.cap, settings.exposure / selected.length) / 100]));
  next.research = { date, scores, allowed, breadth: scores.filter(row => row.deviation >= 0).length, strategy: settings.strategy, lookback: settings.lookback };
  next.pending = settings.enabled ? { date, target } : null;
  next.lastDate = date;
  return true;
}

async function cycle() {
  if (busy) return false;
  busy = true;
  try {
    const market = await getMarket();
    const next = structuredClone(state);
    evaluate(next, market);
    commit({ ...next, error: null, lastCheck: new Date().toISOString() });
    return true;
  } catch (error) {
    commit({ ...state, error: error.message, lastCheck: new Date().toISOString() });
    return false;
  } finally { busy = false; }
}

function validateSettings(body) {
  const result = {};
  for (const [field, min, max] of [['exposure',0,100],['cap',0,100],['slots',1,6],['lookback',5,60]]) {
    if (!Number.isInteger(body[field]) || body[field] < min || body[field] > max) throw new Error('Invalid ' + field);
    result[field] = body[field];
  }
  if (!['momentum', 'reversion'].includes(body.strategy) || typeof body.trendFilter !== 'boolean' || typeof body.enabled !== 'boolean') throw new Error('Invalid strategy settings');
  Object.assign(result, { strategy: body.strategy, trendFilter: body.trendFilter, enabled: body.enabled });
  return result;
}

function update(body) {
  const settings = validateSettings(body);
  if (Object.keys(settings).some(field => settings[field] !== state.settings[field])) {
    commit({ ...state, settings, pending: null });
  }
}

function accountValue(account) {
  const mark = account.history.at(-1);
  return (mark?.equity ?? startingCash) + (account.netFlow || 0) - (mark?.flow || 0);
}

function changeCash({ direction, amount }) {
  const cents = Math.round(amount * 100);
  if (!['deposit', 'withdraw'].includes(direction) || typeof amount !== 'number' ||
      !Number.isSafeInteger(cents) || cents <= 0 || cents > 100000000 || Math.abs(amount * 100 - cents) > 1e-7) {
    return 'Enter an amount from $0.01 to $1,000,000 with up to two decimal places.';
  }
  const delta = (direction === 'deposit' ? cents : -cents) / 100;
  const value = accountValue(state);
  if (direction === 'withdraw' && (-delta > state.cash + 1e-8 || value + delta < 0.01)) {
    return 'Withdrawals are limited to available cash and must leave at least $0.01 in the account.';
  }
  const units = state.units ?? startingCash;
  const nav = value / units;
  commit({
    ...state,
    cash: Math.max(0, state.cash + delta),
    netFlow: (state.netFlow || 0) + delta,
    units: units + delta / nav
  });
  return null;
}

function send(res, status, content, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(content) : content);
}

let nextCheck = new Date(Date.now() + pollMs).toISOString();
let agentRunning = false;
let agentProposal;
const server = http.createServer(async (req, res) => {
  const localHosts = ['127.0.0.1:' + port, 'localhost:' + port];
  if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true });
  if (!hosted && !localHosts.includes(req.headers.host)) return send(res, 403, { error: 'Open the dashboard on localhost.' });
  try {
    if (req.method === 'GET' && appAssets.has(req.url)) {
      return send(res, 200, readFileSync(new URL('.' + req.url, import.meta.url)), appAssets.get(req.url));
    }
    if (hosted && req.method === 'POST' && req.url === '/login') {
      const mediaType = req.headers['content-type']?.split(';')[0].trim();
      if (req.headers.origin !== hostedUrl.origin || mediaType !== 'application/x-www-form-urlencoded') {
        return send(res, 403, { error: 'Open the Market Lab sign-in page.' });
      }
      loginFailures = loginFailures.filter(time => time > Date.now() - 60000);
      if (loginFailures.length >= 10) return send(res, 429, loginPage().replace('<!--feedback-->', 'Too many attempts. Wait one minute and try again.'), 'text/html; charset=utf-8');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return send(res, 413, { error: 'Sign-in request is too large.' });
      }
      const supplied = new URLSearchParams(raw).get('password') || '';
      if (!timingSafeEqual(digest(password), digest(supplied))) {
        loginFailures.push(Date.now());
        return send(res, 401, loginPage().replace('<!--feedback-->', 'Incorrect password. Try again.'), 'text/html; charset=utf-8');
      }
      loginFailures = [];
      const expiry = Math.floor(Date.now() / 1000) + sessionSeconds;
      res.setHeader('Set-Cookie', '__Host-marketlab=' + expiry + '.' + signSession(expiry) + '; Path=/; Max-Age=' + sessionSeconds + '; Secure; HttpOnly; SameSite=Strict');
      res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (hosted && !hasSession(req) && !timingSafeEqual(auth, digest(req.headers.authorization || ''))) {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/login')) return send(res, 200, loginPage(), 'text/html; charset=utf-8');
      return send(res, 401, { error: 'Dashboard sign-in required.' });
    }
    if (req.method === 'GET' && req.url === '/login') {
      res.writeHead(303, { Location: '/', 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && req.url === '/') return send(res, 200, readFileSync(new URL('./index.html', import.meta.url)), 'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/api/state') {
      const equity = accountValue(state);
      return send(res, 200, { ...state, equity, portfolioReturn: equity / (state.units ?? startingCash) - 1, busy, demo, configured: Boolean(key), agentConfigured, nextCheck, startingCash });
    }
    if (req.method === 'GET' && req.url.startsWith('/api/history?')) {
      const symbol = new URL(req.url, 'http://localhost').searchParams.get('symbol')?.trim().toUpperCase();
      if (!symbol || !/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?$/.test(symbol)) {
        return send(res, 400, { error: 'Enter one U.S. ticker, such as AAPL or SPY.' });
      }
      try { return send(res, 200, await priceHistory(symbol)); }
      catch (error) { return send(res, 502, { error: error.message }); }
    }
    if (req.method === 'POST') {
      const origins = hosted ? [hostedUrl.origin] : localHosts.map(host => 'http://' + host);
      if (!origins.includes(req.headers.origin) || req.headers['content-type'] !== 'application/json') return send(res, 403, { error: 'Use the dashboard to submit changes.' });
      if (busy) return send(res, 409, { error: 'A market-data refresh is running.' });
      if (req.url === '/api/run') {
        const ok = await cycle();
        return send(res, ok ? 200 : 503, { ok, error: state.error });
      }
      if (['/api/settings','/api/cash','/api/agent','/api/agent/apply'].includes(req.url)) {
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > (req.url === '/api/agent' ? 30000 : 4096)) return send(res, 413, { error: 'Request is too large.' });
        }
        if (busy) return send(res, 409, { error: 'A market-data refresh is running.' });
        const body = JSON.parse(raw);
        if (req.url === '/api/agent') {
          if (agentRunning) return send(res, 409, { error: 'The research agent is already working.' });
          if (!agentConfigured) return send(res, 503, { error: 'Add OPENAI_API_KEY in Render to enable the research agent.' });
          const { messages } = body;
          if (!Array.isArray(messages) || !messages.length || messages.length > 9 || messages.at(-1)?.role !== 'user' ||
              messages.some(message => !['user','assistant'].includes(message?.role) || typeof message.content !== 'string' || !message.content.trim() || message.content.length > 3000)) {
            return send(res, 400, { error: 'Enter a question of up to 3,000 characters.' });
          }
          const snapshot = structuredClone({ settings: state.settings, research: state.research, pending: state.pending, demo });
          agentRunning = true;
          agentProposal = null;
          try {
            const reply = await researchAgent(messages.map(({ role, content }) => ({ role, content })), snapshot, validateSettings);
            if (reply.proposal) {
              const id = randomUUID();
              agentProposal = { ...reply.proposal, id, base: snapshot.settings, expires: Date.now() + 15 * 60000 };
              reply.proposal = { id, changes: reply.proposal.changes, reason: reply.proposal.reason };
            }
            return send(res, 200, reply);
          } catch (error) {
            return send(res, 502, { error: error.message });
          } finally { agentRunning = false; }
        }
        if (req.url === '/api/agent/apply') {
          if (!agentProposal || body.id !== agentProposal.id || Date.now() >= agentProposal.expires ||
              Object.entries(agentProposal.base).some(([field, value]) => state.settings[field] !== value)) {
            return send(res, 409, { error: 'This proposal expired or the settings changed. Ask for a fresh proposal.' });
          }
          update(agentProposal.settings);
          agentProposal = null;
          return send(res, 200, { ok: true, settings: state.settings });
        }
        if (req.url === '/api/cash') {
          const error = changeCash(body);
          if (error) return send(res, 400, { error });
        } else {
          update(body);
        }
        return send(res, 200, { ok: true });
      }
    }
    send(res, 404, { error: 'Page unavailable.' });
  } catch {
    send(res, 400, { error: 'Request could not be completed. Check the settings and server console.' });
  }
});

if (process.argv.includes('--self-test')) {
  const assert = (await import('node:assert/strict')).default;
  const market = await getMarket();
  const next = initial();
  const previous = Object.fromEntries(tickers.map(symbol => [symbol, market[symbol].slice(0, -1)]));
  assert.equal(evaluate(next, previous), true);
  next.pending = { date: next.lastDate, target: { SPY: 0.2 } };
  assert.equal(evaluate(next, market), true);
  assert.ok(next.holdings.SPY > 0 && next.cash < startingCash);
  assert.equal(next.trades.length, 1);
  assert.equal(evaluate(next, market), false);
  assert.equal(next.trades.length, 1);
  console.log('Passed signal generation, next-session fill, cash accounting, and repeat-run check.');
} else {
  server.listen(port, hosted ? '0.0.0.0' : '127.0.0.1', () => {
    console.log('Dashboard ready at ' + (hosted ? hostedUrl.origin : 'http://127.0.0.1:' + port));
    if (key || demo) void cycle();
  });
  setInterval(() => {
    nextCheck = new Date(Date.now() + pollMs).toISOString();
    if (key || demo) void cycle();
  }, pollMs);
}
