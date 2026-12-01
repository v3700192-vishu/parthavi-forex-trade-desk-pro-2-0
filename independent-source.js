'use strict';

const WebSocket = require('ws');

const PROVIDER = 'SiftingIO';
const WS_URL = 'wss://stream.sifting.io/ws/v1';
const PAIRS = ['EUR/USD','GBP/USD','USD/JPY','USD/CHF','AUD/USD','NZD/USD','USD/CAD'];
const CORE_PAIRS = ['EUR/USD','GBP/USD','USD/JPY','USD/CHF'];
const DEFAULT_SELECTED_PAIR = 'EUR/USD';
const MAX_SUBSCRIPTIONS = 5;
const MAX_TICK_AGE_MS = 5000;
const MAX_PRICE_DEVIATION_PCT = 0.05;

let socket = null;
let authenticated = false;
let connected = false;
let started = false;
let selectedPair = DEFAULT_SELECTED_PAIR;
let activePairs = desiredPairs(selectedPair);
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelayMs = 5000;
let lastError = null;
let lastMessageAt = null;
let authTimeoutTimer = null;
let lastConnectionAttemptAt = null;
let lastAuthenticatedAt = null;
let lastSubscriptionAckAt = null;
let lastTickAt = null;
let lastCloseCode = null;
const firstTickPairs = new Set();
const quotes = new Map();

function safeDiagnosticText(value) {
  let text = String(value == null ? '' : value).slice(0, 160);
  const key = String(process.env.SIFTINGIO_API_KEY || '');
  if (key) text = text.split(key).join('[redacted]');
  return text.replace(/([?&]key=)[^&\\s]+/gi, '$1[redacted]');
}
function logDiagnostic(event, details = {}) {
  if (process.env.NODE_ENV === 'test') return;
  const safeDetails = {};
  for (const [key, value] of Object.entries(details)) {
    if (value == null || ['string','number','boolean'].includes(typeof value)) {
      safeDetails[key] = typeof value === 'string' ? safeDiagnosticText(value) : value;
    }
  }
  console.info('[INDEPENDENT_SOURCE] ' + event + ' ' + JSON.stringify(safeDetails));
}

function normalisePair(value) {
  const raw = String(value || '').toUpperCase().replace(/\s/g, '');
  const pair = raw.includes('/') ? raw : raw.length === 6 ? raw.slice(0, 3) + '/' + raw.slice(3) : '';
  return PAIRS.includes(pair) ? pair : null;
}
function symbolFor(pair) { return pair.replace('/', ''); }
function pairFor(symbol) {
  const value = String(symbol || '').toUpperCase();
  const pair = value.length === 6 ? value.slice(0, 3) + '/' + value.slice(3) : '';
  return PAIRS.includes(pair) ? pair : null;
}
function desiredPairs(pair) {
  const selected = normalisePair(pair) || DEFAULT_SELECTED_PAIR;
  const result = [...CORE_PAIRS];
  if (!result.includes(selected)) result.push(selected);
  else result.push(selected === 'AUD/USD' ? 'NZD/USD' : 'AUD/USD');
  return [...new Set(result)].slice(0, MAX_SUBSCRIPTIONS);
}
function safeSend(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try { socket.send(JSON.stringify(payload)); return true; } catch { return false; }
}
function subscribeCurrentPairs() {
  return safeSend({ op: 'subscribe', product: 'fx', symbols: activePairs.map(symbolFor) });
}
function selectIndependentPair(value) {
  const pair = normalisePair(value);
  if (!pair) return { ok: false, error: 'unsupported_pair' };
  selectedPair = pair;
  const next = desiredPairs(pair);
  const previous = activePairs;
  const removed = previous.filter(item => !next.includes(item)).map(symbolFor);
  const added = next.filter(item => !previous.includes(item)).map(symbolFor);
  activePairs = next;
  if (authenticated && removed.length) safeSend({ op: 'unsubscribe', product: 'fx', symbols: removed });
  if (authenticated && added.length) safeSend({ op: 'subscribe', product: 'fx', symbols: added });
  return { ok: true, selectedPair, subscribedPairs: [...activePairs] };
}
function normaliseSiftingQuote(pair, data, now = Date.now()) {
  const normalized = normalisePair(pair);
  const expected = normalized ? symbolFor(normalized) : null;
  const symbol = String(data && data.s || '').toUpperCase();
  const bid = Number(data && data.b), ask = Number(data && data.a);
  const timestampMs = Number(data && data.t);
  if (!normalized || symbol !== expected || !Number.isFinite(bid) || !Number.isFinite(ask) ||
      bid <= 0 || ask < bid || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return { ok: false, provider: PROVIDER, pair: normalized, status: 'INVALID_QUOTE' };
  }
  const ageMs = now - timestampMs;
  const fresh = ageMs >= -1000 && ageMs <= MAX_TICK_AGE_MS;
  return {
    ok: fresh,
    provider: PROVIDER,
    pair: normalized,
    status: fresh ? 'FRESH' : 'STALE',
    quote: {
      bid, ask, mid: (bid + ask) / 2, spread: ask - bid,
      timestamp: new Date(timestampMs).toISOString(),
      ageMs,
      source: 'SiftingIO REST top-of-book quote',
      marketState: fresh ? 'open' : 'unknown',
      stale: !fresh
    },
    meta: {
      freshness: fresh ? 'FRESH' : 'STALE',
      safeToSignal: fresh,
      quoteAgeSeconds: Math.max(0, Math.floor(ageMs / 1000)),
      ageMs
    }
  };
}

const BAR_INTERVAL_MS = new Map([
  ['5M', 300000], ['15M', 900000], ['30M', 1800000], ['1H', 3600000]
]);
function normaliseSiftingBars(data, timeframe, now = Date.now(), maxBars = 2000) {
  const intervalMs = BAR_INTERVAL_MS.get(String(timeframe || '').toUpperCase());
  if (!intervalMs || !data || !Array.isArray(data.data)) return [];
  return data.data.map(bar => {
    const timestamp = Number(bar && bar.t);
    const open = Number(bar && bar.o), high = Number(bar && bar.h);
    const low = Number(bar && bar.l), close = Number(bar && bar.c);
    const volume = Number(bar && bar.v);
    const valid = Number.isFinite(timestamp) && timestamp > 0 &&
      [open, high, low, close].every(Number.isFinite) &&
      open > 0 && high >= Math.max(open, close, low) &&
      low <= Math.min(open, close, high);
    return valid ? {
      time: new Date(timestamp).toISOString(), timestamp,
      open, high, low, close,
      tickVolume: Number.isFinite(volume) && volume >= 0 ? volume : null,
      isOpen: timestamp + intervalMs > now
    } : null;
  }).filter(bar => bar && !bar.isOpen)
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-Math.max(1, Math.min(2000, Number(maxBars) || 2000)));
}

function aggregateHourlyBarsTo4H(hourlyBars, now = Date.now(), maxBars = 2000) {
  const oneHour = 3600000, fourHours = 4 * oneHour;
  const groups = new Map();
  for (const bar of (Array.isArray(hourlyBars) ? hourlyBars : [])) {
    const timestamp = Number(bar && bar.timestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp + oneHour > now) continue;
    const bucket = Math.floor(timestamp / fourHours) * fourHours;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(bar);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([bucket, bars]) => {
    bars.sort((a, b) => a.timestamp - b.timestamp);
    if (bars.length !== 4 || bars.some((bar, index) => bar.timestamp !== bucket + index * oneHour) ||
        bucket + fourHours > now) return null;
    return {
      time: new Date(bucket).toISOString(), timestamp: bucket,
      open: Number(bars[0].open),
      high: Math.max(...bars.map(bar => Number(bar.high))),
      low: Math.min(...bars.map(bar => Number(bar.low))),
      close: Number(bars[3].close),
      tickVolume: bars.every(bar => Number.isFinite(Number(bar.tickVolume)))
        ? bars.reduce((sum, bar) => sum + Number(bar.tickVolume), 0) : null
    };
  }).filter(Boolean).slice(-Math.max(1, Math.min(2000, Number(maxBars) || 2000)));
}

function getIndependentQuote(value) {
  const pair = normalisePair(value);
  if (!pair) return { ok: false, provider: PROVIDER, pair: null, status: 'UNSUPPORTED_PAIR' };
  const stored = quotes.get(pair);
  if (!activePairs.includes(pair)) {
    return { ok: false, provider: PROVIDER, pair, status: 'NOT_SUBSCRIBED', connected, selectedPair, subscribedPairs: [...activePairs] };
  }
  if (!stored) {
    const status = !process.env.SIFTINGIO_API_KEY ? 'NOT_CONFIGURED'
      : authenticated ? 'WAITING_FOR_FIRST_TICK'
        : connected ? 'AUTHENTICATING' : 'CONNECTING';
    return { ok: false, provider: PROVIDER, pair, status, connected, authenticated, selectedPair, subscribedPairs: [...activePairs] };
  }
  const ageMs = Date.now() - stored.timestampMs;
  const fresh = Number.isFinite(ageMs) && ageMs >= -1000 && ageMs <= MAX_TICK_AGE_MS;
  return {
    ok: fresh,
    provider: PROVIDER,
    pair,
    status: fresh ? 'FRESH' : 'STALE',
    connected,
    selectedPair,
    subscribedPairs: [...activePairs],
    quote: {
      bid: stored.bid,
      ask: stored.ask,
      mid: stored.mid,
      timestamp: new Date(stored.timestampMs).toISOString(),
      ageMs: Number.isFinite(ageMs) ? ageMs : null,
      source: 'SiftingIO aggregated FX WebSocket'
    },
    meta: { freshness: fresh ? 'FRESH' : 'STALE', safeToSignal: fresh, ageMs: Number.isFinite(ageMs) ? ageMs : null }
  };
}
function getIndependentSourceStatus() {
  const configured = Boolean(process.env.SIFTINGIO_API_KEY);
  return {
    provider: PROVIDER,
    configured,
    connected,
    authenticated,
    selectedPair,
    subscribedPairs: [...activePairs],
    subscriptionLimit: MAX_SUBSCRIPTIONS,
    tickAgeLimitMs: MAX_TICK_AGE_MS,
    lastMessageAt,
    lastConnectionAttemptAt,
    lastAuthenticatedAt,
    lastSubscriptionAckAt,
    lastTickAt,
    lastCloseCode,
    lastError: lastError ? safeDiagnosticText(lastError) : null,
    status: !configured ? 'NOT_CONFIGURED'
      : authenticated ? 'CONNECTED' : connected ? 'AUTHENTICATING' : 'CONNECTING'
  };
}
function compareIndependentQuotes(primary, independent, maxDeviationPct = MAX_PRICE_DEVIATION_PCT) {
  const primaryMid = Number(primary && primary.mid);
  const independentMid = Number(independent && independent.mid);
  if (!Number.isFinite(primaryMid) || !Number.isFinite(independentMid) || primaryMid <= 0 || independentMid <= 0) {
    return { aligned: false, deviationPct: null, maxDeviationPct, status: 'MISSING_PRICE' };
  }
  const deviationPct = Math.abs(primaryMid - independentMid) / ((primaryMid + independentMid) / 2) * 100;
  return {
    aligned: deviationPct <= maxDeviationPct,
    deviationPct,
    maxDeviationPct,
    status: deviationPct <= maxDeviationPct ? 'ALIGNED' : 'PRICE_DIVERGENCE'
  };
}
function startPingTimer() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    if (!authenticated || !safeSend({ op: 'ping' })) {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    }
  }, 45000);
  pingTimer.unref?.();
}

function handleMessage(raw) {
  let message;
  try { message = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)); }
  catch {
    lastError = 'invalid_json_frame';
    logDiagnostic('invalid_frame');
    return;
  }
  lastMessageAt = new Date().toISOString();

  if (message.f === 'ack' && message.op === 'auth') {
    if (authTimeoutTimer) { clearTimeout(authTimeoutTimer); authTimeoutTimer = null; }
    authenticated = true;
    connected = true;
    lastError = null;
    lastAuthenticatedAt = lastMessageAt;
    reconnectDelayMs = 5000;
    logDiagnostic('auth_ack', {
      tier: message.tier || null,
      maxConnections: Number.isFinite(Number(message.max_conn)) ? Number(message.max_conn) : null,
      maxSubscriptions: Number.isFinite(Number(message.max_subs)) ? Number(message.max_subs) : null
    });
    startPingTimer();
    if (!subscribeCurrentPairs()) {
      lastError = 'subscribe_send_failed';
      logDiagnostic('subscribe_send_failed', { symbols: activePairs.map(symbolFor) });
    }
    return;
  }

  if (message.f === 'ack' && (message.op === 'subscribe' || message.op === 'unsubscribe')) {
    if (message.product === 'fx' && message.op === 'subscribe') {
      lastSubscriptionAckAt = lastMessageAt;
      logDiagnostic('subscribe_ack', {
        product: message.product,
        symbols: Array.isArray(message.symbols) ? message.symbols.map(safeDiagnosticText) : activePairs.map(symbolFor)
      });
    }
    return;
  }

  if (message.f === 'pong') return;

  if (message.f === 'tick' && message.class === 'fx') {
    const pair = pairFor(message.s);
    const bid = Number(message.b), ask = Number(message.a), timestampMs = Number(message.t);
    if (!pair || !activePairs.includes(pair) || !Number.isFinite(bid) || !Number.isFinite(ask) ||
        bid <= 0 || ask < bid || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
    const age = Date.now() - timestampMs;
    if (age < -1000 || age > 60000) return;
    const previous = quotes.get(pair);
    if (!previous || timestampMs >= previous.timestampMs) {
      quotes.set(pair, { bid, ask, mid: (bid + ask) / 2, timestampMs });
      lastTickAt = new Date(timestampMs).toISOString();
      if (!firstTickPairs.has(pair)) {
        firstTickPairs.add(pair);
        logDiagnostic('first_tick', { pair, ageMs: Math.max(0, age) });
      }
    }
    return;
  }

  if (message.f === 'error') {
    const code = safeDiagnosticText(message.code || 'provider_stream_error');
    lastError = code;
    logDiagnostic('provider_error', { code, product: message.product || null, op: message.op || null });
    if (code === 'auth_failed' || code === 'auth_required' || code === 'auth_timeout') {
      authenticated = false;
      connected = false;
      if (authTimeoutTimer) { clearTimeout(authTimeoutTimer); authTimeoutTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (socket && socket.readyState === WebSocket.OPEN) {
        try { socket.close(4001, code); } catch { /* close event handles reconnect */ }
      }
    }
  }
}

function scheduleReconnect() {
  if (!process.env.SIFTINGIO_API_KEY || reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(60000, reconnectDelayMs * 2);
  logDiagnostic('reconnect_scheduled', { delayMs: delay, lastError });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
  reconnectTimer.unref?.();
}

function connect() {
  if (!process.env.SIFTINGIO_API_KEY || socket || !started) return;
  lastConnectionAttemptAt = new Date().toISOString();
  logDiagnostic('connect_attempt', { endpoint: 'wss://stream.sifting.io/ws/v1', selectedPair, symbols: activePairs.map(symbolFor) });
  try {
    socket = new WebSocket(WS_URL + '?key=' + encodeURIComponent(process.env.SIFTINGIO_API_KEY), {
      handshakeTimeout: 10000,
      perMessageDeflate: false
    });
    const currentSocket = socket;
    socket.on('open', () => {
      connected = true;
      authenticated = false;
      lastError = null;
      logDiagnostic('transport_open_waiting_for_auth_ack');
      if (authTimeoutTimer) clearTimeout(authTimeoutTimer);
      authTimeoutTimer = setTimeout(() => {
        if (socket === currentSocket && !authenticated) {
          lastError = 'auth_ack_timeout';
          logDiagnostic('auth_ack_timeout', { timeoutMs: 6500 });
          try { currentSocket.close(4001, 'auth_ack_timeout'); } catch { /* close event handles reconnect */ }
        }
      }, 6500);
      authTimeoutTimer.unref?.();
    });
    socket.on('message', handleMessage);
    socket.on('error', error => {
      lastError = safeDiagnosticText(error && error.message || 'websocket_error');
      logDiagnostic('transport_error', { error: lastError });
    });
    socket.on('close', (code, reason) => {
      connected = false;
      authenticated = false;
      socket = null;
      if (authTimeoutTimer) { clearTimeout(authTimeoutTimer); authTimeoutTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      lastCloseCode = Number(code);
      const closeReason = safeDiagnosticText(reason ? reason.toString() : '');
      if (code !== 1000 && !lastError) lastError = 'websocket_closed_' + code;
      if (code === 1000 && closeReason === 'idle timeout') lastError = 'idle_timeout';
      logDiagnostic('transport_closed', { code: Number(code), reason: closeReason, lastError });
      scheduleReconnect();
    });
  } catch (error) {
    socket = null;
    connected = false;
    authenticated = false;
    lastError = safeDiagnosticText(error && error.message || 'websocket_start_failed');
    logDiagnostic('connect_exception', { error: lastError });
    scheduleReconnect();
  }
}
function startIndependentSource() {
  if (started) return getIndependentSourceStatus();
  started = true;
  if (process.env.SIFTINGIO_API_KEY) {
    logDiagnostic('enabled', { selectedPair, subscriptionLimit: MAX_SUBSCRIPTIONS });
    connect();
  } else {
    lastError = 'SIFTINGIO_API_KEY is not configured';
    logDiagnostic('not_configured');
  }
  return getIndependentSourceStatus();
}

module.exports = {
  startIndependentSource,
  selectIndependentPair,
  getIndependentQuote,
  getIndependentSourceStatus,
  normalisePair,
  desiredPairs,
  compareIndependentQuotes,
  normaliseSiftingQuote,
  normaliseSiftingBars,
  aggregateHourlyBarsTo4H,
  handleMessage,
  constants: { PROVIDER, MAX_SUBSCRIPTIONS, MAX_TICK_AGE_MS, MAX_PRICE_DEVIATION_PCT }
};
