// ============================================================
// GAMMA X BACKEND — Nifty + Sensex Fair Value & Gamma Blast Engine
// Angel One SmartAPI (auto-TOTP) + optionGreek auto-IV
// Env vars needed on Render: CLIENT_CODE, PIN, API_KEY, TOTP_SECRET
// ============================================================
const express = require('express');
const cors = require('cors');
const { authenticator } = require('otplib');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const clean = s => (s || '').trim();
const CLIENT_CODE = clean(process.env.CLIENT_CODE);
const PIN = clean(process.env.PIN);
const API_KEY = clean(process.env.API_KEY);
// TOTP secret: remove ALL spaces (SmartAPI page shows it with spaces) + uppercase
const TOTP_SECRET = clean(process.env.TOTP_SECRET).replace(/\s+/g, '').toUpperCase();
const RISK_FREE = parseFloat(process.env.RISK_FREE || '6.5');
const DIV_YIELD = parseFloat(process.env.DIV_YIELD || '1.1');

const BASE = 'https://apiconnect.angelone.in';

// Index config: Angel One spot tokens + lot sizes + weekly expiry weekday
// NIFTY weekly expiry = Tuesday (2), SENSEX weekly = Thursday (4)  [override via ?expiry=DDMMMYYYY]
const INDEXES = {
  NIFTY:  { exch: 'NSE', token: '99926000', symbol: 'Nifty 50', lot: 75, step: 50,  expiryDow: 2, greekName: 'NIFTY' },
  SENSEX: { exch: 'BSE', token: '99919000', symbol: 'SENSEX',   lot: 20, step: 100, expiryDow: 4, greekName: 'SENSEX' }
};

// ---------------- Session ----------------
let session = { jwt: null, feed: null, at: 0 };

function headers() {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-UserType': 'USER',
    'X-SourceID': 'WEB',
    'X-ClientLocalIP': '127.0.0.1',
    'X-ClientPublicIP': '106.193.147.98',
    'X-MACAddress': '00:00:00:00:00:00',
    'X-PrivateKey': API_KEY,
    ...(session.jwt ? { 'Authorization': 'Bearer ' + session.jwt } : {})
  };
}

async function login() {
  const totp = authenticator.generate(TOTP_SECRET);
  const r = await fetch(BASE + '/rest/auth/angelbroking/user/v1/loginByPassword', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ clientcode: CLIENT_CODE, password: PIN, totp })
  });
  const d = await r.json();
  if (!d.status || !d.data) throw new Error('Login failed: ' + (d.message || 'unknown'));
  session = { jwt: d.data.jwtToken, feed: d.data.feedToken, at: Date.now() };
  console.log('✅ Angel One login OK');
  return session;
}

async function ensureSession() {
  // Re-login every 6 hours or if never logged in
  if (!session.jwt || Date.now() - session.at > 6 * 3600 * 1000) {
    await login();
  }
  return session;
}

async function apiPost(path, body, retry = true) {
  await ensureSession();
  const r = await fetch(BASE + path, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if ((d.errorcode === 'AG8001' || d.errorcode === 'AG8002' || d.message === 'Invalid Token') && retry) {
    session.jwt = null;
    return apiPost(path, body, false);
  }
  return d;
}

// ---------------- Market data ----------------
async function getSpot(idx) {
  const cfg = INDEXES[idx];
  const d = await apiPost('/rest/secure/angelbroking/order/v1/getLtpData', {
    exchange: cfg.exch, tradingsymbol: cfg.symbol, symboltoken: cfg.token
  });
  if (d.status && d.data && d.data.ltp) return parseFloat(d.data.ltp);
  throw new Error(idx + ' spot fetch failed: ' + (d.message || 'no data'));
}

// India VIX (NSE) — Sensex IV fallback ke liye
async function getVIX() {
  const d = await apiPost('/rest/secure/angelbroking/order/v1/getLtpData', {
    exchange: 'NSE', tradingsymbol: 'India VIX', symboltoken: '99926017'
  });
  if (d.status && d.data && d.data.ltp) return parseFloat(d.data.ltp);
  return null;
}

// ---------------- NSE OI enrichment (Nifty) ----------------
// optionGreek endpoint OI nahi deta, isliye NSE se strike-wise OI merge karte hain
const NSE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36';
let oiCache = { key: null, at: 0, map: null };

function nseExpiryFormat(expiry) { // 07JUL2026 -> 07-Jul-2026
  const m = expiry.match(/^(\d{2})([A-Z]{3})(\d{4})$/);
  if (!m) return null;
  return m[1] + '-' + m[2][0] + m[2].slice(1).toLowerCase() + '-' + m[3];
}

async function getNSEOI(expiry) {
  const key = 'NIFTY|' + expiry;
  if (oiCache.key === key && Date.now() - oiCache.at < 60000) return oiCache.map;
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 9000);
    // cookie warmup
    const home = await fetch('https://www.nseindia.com/option-chain', {
      headers: { 'User-Agent': NSE_UA, 'Accept': 'text/html' }, signal: ctrl.signal
    });
    const cookies = (home.headers.getSetCookie ? home.headers.getSetCookie() : [])
      .map(c => c.split(';')[0]).join('; ');
    const r = await fetch('https://www.nseindia.com/api/option-chain-indices?symbol=NIFTY', {
      headers: { 'User-Agent': NSE_UA, 'Accept': 'application/json', 'Cookie': cookies, 'Referer': 'https://www.nseindia.com/option-chain' },
      signal: ctrl.signal
    });
    clearTimeout(to);
    const j = await r.json();
    const target = nseExpiryFormat(expiry);
    const map = {};
    for (const row of (j.records && j.records.data) || []) {
      if (row.expiryDate !== target) continue;
      map[row.strikePrice] = {
        ceOI: row.CE ? row.CE.openInterest : 0,
        ceOIchg: row.CE ? row.CE.changeinOpenInterest : 0,
        peOI: row.PE ? row.PE.openInterest : 0,
        peOIchg: row.PE ? row.PE.changeinOpenInterest : 0
      };
    }
    if (Object.keys(map).length) { oiCache = { key, at: Date.now(), map }; return map; }
    return null;
  } catch (e) {
    console.log('NSE OI fetch failed (fallback to volume proxy):', e.message);
    return null;
  }
}

// Angel One optionGreek API → per strike: IV, delta, gamma, theta, vega, volume
async function getOptionGreeks(idx, expiry) {
  const cfg = INDEXES[idx];
  const d = await apiPost('/rest/secure/angelbroking/marketData/v1/optionGreek', {
    name: cfg.greekName, expirydate: expiry
  });
  if (d.status && Array.isArray(d.data)) return d.data;
  throw new Error('optionGreek failed for ' + idx + ' ' + expiry + ': ' + (d.message || JSON.stringify(d.errorcode || '')));
}

// ---------------- Scrip Master (for REAL option LTP, not model price) ----------------
// V2 FIX: earlier fairValue used broker IV (itself reverse-engineered from LTP) to
// reprice via Black-Scholes → circular, fairValue ≈ LTP always. Now we fetch the
// ACTUAL traded LTP per strike independently (via scrip master token + bulk quote
// API) so fairValue (our model) and ltp (real market price) are genuinely two
// different numbers, and the gap between them ("edge") becomes a real signal.
// ---------------- Auto win-rate logger (Google Sheet via Apps Script Web App) ----------------
// Every time analyze() runs, it (a) logs a fresh targetPrice prediction for the
// best CE/PE + top cheap-blast pick (throttled so it doesn't spam), and (b)
// checks any earlier predictions whose horizon has now elapsed, fetches the
// actual price at that moment, and writes the outcome back — no manual work.
const SHEET_WEBHOOK_URL = clean(process.env.SHEET_WEBHOOK_URL);

async function logToSheet(payload) {
  if (!SHEET_WEBHOOK_URL) return;
  try {
    await fetch(SHEET_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) { console.log('Sheet log failed:', e.message); }
}

const pendingPredictions = new Map(); // predictionId -> {idx, strike, type, ltpAtLog, targetPrice, targetTime}
const lastLoggedAt = new Map();       // idx|strike|type -> last log timestamp (throttle)

function maybeLogPrediction(idx, expiry, r, spot, horizonMin, marketBias) {
  if (!SHEET_WEBHOOK_URL || r.ltp == null) return;
  const throttleKey = idx + '|' + r.strike + '|' + r.type;
  const last = lastLoggedAt.get(throttleKey) || 0;
  if (Date.now() - last < horizonMin * 60000 * 0.8) return; // avoid overlapping predictions for the same strike
  lastLoggedAt.set(throttleKey, Date.now());

  const predictionId = throttleKey + '|' + Date.now();
  const targetTime = Date.now() + horizonMin * 60000;
  pendingPredictions.set(predictionId, { idx, strike: r.strike, type: r.type, ltpAtLog: r.ltp, targetPrice: r.targetPrice, targetTime });

  logToSheet({
    action: 'log',
    row: {
      predictionId, loggedAt: new Date().toISOString(), index: idx, expiry,
      strike: r.strike, type: r.type, spotAtLog: spot, ltpAtLog: r.ltp,
      fairValueAtLog: r.fairValue, targetPrice: r.targetPrice,
      targetHorizonMinutes: horizonMin, targetTime: new Date(targetTime).toISOString(),
      marketBiasScore: marketBias.score, suggestedSide: marketBias.suggestedSide,
      status: 'PENDING'
    }
  });
}

async function checkAndResolvePredictions(idx, rows, spot) {
  if (!SHEET_WEBHOOK_URL || !pendingPredictions.size) return;
  const now = Date.now();
  for (const [id, p] of [...pendingPredictions.entries()]) {
    if (p.idx !== idx || p.targetTime > now) continue;
    const match = rows.find(r => r.strike === p.strike && r.type === p.type);
    const actualLtp = match ? match.ltp : null;
    if (actualLtp == null) { pendingPredictions.delete(id); continue; } // strike moved out of range/no quote — can't resolve, drop it
    const errorAbs = +(p.targetPrice - actualLtp).toFixed(2);
    const errorPct = actualLtp > 0 ? +((errorAbs / actualLtp) * 100).toFixed(1) : null;
    const directionCorrect = (p.targetPrice > p.ltpAtLog) === (actualLtp > p.ltpAtLog);
    const multipleAchieved = p.ltpAtLog > 0 ? +(actualLtp / p.ltpAtLog).toFixed(2) : null;
    logToSheet({
      action: 'resolve', predictionId: id,
      updates: { resolvedAt: new Date().toISOString(), spotAtResolve: spot, actualLtp, errorAbs, errorPct, directionCorrect, multipleAchieved, status: 'RESOLVED' }
    });
    pendingPredictions.delete(id);
  }
}


let scripMaster = { at: 0, map: new Map() }; // key: NAME|EXPIRY|STRIKE|TYPE -> {token, exch}
const SCRIP_MASTER_URL = 'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json';

async function ensureScripMaster() {
  const REFRESH_MS = 20 * 3600 * 1000; // refresh ~once/day (Angel recommends daily refresh)
  if (scripMaster.map.size && Date.now() - scripMaster.at < REFRESH_MS) return scripMaster.map;
  console.log('📥 Downloading Angel One scrip master (daily refresh)...');
  const r = await fetch(SCRIP_MASTER_URL);
  const arr = await r.json();
  const map = new Map();
  for (const row of arr) {
    if (row.instrumenttype !== 'OPTIDX') continue;
    if (row.name !== 'NIFTY' && row.name !== 'SENSEX') continue;
    const sym = row.symbol || '';
    const type = sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : null;
    if (!type) continue;
    const strike = Math.round(parseFloat(row.strike) / 100); // Angel stores strike ×100 (paise)
    map.set(row.name + '|' + row.expiry + '|' + strike + '|' + type, { token: row.token, exch: row.exch_seg });
  }
  scripMaster = { at: Date.now(), map };
  console.log('✅ Scrip master loaded: ' + map.size + ' NIFTY/SENSEX option contracts');
  return map;
}

// Batched REAL LTP fetch (Angel bulk quote API, up to 50 tokens/call) for a list of {strike,type}
async function getOptionLTPs(idx, expiry, strikeTypeList) {
  const cfg = INDEXES[idx];
  let map;
  try { map = await ensureScripMaster(); } catch (e) { console.log('scrip master fetch failed:', e.message); return {}; }

  const wanted = [];
  for (const { strike, type } of strikeTypeList) {
    const info = map.get(cfg.greekName + '|' + expiry + '|' + strike + '|' + type);
    if (info) wanted.push({ strike, type, token: info.token, exch: info.exch });
  }
  const byExch = {};
  for (const w of wanted) (byExch[w.exch] = byExch[w.exch] || []).push(w.token);

  const ltpByToken = {};
  for (const exch of Object.keys(byExch)) {
    const tokens = byExch[exch];
    for (let i = 0; i < tokens.length; i += 50) {
      const chunk = tokens.slice(i, i + 50);
      try {
        const d = await apiPost('/rest/secure/angelbroking/market/v1/quote/', { mode: 'LTP', exchangeTokens: { [exch]: chunk } });
        const list = (d.data && d.data.fetched) || [];
        for (const q of list) ltpByToken[q.symbolToken] = parseFloat(q.ltp);
      } catch (e) {
        console.log('quote fetch failed for', exch, e.message);
      }
    }
  }
  const out = {};
  for (const w of wanted) if (ltpByToken[w.token] != null) out[w.strike + '|' + w.type] = ltpByToken[w.token];
  return out;
}

// ---------------- Spot tick history (for realized volatility + momentum) ----------------
const spotHist = new Map(); // idx -> [{t, price}]
function trackSpot(idx, price) {
  const arr = spotHist.get(idx) || [];
  arr.push({ t: Date.now(), price });
  while (arr.length > 300) arr.shift();
  spotHist.set(idx, arr);
  return arr;
}
// Realized volatility (annualized %) from actual spot price ticks — completely
// independent of the options market, used to cross-check/blend with broker IV.
function realizedVolPct(arr) {
  if (arr.length < 10) return null;
  const rets = [];
  for (let i = 1; i < arr.length; i++) rets.push(Math.log(arr[i].price / arr[i - 1].price));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const stdPerSample = Math.sqrt(variance);
  const spanMs = arr[arr.length - 1].t - arr[0].t;
  const samplesPerDay = spanMs > 0 ? (arr.length / (spanMs / 86400000)) : 375;
  const annualFactor = Math.sqrt(samplesPerDay * 252);
  return stdPerSample * annualFactor * 100;
}
// Short-term price momentum (%) over the last `lookback` samples
function momentumPct(arr, lookback = 20) {
  if (arr.length < 2) return 0;
  const n = Math.min(lookback, arr.length - 1);
  const past = arr[arr.length - 1 - n].price, cur = arr[arr.length - 1].price;
  return past > 0 ? ((cur - past) / past) * 100 : 0;
}

// Generic time-windowed change: finds the earliest sample within the last
// `minutes` and returns the change to the latest sample. Works on any
// timestamped array ({t, ...}) — used for both spot ticks and per-strike IV
// ticks, which is what lets the target-price projection respect each strike's
// OWN IV trend (i.e. the smile), not just a single flat number.
function changeOverMinutes(arr, minutes, valueKey) {
  if (arr.length < 2) return { delta: 0, actualMinutes: 0, from: null, to: null };
  const now = arr[arr.length - 1];
  const cutoffT = now.t - minutes * 60000;
  let ref = arr[0];
  for (let i = 0; i < arr.length; i++) { if (arr[i].t >= cutoffT) { ref = arr[i]; break; } }
  const actualMinutes = Math.max((now.t - ref.t) / 60000, 0.25); // floor to avoid divide-by-near-zero
  return { delta: now[valueKey] - ref[valueKey], from: ref[valueKey], to: now[valueKey], actualMinutes };
}

// ---------------- Expiry helpers ----------------
const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

function nextExpiry(dow) {
  // IST now
  const now = new Date(Date.now() + 5.5 * 3600 * 1000);
  const d = new Date(now);
  let add = (dow - d.getUTCDay() + 7) % 7;
  // If today is expiry day but past 15:30 IST, jump to next week
  if (add === 0) {
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (mins > 15 * 60 + 30) add = 7;
  }
  d.setUTCDate(d.getUTCDate() + add);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return dd + MONTHS[d.getUTCMonth()] + d.getUTCFullYear(); // e.g. 07JUL2026
}

function dteFromExpiry(expiry) {
  const m = expiry.match(/^(\d{2})([A-Z]{3})(\d{4})$/);
  if (!m) return null;
  const exp = Date.UTC(parseInt(m[3]), MONTHS.indexOf(m[2]), parseInt(m[1]), 10, 0, 0); // 15:30 IST = 10:00 UTC
  const days = (exp - Date.now()) / 86400000;
  return Math.max(days, 0.0005); // minutes-level precision near expiry
}

// ---------------- Math: BS + 2nd order Greeks ----------------
function ncdf(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const s = x < 0 ? -1 : 1;
  x = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  return 0.5 * (1 + s * (1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x)));
}
function npdf(x) { return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI); }

// S spot, K strike, T years, sig vol (decimal), r, q — returns full greek set
function bsFull(S, K, T, sig, r, q, type) {
  T = Math.max(T, 1e-6); sig = Math.max(sig, 1e-4);
  const sqT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sig * sig) * T) / (sig * sqT);
  const d2 = d1 - sig * sqT;
  const eq = Math.exp(-q * T), er = Math.exp(-r * T);
  const pd1 = npdf(d1);
  const Nd1 = ncdf(d1), Nd2 = ncdf(d2);
  let price, delta, rho, probITM, charm;
  if (type === 'CE') {
    price = S * eq * Nd1 - K * er * Nd2;
    delta = eq * Nd1;
    rho = K * T * er * Nd2 / 100;
    probITM = Nd2;
    charm = q * eq * Nd1 - eq * pd1 * (2 * (r - q) * T - d2 * sig * sqT) / (2 * T * sig * sqT);
  } else {
    price = K * er * ncdf(-d2) - S * eq * ncdf(-d1);
    delta = -eq * ncdf(-d1);
    rho = -K * T * er * ncdf(-d2) / 100;
    probITM = ncdf(-d2);
    charm = -q * eq * ncdf(-d1) - eq * pd1 * (2 * (r - q) * T - d2 * sig * sqT) / (2 * T * sig * sqT);
  }
  const gamma = eq * pd1 / (S * sig * sqT);
  const vega = S * eq * pd1 * sqT / 100;
  const thetaCE = (-(S * eq * pd1 * sig) / (2 * sqT) - r * K * er * Nd2 + q * S * eq * Nd1) / 365;
  const thetaPE = (-(S * eq * pd1 * sig) / (2 * sqT) + r * K * er * ncdf(-d2) - q * S * eq * ncdf(-d1)) / 365;
  const vanna = -eq * pd1 * d2 / sig;                                   // dDelta/dVol
  const vomma = (S * eq * pd1 * sqT) * d1 * d2 / sig / 100;             // dVega/dVol (per 1% vol)
  const speed = -(gamma / S) * (d1 / (sig * sqT) + 1);                  // dGamma/dSpot
  const zomma = gamma * (d1 * d2 - 1) / sig;                            // dGamma/dVol
  const color = -eq * pd1 / (2 * S * T * sig * sqT) *
    (2 * q * T + 1 + d1 * (2 * (r - q) * T - d2 * sig * sqT) / (sig * sqT)) / 365; // dGamma/dTime per day
  return {
    price, delta, gamma, vega,
    theta: type === 'CE' ? thetaCE : thetaPE,
    rho, probITM,
    charm: charm / 365,  // per day
    vanna, vomma, speed, color, zomma,
    d1, d2
  };
}

// ---------------- IV history (for "IV rising" detection) ----------------
// key: idx|expiry|strike|type → [{t, iv}]
const ivHist = new Map();
function trackIV(key, iv) {
  const arr = ivHist.get(key) || [];
  arr.push({ t: Date.now(), iv });
  while (arr.length > 40) arr.shift();
  ivHist.set(key, arr);
  if (arr.length < 3) return 0;
  const old = arr[0].iv, cur = arr[arr.length - 1].iv;
  return old > 0 ? (cur - old) / old : 0; // fractional change over window
}

// ---------------- Smoothed IV baseline (for genuine Fair Value) ----------------
// PROBLEM: Angel One's optionGreek IV is itself reverse-engineered from the current
// LTP. Feeding that same IV straight back into Black-Scholes just returns the LTP
// again (circular) — so "Fair Value" ends up mirroring the market price exactly.
// FIX: use a slow EMA of IV as the pricing input. This baseline lags sudden IV
// moves, so Fair Value can genuinely diverge from LTP when IV spikes/drops fast —
// which is exactly the mispricing signal this app is trying to surface.
const ivBaseline = new Map(); // key → smoothed IV (in %)
const IV_SMOOTH_ALPHA = 0.08; // lower = slower baseline = more divergence from LTP
function getSmoothedIV(key, rawIV) {
  const prev = ivBaseline.get(key);
  const smoothed = (prev == null) ? rawIV : prev + IV_SMOOTH_ALPHA * (rawIV - prev);
  ivBaseline.set(key, smoothed);
  return smoothed;
}

// ---------------- Market Bias engine ----------------
// Combines several independent reads (price momentum, OI buildup, PCR, IV skew,
// Max Pain pull, dealer gamma regime) into one composite score. This is a
// PROBABILITY TILT, not a prediction — options markets are close to efficient,
// so treat this as "which side has slightly better odds", never as certainty.
function computeMarketBias({ pcr, skew, gexRegime, spot, maxPain, momentum, ceOIchgSum, peOIchgSum }) {
  let score = 0;
  const notes = [];

  // 1. Price momentum (weight 30) — what the market is actually doing right now
  const momScore = Math.max(-1, Math.min(1, momentum / 0.5)); // ±0.5% move = full weight
  score += 30 * momScore;
  if (Math.abs(momentum) > 0.08) notes.push('Spot momentum ' + (momentum > 0 ? 'up' : 'down') + ' ' + Math.abs(momentum).toFixed(2) + '% recently');

  // 2. OI buildup — put writing vs call writing (weight 25)
  if (ceOIchgSum != null && peOIchgSum != null) {
    const denom = Math.max(Math.abs(peOIchgSum) + Math.abs(ceOIchgSum), 1);
    const buildupScore = Math.max(-1, Math.min(1, (peOIchgSum - ceOIchgSum) / denom));
    score += 25 * buildupScore;
    if (Math.abs(buildupScore) > 0.15) notes.push(buildupScore > 0 ? 'Put OI buildup dominant (support forming below)' : 'Call OI buildup dominant (resistance forming above)');
  }

  // 3. PCR (weight 15) — extremes only, PCR near 1 is not informative
  if (pcr != null) {
    let pcrScore = 0;
    if (pcr > 1.3) pcrScore = 1; else if (pcr > 1.1) pcrScore = 0.5;
    else if (pcr < 0.7) pcrScore = -1; else if (pcr < 0.9) pcrScore = -0.5;
    score += 15 * pcrScore;
    if (pcrScore !== 0) notes.push('PCR ' + pcr + (pcrScore > 0 ? ' (put-heavy, mild bullish tilt)' : ' (call-heavy, mild bearish tilt)'));
  }

  // 4. IV skew (weight 15) — rising put skew = fear/bearish, call-side skew = chase/bullish
  const skewScore = Math.max(-1, Math.min(1, -skew / 2));
  score += 15 * skewScore;
  if (Math.abs(skew) > 0.5) notes.push(skew > 0 ? 'Put IV > Call IV (fear skew, bearish tilt)' : 'Call IV > Put IV (chase skew, bullish tilt)');

  // 5. Max Pain pull (weight 10) — classic but debated heuristic, kept as a small weight only
  if (maxPain) {
    const distPct = (spot - maxPain) / spot * 100;
    const mpScore = Math.max(-1, Math.min(1, -distPct / 1.5));
    score += 10 * mpScore;
    if (Math.abs(distPct) > 0.3) notes.push('Spot ' + Math.abs(distPct).toFixed(2) + '% ' + (distPct > 0 ? 'above' : 'below') + ' Max Pain (' + maxPain + ')');
  }

  // 6. Dealer gamma regime (weight 5) — amplifier/dampener context, not directional alone
  if (gexRegime === 'NEGATIVE') notes.push('Dealers short gamma — moves tend to accelerate in the current direction');
  else if (gexRegime === 'POSITIVE') notes.push('Dealers long gamma — moves tend to get dampened / mean-revert');

  score = Math.max(-100, Math.min(100, Math.round(score)));
  const label = score > 20 ? 'BULLISH' : score < -20 ? 'BEARISH' : 'NEUTRAL';
  const suggestedSide = score > 20 ? 'CE' : score < -20 ? 'PE' : 'NEUTRAL';
  const confidence = Math.abs(score) > 55 ? 'HIGH' : Math.abs(score) > 25 ? 'MEDIUM' : 'LOW';
  return {
    score, label, suggestedSide, confidence, notes,
    disclaimer: 'Probability tilt only, not a guarantee — confirm with your own price-action read before sizing a trade.'
  };
}

// ---------------- Cheap OTM Gamma Blast candidates (₹1–₹20 premium) ----------------
// Sweet spot for 10x/20x/50x moves: low absolute premium + real gamma exposure +
// enough time left for a move to actually convert into ITM value. Deep OTM junk
// with zero realistic path to profit is excluded via the otmFit curve.
function scoreCheapCandidates(rows, spot, cfg, dte, gexRegime, expMove, minPremium, maxPremium) {
  const pool = rows.filter(r => r.ltp != null && r.ltp >= minPremium && r.ltp <= maxPremium);
  if (!pool.length) return [];
  const maxGammaPerRupee = Math.max(...pool.map(r => r.gamma / r.ltp), 1e-9);
  const maxVol = Math.max(...pool.map(r => r.volume), 1);

  for (const r of pool) {
    const distStrikes = Math.abs(r.strike - spot) / cfg.step;
    let otmFit = 0;
    if (distStrikes >= 0.5 && distStrikes <= 12) otmFit = Math.max(0, 1 - Math.abs(distStrikes - 4) / 7);
    const gammaPerRupee = r.gamma / r.ltp;

    let s = 0;
    s += 35 * (gammaPerRupee / maxGammaPerRupee);            // leverage: gamma per rupee of premium
    s += 20 * otmFit;                                        // sweet-spot distance from spot
    if (dte <= 1) s += 20; else if (dte <= 2) s += 12; else if (dte <= 4) s += 5; // enough gamma-day left
    if (r.ivChange > 0.5) s += 10; else if (r.ivChange > 0) s += 5;
    if (gexRegime === 'NEGATIVE') s += 8;
    s += 7 * (r.volume / maxVol);

    // Illustrative target projection via delta+gamma quadratic move (NOT a promise —
    // ignores vol/skew changes, just "if spot moves this much, price moves roughly this much")
    const dir = r.type === 'CE' ? 1 : -1;
    const proj = (moveMag) => {
      const dS = dir * moveMag;
      const p = r.ltp + r.delta * dS + 0.5 * r.gamma * dS * dS + r.theta;
      return Math.max(p, 0.05);
    };
    const p1 = proj(expMove), p2 = proj(expMove * 2);

    r.cheapBlastScore = Math.round(Math.min(s, 100));
    r.gammaPerRupee = +gammaPerRupee.toFixed(4);
    r.target1SigmaMultiple = +(p1 / r.ltp).toFixed(1);
    r.target2SigmaMultiple = +(p2 / r.ltp).toFixed(1);
  }
  return pool.sort((a, b) => b.cheapBlastScore - a.cheapBlastScore).slice(0, 8);
}

// ---------------- Level Confluence Score ----------------
// Scores every strike (0-100) on how likely it is to be a REAL level vs noise,
// using only things visible in live option data at that moment:
//   - OI wall strength   (30%) — how much open interest is parked here
//   - Gamma regime       (25%) — big |gamma exposure| = either a strong pin
//                                 (dealer long gamma) or a breakout accelerant
//                                 (dealer short gamma) at this exact strike
//   - IV momentum        (25%) — is IV actively moving at this strike right now
//                                 (real positioning) vs flat (stale level)
//   - Volume spike       (20%) — real-time activity concentration
// Historical touch-count isn't included here because a single live snapshot
// has no memory of the past — that's exactly what the PWA's manual-level
// input is for: you supply the "this level mattered before" part, and this
// score tells you if TODAY's data agrees with it.
function computeLevelConfluence(rows, gexByStrike, spot) {
  const strikes = [...new Set(rows.map(r => r.strike))];
  const perStrike = strikes.map(K => {
    const ce = rows.find(r => r.strike === K && r.type === 'CE');
    const pe = rows.find(r => r.strike === K && r.type === 'PE');
    const oiTotal = (ce && ce.oi || 0) + (pe && pe.oi || 0);
    const ceOIchg = (ce && ce.oiChange) || 0, peOIchg = (pe && pe.oiChange) || 0;
    const volumeTotal = (ce ? ce.volume : 0) + (pe ? pe.volume : 0);
    const ivMomentum = Math.max(Math.abs(ce ? ce.ivChange : 0), Math.abs(pe ? pe.ivChange : 0));
    const gammaExposure = gexByStrike[K] || 0;
    return { strike: K, oiTotal, ceOIchg, peOIchg, volumeTotal, ivMomentum, gammaExposure };
  });

  const maxOI = Math.max(...perStrike.map(p => p.oiTotal), 1);
  const maxVol = Math.max(...perStrike.map(p => p.volumeTotal), 1);
  const maxGamma = Math.max(...perStrike.map(p => Math.abs(p.gammaExposure)), 1e-9);
  const maxIVmom = Math.max(...perStrike.map(p => p.ivMomentum), 1e-9);

  for (const p of perStrike) {
    const oiWallPct = p.oiTotal / maxOI;
    const gammaSignal = Math.abs(p.gammaExposure) / maxGamma;
    const ivMomentumPct = p.ivMomentum / maxIVmom;
    const volumeSpikePct = p.volumeTotal / maxVol;

    p.score = Math.round(100 * (0.30 * oiWallPct + 0.25 * gammaSignal + 0.25 * ivMomentumPct + 0.20 * volumeSpikePct));

    const side = p.strike < spot ? 'SUPPORT' : p.strike > spot ? 'RESISTANCE' : 'AT-SPOT';
    const zone = p.gammaExposure > 0 ? 'pin zone — tends to hold' : p.gammaExposure < 0 ? 'breakout-accelerant — moves fast if broken' : 'neutral';
    const buildup = p.peOIchg > p.ceOIchg ? 'put-writing dominant' : p.ceOIchg > p.peOIchg ? 'call-writing dominant' : 'mixed OI flow';

    p.label = side + ' (' + zone + ')';
    p.note = buildup + ', ' + (oiWallPct > 0.6 ? 'strong' : oiWallPct > 0.3 ? 'moderate' : 'weak') + ' OI wall, ' + (p.gammaExposure >= 0 ? 'positive' : 'negative') + ' gamma here';
    p.components = {
      oiWallPct: +(oiWallPct * 100).toFixed(1),
      gammaSignalPct: +(gammaSignal * 100).toFixed(1),
      ivMomentumPct: +(ivMomentumPct * 100).toFixed(1),
      volumeSpikePct: +(volumeSpikePct * 100).toFixed(1)
    };
  }
  return perStrike.sort((a, b) => b.score - a.score);
}

// ---------------- Analyze engine ----------------
async function analyze(idx, expiryParam, opts = {}) {
  const cfg = INDEXES[idx];
  const expiry = expiryParam || nextExpiry(cfg.expiryDow);
  const dte = dteFromExpiry(expiry);
  const T = dte / 365;
  const lookbackMin = Math.max(1, Math.min(60, opts.lookbackMinutes || 5));   // "last 5 min" by default
  const horizonMin = Math.max(1, Math.min(120, opts.projectMinutes || 15));   // how far ahead to project

  const [spot, greeksRes] = await Promise.all([
    getSpot(idx),
    getOptionGreeks(idx, expiry).then(g => ({ ok: true, data: g })).catch(e => ({ ok: false, err: e.message }))
  ]);

  const spotArr = trackSpot(idx, spot);
  const rv = realizedVolPct(spotArr);           // independent, price-action-only vol estimate
  const momentum = momentumPct(spotArr, 20);     // recent short-term % move (existing, for marketBias)

  // Momentum window for Target Price projection — e.g. "spot moved X pts in the
  // last 5 minutes" → extrapolate that rate forward for `horizonMin` minutes.
  const spotWindow = changeOverMinutes(spotArr, lookbackMin, 'price');
  const spotRatePerMin = spotWindow.delta / spotWindow.actualMinutes;
  const projectedSpotMove = +(spotRatePerMin * horizonMin).toFixed(2);
  const projectedSpot = spot + projectedSpotMove;
  const horizonYears = (horizonMin / (60 * 24)) / 365;

  const atm = Math.round(spot / cfg.step) * cfg.step;
  const range = cfg.step * 12; // ATM ± 12 strikes

  let greeksRaw, dataSource;
  if (greeksRes.ok) {
    greeksRaw = greeksRes.data;
    dataSource = 'BROKER_IV';
  } else {
    // Fallback: India VIX se IV estimate + mild smile — Sensex jaise indexes ke liye
    const vix = await getVIX();
    if (!vix) throw new Error('optionGreek unavailable (' + greeksRes.err + ') aur VIX bhi nahi mila');
    greeksRaw = [];
    for (let K = atm - range; K <= atm + range; K += cfg.step) {
      const dist = Math.abs(K - atm) / cfg.step;
      const iv = vix * (1 + 0.02 * dist); // simple smile: OTM pe halki zyada IV
      greeksRaw.push({ strikePrice: K, optionType: 'CE', impliedVolatility: iv, tradeVolume: 0 });
      greeksRaw.push({ strikePrice: K, optionType: 'PE', impliedVolatility: iv * 1.05, tradeVolume: 0 }); // put skew
    }
    dataSource = 'VIX_PROXY_IV (India VIX ' + vix.toFixed(2) + ')';
  }

  // Normalize broker rows
  const rows = [];
  for (const g of greeksRaw) {
    const K = parseFloat(g.strikePrice);
    if (!K || Math.abs(K - atm) > range) continue;
    const type = (g.optionType || '').toUpperCase(); // CE / PE
    if (type !== 'CE' && type !== 'PE') continue;
    const iv = parseFloat(g.impliedVolatility) || 0;
    if (iv <= 0) continue;
    const vol = parseFloat(g.tradeVolume) || 0;
    const key = idx + '|' + expiry + '|' + K + '|' + type;
    const smoothedIV = getSmoothedIV(key, iv); // decoupled from instant/circular LTP-derived IV
    // V2: blend the smoothed broker IV with realized volatility from actual spot
    // price ticks (rv). rv comes from nowhere near the options market, so this
    // keeps fairValue from being a pure function of the market's own IV.
    let modelIV = smoothedIV;
    if (rv != null && rv > 0) {
      const blended = 0.55 * smoothedIV + 0.45 * rv;
      // clamp so a noisy/short rv sample can't send fair value somewhere silly
      modelIV = Math.max(smoothedIV * 0.5, Math.min(smoothedIV * 1.5, blended));
    }
    const own = bsFull(spot, K, T, modelIV / 100, RISK_FREE / 100, DIV_YIELD / 100, type);
    const ivChg = trackIV(key, iv); // rising/falling detection stays on RAW iv, unaffected

    // ---- TARGET PRICE: full BS reprice at the projected future state ----
    // Instead of manually summing delta*dS + 0.5*gamma*dS^2 + vega*dSigma + ...
    // (error-prone: easy to get signs/units wrong for vanna/charm/vomma), we
    // reprice the ENTIRE option at a projected future spot/time/IV. A fresh BS
    // evaluation automatically and exactly reflects delta, gamma, vega, theta,
    // vanna, vomma, charm, color — because those Greeks are literally the
    // derivatives of this same pricing function. This is the more correct way
    // to fold "sab kuch" in, and per-strike IV projection (below) means each
    // strike's own smile/skew trend is respected, not one flat number.
    const ivArr = ivHist.get(key) || [];
    const ivWindow = changeOverMinutes(ivArr, lookbackMin, 'iv');
    const ivRatePerMin = ivWindow.delta / ivWindow.actualMinutes;
    const projectedIVMove = ivRatePerMin * horizonMin; // in IV percentage points
    let projectedIV = modelIV + projectedIVMove;
    projectedIV = Math.max(modelIV * 0.5, Math.min(modelIV * 2, projectedIV)); // sane clamp

    const projT = Math.max(T - horizonYears, 1e-6);
    const targetOwn = bsFull(projectedSpot, K, projT, projectedIV / 100, RISK_FREE / 100, DIV_YIELD / 100, type);

    rows.push({
      strike: K, type, iv: +iv.toFixed(2), volume: vol,
      brokerDelta: parseFloat(g.delta) || own.delta,
      brokerGamma: parseFloat(g.gamma) || own.gamma,
      fairValue: +own.price.toFixed(2),          // small reference number
      targetPrice: +targetOwn.price.toFixed(2),  // headline: projected price after `horizonMin` mins
      targetHorizonMinutes: horizonMin,
      momentumLookbackMinutes: lookbackMin,
      projectedSpotMove,
      projectedIVMove: +projectedIVMove.toFixed(3),
      fairValueIV: +modelIV.toFixed(2), // IV actually used to price fair value (for transparency)
      delta: +own.delta.toFixed(4),
      gamma: +own.gamma.toFixed(6),
      theta: +own.theta.toFixed(2),
      vega: +own.vega.toFixed(2),
      charm: +own.charm.toFixed(5),
      vanna: +own.vanna.toFixed(2),
      vomma: +own.vomma.toFixed(2),
      speed: +(own.speed * 1e6).toFixed(3),  // scaled ×1e6 for readability
      color: +(own.color * 1e6).toFixed(3),  // scaled ×1e6 per day
      zomma: +own.zomma.toFixed(4),
      probITM: +(own.probITM * 100).toFixed(1),
      ivChange: +(ivChg * 100).toFixed(2)    // % change over tracked window
    });
  }

  if (!rows.length) throw new Error('No greek rows for ' + idx + ' ' + expiry);

  // ---- NSE OI merge (sirf NIFTY, best-effort) ----
  let oiSource = 'NONE';
  if (idx === 'NIFTY' && dataSource === 'BROKER_IV') {
    const oiMap = await getNSEOI(expiry);
    if (oiMap) {
      oiSource = 'NSE';
      for (const r of rows) {
        const o = oiMap[r.strike];
        if (o) { r.oi = r.type === 'CE' ? o.ceOI : o.peOI; r.oiChange = r.type === 'CE' ? o.ceOIchg : o.peOIchg; }
        else { r.oi = 0; r.oiChange = 0; }
      }
    }
  }

  // ---- REAL market LTP fetch (genuinely independent of fairValue) ----
  // This is the actual traded price from Angel's quote API — NOT derived from
  // our model. edge = fairValue − ltp tells you if the option looks cheap/rich
  // vs our model, which is the whole point of a "fair value" feature.
  if (dataSource === 'BROKER_IV') {
    try {
      const ltpMap = await getOptionLTPs(idx, expiry, rows.map(r => ({ strike: r.strike, type: r.type })));
      for (const r of rows) {
        const ltp = ltpMap[r.strike + '|' + r.type];
        if (ltp != null && ltp > 0) {
          r.ltp = +ltp.toFixed(2);
          r.ltpSource = 'REAL';
          r.edge = +(r.fairValue - r.ltp).toFixed(2);
          r.edgePct = +((r.edge / r.ltp) * 100).toFixed(1);
        } else {
          r.ltp = null; r.ltpSource = 'UNAVAILABLE'; r.edge = null; r.edgePct = null;
        }
      }
    } catch (e) {
      console.log('Real LTP fetch failed, showing model fairValue only:', e.message);
      for (const r of rows) { r.ltp = null; r.ltpSource = 'UNAVAILABLE'; r.edge = null; r.edgePct = null; }
    }
  } else {
    for (const r of rows) { r.ltp = null; r.ltpSource = 'UNAVAILABLE'; r.edge = null; r.edgePct = null; }
  }

  // Max Pain (OI available hone par)
  let maxPain = null;
  if (oiSource === 'NSE') {
    let best = null;
    const strikes = [...new Set(rows.map(r => r.strike))];
    for (const S of strikes) {
      let pain = 0;
      for (const r of rows) {
        if (!r.oi) continue;
        if (r.type === 'CE') pain += r.oi * Math.max(S - r.strike, 0);
        else pain += r.oi * Math.max(r.strike - S, 0);
      }
      if (best === null || pain < best.pain) best = { strike: S, pain };
    }
    if (best) maxPain = best.strike;
  }

  // IV smile / ATM IV
  const atmRows = rows.filter(r => r.strike === atm);
  const atmIV = atmRows.length ? atmRows.reduce((s, r) => s + r.iv, 0) / atmRows.length : rows[0].iv;
  const ceIVs = rows.filter(r => r.type === 'CE').sort((a, b) => a.strike - b.strike);
  const peIVs = rows.filter(r => r.type === 'PE').sort((a, b) => a.strike - b.strike);
  const skew = (peIVs.length && ceIVs.length)
    ? +(peIVs[0].iv - ceIVs[ceIVs.length - 1].iv).toFixed(2) : 0; // OTM PE IV − OTM CE IV

  // Expected move (1 SD) till expiry
  const expMove = +(spot * (atmIV / 100) * Math.sqrt(T)).toFixed(1);

  // GEX per strike: OI-based (asli) jab NSE OI mile, warna volume proxy
  const gexByStrike = {};
  let totalGex = 0;
  for (const r of rows) {
    const w = oiSource === 'NSE' ? Math.max(r.oi || 0, 0) : Math.max(r.volume, 1);
    const g = r.gamma * w * cfg.lot * spot * (r.type === 'CE' ? 1 : -1);
    gexByStrike[r.strike] = (gexByStrike[r.strike] || 0) + g;
    totalGex += g;
  }
  const gexRegime = totalGex >= 0 ? 'POSITIVE' : 'NEGATIVE';

  // Level Confluence Score — every strike scored on OI wall + gamma regime + IV momentum + volume
  const allLevels = computeLevelConfluence(rows, gexByStrike, spot);
  const keyLevels = allLevels.slice(0, 8);

  // PCR: OI-based prefer, warna volume
  const ceVol = rows.filter(r => r.type === 'CE').reduce((s, r) => s + r.volume, 0);
  const peVol = rows.filter(r => r.type === 'PE').reduce((s, r) => s + r.volume, 0);
  const ceOI = rows.filter(r => r.type === 'CE').reduce((s, r) => s + (r.oi || 0), 0);
  const peOI = rows.filter(r => r.type === 'PE').reduce((s, r) => s + (r.oi || 0), 0);
  let pcr = oiSource === 'NSE' && ceOI > 0 ? +(peOI / ceOI).toFixed(2) : (ceVol > 0 ? +(peVol / ceVol).toFixed(2) : 0);
  let gexOut = gexRegime;
  if (dataSource !== 'BROKER_IV') { gexOut = 'N/A'; pcr = null; }

  // OI change sums (for bias engine's put-writing vs call-writing read)
  let ceOIchgSum = null, peOIchgSum = null;
  if (oiSource === 'NSE') {
    ceOIchgSum = rows.filter(r => r.type === 'CE').reduce((s, r) => s + (r.oiChange || 0), 0);
    peOIchgSum = rows.filter(r => r.type === 'PE').reduce((s, r) => s + (r.oiChange || 0), 0);
  }

  const marketBias = computeMarketBias({ pcr, skew, gexRegime: gexOut, spot, maxPain, momentum, ceOIchgSum, peOIchgSum });

  // ---- Gamma Blast Score (0–100) per strike ----
  const maxGamma = Math.max(...rows.map(r => r.gamma));
  for (const r of rows) {
    let s = 0;
    s += 30 * (r.gamma / maxGamma);                                   // gamma peak
    const distATM = Math.abs(r.strike - spot) / (cfg.step * 4);
    s += 20 * Math.max(0, 1 - distATM);                               // near ATM
    if (dte <= 1) s += 20; else if (dte <= 2) s += 14; else if (dte <= 3) s += 7; // DTE
    if (r.ivChange > 0.5) s += 10; else if (r.ivChange > 0) s += 5;   // IV rising
    if (gexRegime === 'NEGATIVE') s += 10;                            // dealer short gamma
    const volRank = r.volume / Math.max(...rows.map(x => x.volume), 1);
    const oiRank = oiSource === 'NSE' ? (r.oi || 0) / Math.max(...rows.map(x => x.oi || 0), 1) : 0;
    s += 10 * Math.max(volRank, oiRank);                              // activity / OI concentration
    r.blastScore = Math.round(Math.min(s, 100));
    r.blastZone = r.blastScore >= 70 ? 'HIGH' : r.blastScore >= 50 ? 'ELEVATED' : 'LOW';
  }

  rows.sort((a, b) => a.strike - b.strike || (a.type < b.type ? -1 : 1));
  const ranked = [...rows].sort((a, b) => b.blastScore - a.blastScore);
  const bestCE = ranked.find(r => r.type === 'CE');
  const bestPE = ranked.find(r => r.type === 'PE');

  // Cheap OTM candidates (₹1–₹20 premium) — where 10x/20x/50x moves actually happen
  const cheapBlastCandidates = scoreCheapCandidates(rows, spot, cfg, dte, gexRegime, expMove, 1, 20);
  // Bias the CE/PE pool towards marketBias.suggestedSide when there's real conviction
  const cheapBlastFiltered = marketBias.suggestedSide === 'NEUTRAL'
    ? cheapBlastCandidates
    : [
        ...cheapBlastCandidates.filter(r => r.type === marketBias.suggestedSide),
        ...cheapBlastCandidates.filter(r => r.type !== marketBias.suggestedSide)
      ];

  // Auto win-rate logging: resolve any earlier due predictions using this call's
  // fresh data, then log new predictions for the current best picks.
  await checkAndResolvePredictions(idx, rows, spot);
  if (bestCE) maybeLogPrediction(idx, expiry, bestCE, spot, horizonMin, marketBias);
  if (bestPE) maybeLogPrediction(idx, expiry, bestPE, spot, horizonMin, marketBias);
  if (cheapBlastFiltered[0]) maybeLogPrediction(idx, expiry, cheapBlastFiltered[0], spot, horizonMin, marketBias);

  return {
    success: true,
    index: idx, spot: +spot.toFixed(2), atm, expiry,
    dte: +dte.toFixed(3),
    minutesToExpiry: Math.round(dte * 24 * 60),
    atmIV: +atmIV.toFixed(2), skew, expectedMove: expMove,
    rangeLow: +(spot - expMove).toFixed(0), rangeHigh: +(spot + expMove).toFixed(0),
    realizedVol: rv != null ? +rv.toFixed(2) : null, momentum: +momentum.toFixed(3),
    targetProjection: {
      momentumLookbackMinutes: lookbackMin,
      targetHorizonMinutes: horizonMin,
      spotMoveObservedInLookback: +spotWindow.delta.toFixed(2),
      projectedSpotMove,
      projectedSpot: +projectedSpot.toFixed(2),
      note: 'targetPrice per strike = full option reprice at (spot + projected move, time - horizon, IV + projected drift). Extrapolation, not a promise — momentum can reverse.'
    },
    gexRegime: gexOut, totalGex: Math.round(totalGex), pcr,
    lot: cfg.lot,
    dataSource, oiSource, maxPain,
    marketBias,
    bestCE, bestPE,
    topBlast: ranked.slice(0, 6),
    cheapBlastCandidates: cheapBlastFiltered,
    keyLevels,
    allLevels,
    chain: rows,
    riskFree: RISK_FREE, divYield: DIV_YIELD,
    generatedAt: new Date().toISOString()
  };
}

// ---------------- Routes ----------------
app.get('/', (req, res) => res.json({
  app: 'Gamma X Backend v2', ok: true,
  whatsNew: [
    'targetPrice per strike = momentum-projected Black-Scholes reprice (5min lookback / 15min horizon by default, configurable via ?lookbackMinutes & ?projectMinutes)',
    'Auto win-rate logging to Google Sheet: set SHEET_WEBHOOK_URL env var to an Apps Script Web App URL — predictions + resolved outcomes get logged automatically, no manual work',
    'fairValue now uses model IV (smoothed broker IV + realized vol blend) — no longer circular with LTP',
    'chain[].ltp is the REAL traded market price (Angel scrip master + bulk quote), independent of fairValue',
    'chain[].edge / edgePct = fairValue - ltp, a genuine mispricing signal',
    'marketBias: composite -100..100 bullish/bearish tilt with suggestedSide (CE/PE) and human-readable notes',
    'cheapBlastCandidates: top ₹1-₹20 premium OTM strikes ranked for gamma-blast potential, with illustrative target1SigmaMultiple/target2SigmaMultiple'
  ],
  endpoints: ['/health', '/spot', '/analyze?index=NIFTY|SENSEX[&expiry=07JUL2026]', '/nifty-spot (legacy)']
}));

app.get('/health', async (req, res) => {
  try { await ensureSession(); res.json({ success: true, loggedIn: !!session.jwt, time: new Date().toISOString() }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Safe diagnostics: values kabhi nahi dikhata, sirf length/format check karta hai
app.get('/debug', (req, res) => {
  let totpOk = false, totpErr = null, code = null;
  try { code = authenticator.generate(TOTP_SECRET); totpOk = !!code; }
  catch (e) { totpErr = e.message; }
  res.json({
    clientCode: { set: !!CLIENT_CODE, length: CLIENT_CODE.length },
    pin: { set: !!PIN, length: PIN.length, looksLikePin: /^\d{4}$/.test(PIN) },
    apiKey: { set: !!API_KEY, length: API_KEY.length },
    totpSecret: {
      set: !!TOTP_SECRET, length: TOTP_SECRET.length,
      validBase32: /^[A-Z2-7]+=*$/.test(TOTP_SECRET),
      generatesCode: totpOk, error: totpErr,
      hint: TOTP_SECRET.length < 16 ? 'Secret bahut chhota hai — 6-digit code nahi, QR ke neeche wala LAMBA code chahiye' : 'Length theek lagti hai'
    }
  });
});

app.get('/spot', async (req, res) => {
  try {
    const [nifty, sensex] = await Promise.allSettled([getSpot('NIFTY'), getSpot('SENSEX')]);
    res.json({
      success: true,
      nifty: nifty.status === 'fulfilled' ? nifty.value : null,
      sensex: sensex.status === 'fulfilled' ? sensex.value : null
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Legacy route (old PWAs use this)
app.get('/nifty-spot', async (req, res) => {
  try {
    const [nifty, sensex] = await Promise.allSettled([getSpot('NIFTY'), getSpot('SENSEX')]);
    res.json({
      success: true,
      spot: nifty.status === 'fulfilled' ? nifty.value : null,
      nifty: nifty.status === 'fulfilled' ? nifty.value : null,
      sensex: sensex.status === 'fulfilled' ? sensex.value : null
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/analyze', async (req, res) => {
  try {
    const idx = (req.query.index || 'NIFTY').toUpperCase();
    if (!INDEXES[idx]) return res.status(400).json({ success: false, error: 'index must be NIFTY or SENSEX' });
    const opts = {
      lookbackMinutes: req.query.lookbackMinutes ? parseFloat(req.query.lookbackMinutes) : 5,
      projectMinutes: req.query.projectMinutes ? parseFloat(req.query.projectMinutes) : 15
    };
    const data = await analyze(idx, req.query.expiry ? req.query.expiry.toUpperCase() : null, opts);
    res.json(data);
  } catch (e) {
    console.error('analyze error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// Manual levels (e.g. your own hand-drawn historical lines) get matched to the
// nearest strike and scored against TODAY's live confluence data.
// POST body: { "index": "NIFTY", "levels": [24440, 24384.39, 24462.08] }
app.post('/level-score', async (req, res) => {
  try {
    const idx = (req.body.index || 'NIFTY').toUpperCase();
    if (!INDEXES[idx]) return res.status(400).json({ success: false, error: 'index must be NIFTY or SENSEX' });
    const levels = Array.isArray(req.body.levels) ? req.body.levels.map(Number).filter(n => !isNaN(n)) : [];
    if (!levels.length) return res.status(400).json({ success: false, error: 'levels array required, e.g. {"levels":[24440,24384.39]}' });

    const cfg = INDEXES[idx];
    const data = await analyze(idx, req.body.expiry ? req.body.expiry.toUpperCase() : null, {});

    const matched = levels.map(lv => {
      const nearestStrike = Math.round(lv / cfg.step) * cfg.step;
      const found = data.allLevels.find(l => l.strike === nearestStrike);
      return {
        inputLevel: lv,
        nearestStrike,
        distanceFromStrike: +(lv - nearestStrike).toFixed(2),
        confluenceScore: found ? found.score : null,
        label: found ? found.label : 'strike outside current scanned range',
        components: found ? found.components : null,
        note: found ? found.note : null
      };
    }).sort((a, b) => (b.confluenceScore || 0) - (a.confluenceScore || 0));

    res.json({ success: true, index: idx, spot: data.spot, expiry: data.expiry, generatedAt: data.generatedAt, matched });
  } catch (e) {
    console.error('level-score error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.listen(PORT, () => console.log('🚀 Gamma X backend on :' + PORT));
