'use strict';
// UseCodeAlex server.
// Serves the site, keeps the admin settings in one place for every visitor,
// signs people in with Kick, checks if Alex is live, pulls casino wagers,
// and closes each race on time (payout list + next race).
//
// Node 20+ only, no npm packages. Settings come from a .env file next to this one.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

loadEnv(path.join(__dirname, '.env'));

const { Store } = require('./lib/store');
const { Kick } = require('./lib/kick');
const { make } = require('./lib/casinos/generic');
const rugsPartner = require('./lib/casinos/rugs');
const R = require('./lib/races');
const { Rounds } = require('./lib/rounds');
const { Media } = require('./lib/media');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const SITE_URL = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SECRET = process.env.SESSION_SECRET || '';
const DEV_LOGIN = process.env.DEV_LOGIN === '1';
const ROOT = path.join(__dirname, '..');
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const CHAT_MIN = Math.max(0, Number(process.env.GIVEAWAY_CHAT_MINUTES || 10)); // minutes of chatting before a giveaway entry counts
const POLL_MS = Math.max(30_000, Number(process.env.POLL_SECONDS || 120) * 1000);

if (!SECRET || SECRET.length < 32) {
  console.error('SESSION_SECRET must be set in server/.env (at least 32 random characters). See .env.example.');
  process.exit(1);
}
if (DEV_LOGIN && /^https:/.test(SITE_URL)) {
  console.error('DEV_LOGIN=1 is for testing on your own computer only. Remove it from .env on the live server.');
  process.exit(1);
}

const db = new Store(DATA);
const kick = new Kick({
  clientId: process.env.KICK_CLIENT_ID,
  clientSecret: process.env.KICK_CLIENT_SECRET,
  redirectUri: SITE_URL + '/auth/kick/callback',
});
// Rugs.fun: the Partner API (XP-based) when RUGS_PARTNER_KEY is set, otherwise the generic adapter.
const CASINOS = { vega: make('VEGA'), rugs: process.env.RUGS_PARTNER_KEY ? rugsPartner.make(db, (...a) => log(...a)) : make('RUGS') };
const give = new Rounds(db, { chat: (t) => botSay(t), eligible: (k) => eligible(k), firstChat: (k) => firstChatAt(k), chatMin: CHAT_MIN, log: (...a) => log(...a) });

// ---------- helpers ----------
function loadEnv(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const media = new Media(path.join(path.dirname(DATA), 'media'), (...a) => log(...a));
const b64u = (s) => Buffer.from(s).toString('base64url');
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

function setSession(res, sess) {
  const body = b64u(JSON.stringify({ ...sess, exp: Date.now() + 30 * R.DAY }));
  cookie(res, 'uca_s', body + '.' + sign(body), 30 * 86400);
}
function getSession(req) {
  const c = parseCookies(req).uca_s;
  if (!c) return null;
  const [body, mac] = c.split('.');
  if (!body || !mac) return null;
  const good = sign(body);
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString());
    return s.exp > Date.now() ? s : null;
  } catch (_) { return null; }
}
function cookie(res, name, val, maxAge) {
  const secure = /^https:/.test(SITE_URL) ? '; Secure' : '';
  const prev = res.getHeader('Set-Cookie') || [];
  res.setHeader('Set-Cookie', [].concat(prev, `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`));
}
function parseCookies(req) {
  const out = {};
  for (const p of String(req.headers.cookie || '').split(';')) {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return out;
}
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...extra,
  });
  res.end(buf);
}
const json = (res, code, obj) => send(res, code, obj, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
function redirect(res, to) {
  res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
  res.end();
}
function readBody(req, limit = 1_000_000) {
  return new Promise((ok, bad) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { bad(Object.assign(new Error('Too large'), { code: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      try { ok(parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {}); }
      catch (_) { bad(Object.assign(new Error('Bad JSON'), { code: 400 })); }
    });
    req.on('error', bad);
  });
}
function readRaw(req, limit = 256_000) {
  return new Promise((ok, bad) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { bad(Object.assign(new Error('Too large'), { code: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', bad);
  });
}
// Only send people back to pages on this site after sign-in.
function safeNext(n) {
  n = String(n || '/');
  return n.startsWith('/') && !n.startsWith('//') ? n : '/';
}

// ---------- site config ----------
function pub() { return db.get('pub', null); } // { cfg, at, by, rev }
function roleOf(kickName) {
  const p = pub();
  if (!p || !kickName) return null;
  const owner = (process.env.OWNER_KICK || 'alexx').toLowerCase();
  if (kickName.toLowerCase() === owner) return 'Owner';
  const m = ((p.cfg.players || {}).mods || []).find((x) => String(x.kick).toLowerCase() === kickName.toLowerCase());
  return m ? m.role : null;
}
// Before anything is published, only the owner can sign in to the admin.
function roleOrOwner(kickName) {
  if (!kickName) return null;
  if (!pub()) return kickName.toLowerCase() === (process.env.OWNER_KICK || 'alexx').toLowerCase() ? 'Owner' : null;
  return roleOf(kickName);
}
// What visitors get: no admin list, and every player name masked (Da***x), including
// names Alex typed or imported by hand.
function publicCfg(cfg) {
  const c = JSON.parse(JSON.stringify(cfg));
  if (c.players) c.players = { autoApprove: false, mods: [], links: [] };
  const mk = (n) => (n == null || n === '' || n === '—' ? n : R.mask(n));
  for (const race of Object.keys(c.races || {})) {
    const rc = c.races[race];
    if (Array.isArray(rc.board)) rc.board = rc.board.map((x) => [mk(x[0]), x[1]]);
    if (rc.adj) rc.adj = Object.fromEntries(Object.entries(rc.adj).map(([k, v]) => [mk(k), v]));
    if (Array.isArray(rc.hidden)) rc.hidden = rc.hidden.map(mk);
    if (rc.star && rc.star.name) rc.star.name = mk(rc.star.name);
  }
  for (const race of Object.keys(c.payouts || {})) for (const x of c.payouts[race] || []) for (const w of x.rows || []) w.nm = mk(w.nm);
  for (const race of Object.keys(c.weekly || {})) for (const w of c.weekly[race] || []) w.nm = mk(w.nm);
  return c;
}
function savePub(cfg, by) {
  const p = pub();
  const rev = (p ? p.rev : 0) + 1;
  db.set('pub', { cfg, at: Date.now(), by, rev });
  if (by !== 'auto') {
    const h = db.get('hist', []);
    h.unshift({ at: Date.now(), by, cfg });
    db.set('hist', h.slice(0, 10));
  }
  return rev;
}

// One-off fix: the old Discord invite expired. Swap it in the published settings so Alex doesn't have to.
(function swapDiscord() {
  const OLD = 'https://discord.gg/UC9ABjgP', NEW = 'https://discord.gg/U5HHBWGQwK';
  const p = db.get('pub', null);
  const so = p && p.cfg && p.cfg.site && p.cfg.site.socials;
  if (so && so.dc === OLD) {
    const cfg = JSON.parse(JSON.stringify(p.cfg));
    cfg.site.socials.dc = NEW;
    savePub(cfg, 'auto');
    console.log(new Date().toISOString(), '[site] Discord link updated to ' + NEW);
  }
})();

// ---------- live data (Kick + casinos) ----------
const live = db.get('live', { boards: { vega: null, rugs: null }, totals: { vega: null, rugs: null }, kick: { ok: false, live: false }, at: 0, errors: {} });
function saveLive() { live.at = Date.now(); db.set('live', live); }
// Full usernames stay on the server (payouts, Alex's tips). Visitors only ever get masked names.
const full = db.get('fullBoards', { vega: null, rugs: null });

let subsAt = 0;
let kickBusy = null;
// Only one Kick check at a time; callers that arrive mid-check wait for that one.
function pollKick() {
  if (!kickBusy) kickBusy = pollKickNow().finally(() => { kickBusy = null; });
  return kickBusy;
}
async function pollKickNow() {
  if (!kick.configured) return;
  const p = pub();
  const url = (p && p.cfg.site && p.cfg.site.socials && p.cfg.site.socials.kick) || 'https://kick.com/alexx';
  const slug = url.replace(/\/+$/, '').split('/').pop();
  try {
    const c = await kick.channel(slug);
    if (c.live && !live.kick.live) streamStarted('api');
    live.kick = { ok: true, ...c };
    delete live.errors.kick;
    if (c.id && process.env.KICK_WEBHOOKS !== 'off' && (!subsAt || Date.now() - subsAt > 30 * 60_000)) {
      subsAt = Date.now();
      kick.ensureSubscriptions(c.id)
        .then((added) => { delete live.errors.webhook; if (added.length) log('[kick] subscribed to', added.join(', ')); })
        .catch((e) => { live.errors.webhook = e.message; log('[kick]', e.message); });
    }
  } catch (e) {
    live.errors.kick = e.message;
    log('[kick]', e.message);
  }
  saveLive();
}

const casinoBusy = {};
// Only one pull per casino at a time; callers that arrive mid-pull share its result.
function pollCasino(race) {
  if (!casinoBusy[race]) casinoBusy[race] = pollCasinoNow(race).finally(() => { casinoBusy[race] = null; });
  return casinoBusy[race];
}
async function pollCasinoNow(race) {
  const ad = CASINOS[race];
  const p = pub();
  if (!ad.configured || !p) return null;
  const rc = p.cfg.races[race];
  const end = Date.parse(rc.end);
  if (isNaN(end)) return null;
  // Before the race's start date nothing counts: empty board, no calls to the casino.
  const st = Date.parse(rc.start || '');
  if (!isNaN(st) && Date.now() < st) {
    full[race] = [];
    db.set('fullBoards', full);
    live.boards[race] = [];
    live.totals[race] = 0;
    delete live.errors[race];
    saveLive();
    return full[race];
  }
  try {
    const winStart = Math.max(R.startOf(end, rc.period), isNaN(st) ? 0 : st);
    const { rows, total } = await ad.fetchBoard({ start: winStart, end: Math.min(Date.now(), end), raceEnd: end });
    full[race] = rows.slice(0, 200).map((r) => [String(r[0]), Math.round(r[1] * 100) / 100]);
    db.set('fullBoards', full);
    live.boards[race] = full[race].map((r) => [R.mask(r[0]), r[1]]);
    live.totals[race] = Math.round(total * 100) / 100;
    delete live.errors[race];
    log('[' + race + '] pulled ' + rows.length + ' players, $' + live.totals[race]);
    if (wk.start && wk.noData && wk.noData[race]) {
      wk.base[race] = race === 'vega' ? amounts(full[race]) : ranks(full[race]);
      wk.noData[race] = false;
      db.set('week', wk);
    }
    updateStars();
    saveLive();
    if (race === 'rugs' && CASINOS.rugs.tips) checkTips().catch((e) => log('[tips]', e.message));
    return full[race];
  } catch (e) {
    live.errors[race] = e.message;
    saveLive();
    log('[' + race + ']', e.message);
    return null;
  }
}

// ---------- Rugs.fun tips: mark winners paid automatically ----------
// When Alex tips a race winner (or a giveaway winner's saved Rugs.fun name) on Rugs.fun,
// the tip shows in the Partner API and the site marks that winner paid.
let tipsState = 'unknown'; // unknown | ok | not-partner | error
let tipsAt = 0;
async function checkTips() {
  if (Date.now() - tipsAt < 100_000) return;
  const p = pub();
  if (!p) return;
  const pays = ((p.cfg.payouts || {}).rugs || []).filter((x) => x.at && x.rows.some((w) => !w.paid));
  const ga = give.admin();
  const gwin = [];
  for (const r of [ga.cur, ...(ga.hist || [])]) {
    if (!r) continue;
    for (const w of r.winners || []) if (!w.paid && namesOf(w.kick).rugs) gwin.push({ id: r.id, kick: w.kick, rugs: namesOf(w.kick).rugs, at: Date.parse(w.at) || 0 });
  }
  if (!pays.length && !gwin.length) return;
  tipsAt = Date.now();
  const tips = await CASINOS.rugs.tips(100);
  if (tips === null) { tipsState = 'not-partner'; return; }
  tipsState = 'ok';
  const used = new Set();
  const take = (name, after) => {
    const t = tips.find((x, i) => !used.has(i) && x.name && x.name.toLowerCase() === String(name).toLowerCase() && x.at >= after && used.add(i));
    return t || null;
  };
  let changed = false;
  const cfg = JSON.parse(JSON.stringify(p.cfg));
  for (const x of (cfg.payouts.rugs || [])) {
    if (!x.at) continue;
    for (const w of x.rows) {
      if (w.paid) continue;
      const t = take(w.nm, x.at - 60_000);
      if (t) {
        w.paid = true;
        w.tx = 'Tipped $' + t.usd.toFixed(2) + ' on Rugs.fun (auto)';
        w.at = new Date(t.at).toISOString();
        changed = true;
        log('[tips] ' + w.nm + ' marked paid');
      }
    }
  }
  if (changed) savePub(cfg, 'auto');
  for (const g of gwin) {
    const t = take(g.rugs, g.at - 60_000);
    if (t) { give.setPaid(g.id, g.kick, true, 'Tipped $' + t.usd.toFixed(2) + ' on Rugs.fun (auto)'); log('[tips] giveaway winner @' + g.kick + ' marked paid'); }
  }
}

// ---------- Star / Survivor of the Week ----------
// Weeks run Monday 00:00 to Sunday 23:59 UTC. We snapshot the race board when a week starts,
// then: Vega star = most wagered since the snapshot; Rugs.fun survivor = most places climbed.
function weekStart(t = Date.now()) {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
}
function isoWeek(t) {
  const d = new Date(t + 3 * R.DAY); // Thursday of that week decides the ISO week
  const y = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.ceil(((d - y) / R.DAY + 1) / 7);
}
let wk = db.get('week', null) || { start: 0, base: { vega: {}, rugs: {} }, carry: { vega: {}, rugs: {} } };
const amounts = (rows) => Object.fromEntries((rows || []).map((r) => [r[0], +r[1] || 0]));
const ranks = (rows) => Object.fromEntries((rows || []).map((r, i) => [r[0], i + 1]));
function weeklyLeader(race) {
  const rows = full[race];
  if (!Array.isArray(rows) || !rows.length) return null;
  if (race === 'vega') {
    const base = wk.base.vega, carry = wk.carry.vega;
    const tot = {};
    for (const [n, w] of rows) tot[n] = (carry[n] || 0) + (w - (base[n] || 0));
    for (const n in carry) if (!(n in tot)) tot[n] = carry[n];
    const best = Object.entries(tot).sort((a, b) => b[1] - a[1])[0];
    return best && best[1] > 0 ? { nm: best[0], v: Math.round(best[1] * 100) / 100 } : null;
  }
  const base = wk.base.rugs, fresh = Object.keys(base).length + 1;
  let best = null;
  rows.forEach(([n], i) => {
    const climb = (base[n] || fresh) - (i + 1);
    if (climb > 0 && (!best || climb > best.c)) best = { nm: n, c: climb };
  });
  return best ? { nm: best.nm, v: '+' + best.c } : null;
}
function updateStars() {
  live.star = { vega: weeklyLeader('vega'), rugs: weeklyLeader('rugs') }; // full names; masked in /api/live
}
let weekBusy = false;
async function weekClock() {
  const s = weekStart();
  if (wk.start === s || weekBusy) return;
  weekBusy = true;
  try {
    if (wk.start) {
      // Close last week with the freshest numbers.
      await pollCasino('vega');
      await pollCasino('rugs');
      updateStars();
      const p = pub();
      if (p) {
        const cfg = JSON.parse(JSON.stringify(p.cfg));
        let changed = false;
        for (const race of ['vega', 'rugs']) {
          const st = live.star[race];
          if (!st || (cfg.races[race].star && cfg.races[race].star.auto === false)) continue;
          cfg.weekly = cfg.weekly || {};
          cfg.weekly[race] = cfg.weekly[race] || [];
          cfg.weekly[race].unshift({ wk: 'Week ' + isoWeek(wk.start), nm: st.nm, v: race === 'vega' ? '$' + Math.round(st.v).toLocaleString('en-US') : st.v + ' places' });
          cfg.weekly[race] = cfg.weekly[race].slice(0, 52);
          changed = true;
          log(`[week] ${race} week ${isoWeek(wk.start)} winner ${st.nm}`);
        }
        if (changed) savePub(cfg, 'auto');
      }
    }
    // If a casino had no data yet, take its starting snapshot from the first data we get.
    wk = { start: s, base: { vega: amounts(full.vega), rugs: ranks(full.rugs) }, carry: { vega: {}, rugs: {} }, noData: { vega: !Array.isArray(full.vega), rugs: !Array.isArray(full.rugs) } };
    db.set('week', wk);
    updateStars();
    saveLive();
  } catch (e) {
    log('[week]', e.message);
  } finally {
    weekBusy = false;
  }
}

// ---------- race clock ----------
let closing = false;
async function raceClock() {
  const p = pub();
  if (!p || closing) return;
  closing = true;
  try {
    let changed = false;
    const cfg = JSON.parse(JSON.stringify(p.cfg));
    // A race whose start date just arrived: begin from $0 right now (Rugs.fun takes its XP baseline here).
    const started = db.get('raceStarted', {});
    for (const race of ['vega', 'rugs']) {
      const st = Date.parse(cfg.races[race].start || '');
      if (isNaN(st) || Date.now() < st || started[race] === cfg.races[race].start) continue;
      started[race] = cfg.races[race].start;
      db.set('raceStarted', started);
      if (CASINOS[race].startNow) CASINOS[race].startNow();
      full[race] = []; live.boards[race] = CASINOS[race].configured ? [] : null; live.totals[race] = CASINOS[race].configured ? 0 : null;
      log('[clock] ' + race + ' race started');
      await pollCasino(race);
    }
    for (const race of ['vega', 'rugs']) {
      const rc = cfg.races[race];
      let end = Date.parse(rc.end);
      if (isNaN(end) || Date.now() < end) continue;
      // Final numbers: one last pull from the casino, otherwise the manual board.
      let rows = await pollCasino(race);
      if (!rows) rows = (rc.board || []).map((x) => [String(x[0]), +x[1] || 0]);
      const board = R.finalBoard(rows, rc);
      const prizes = (rc.prizes || []).map((x) => +x || 0);
      const winners = prizes.map((pz, i) => (board[i] ? { nm: board[i][0], w: board[i][1], p: pz, paid: false, tx: '', at: '' } : null)).filter(Boolean);
      cfg.payouts = cfg.payouts || {};
      cfg.payouts[race] = cfg.payouts[race] || [];
      if (winners.length) cfg.payouts[race].unshift({ m: R.label(race, end, rc.period), at: Date.now(), rows: winners });
      // Keep this week's progress across the race reset.
      if (race === 'vega') {
        for (const [n, w] of rows.map((x) => [String(x[0]), +x[1] || 0])) wk.carry.vega[n] = (wk.carry.vega[n] || 0) + (w - (wk.base.vega[n] || 0));
        wk.base.vega = {};
      } else {
        wk.base.rugs = {};
      }
      db.set('week', wk);
      // Next race: same length, starting where this one ended.
      while (end <= Date.now()) end = R.nextEnd(end, rc.period);
      rc.end = new Date(end).toISOString();
      rc.board = null;
      rc.adj = {};
      rc.total = 0;
      if (CASINOS[race].newRace) CASINOS[race].newRace();
      live.boards[race] = CASINOS[race].configured ? [] : null;
      full[race] = CASINOS[race].configured ? [] : null;
      db.set('fullBoards', full);
      live.totals[race] = CASINOS[race].configured ? 0 : null;
      changed = true;
      log(`[clock] ${race} race closed: ${winners.length} winners saved, next race ends ${rc.end}`);
    }
    if (changed) { savePub(cfg, 'auto'); saveLive(); }
  } catch (e) {
    log('[clock]', e.message);
  } finally {
    closing = false;
  }
}

// ---------- members + chat activity ----------
// Anyone can join: sign in with Kick once on the site, then chat in Alex's stream.
// A giveaway entry counts once your first chat message this stream is CHAT_MIN minutes old.
const members = db.get('members', {}); // lowercased kick -> { kick, at }
function addMember(kickName) {
  const k = String(kickName).toLowerCase();
  if (!members[k]) { members[k] = { kick: kickName, at: new Date().toISOString() }; db.set('members', members); }
}
const isMember = (kickName) => !!members[String(kickName || '').toLowerCase()];
// Casino usernames viewers save for tips. Saved instantly, no approval; each name belongs to one Kick account.
const CASINO_NAME = /^[\w.\-]{3,32}$/;
function namesOf(kickName) {
  const m = members[String(kickName || '').toLowerCase()];
  return { vega: (m && m.vega) || '', rugs: (m && m.rugs) || '' };
}
function saveNames(kickName, body) {
  addMember(kickName);
  const me = members[String(kickName).toLowerCase()];
  const out = {};
  for (const race of ['vega', 'rugs']) {
    if (!(race in body)) continue;
    const v = String(body[race] || '').trim().replace(/^@/, '');
    if (v && !CASINO_NAME.test(v)) throw Object.assign(new Error((race === 'vega' ? 'Vega' : 'Rugs.fun') + ' username: 3 to 32 letters, numbers, dots, dashes or underscores.'), { code: 400 });
    if (v) {
      const taken = Object.values(members).find((m) => m !== me && String(m[race] || '').toLowerCase() === v.toLowerCase());
      if (taken) throw Object.assign(new Error('That ' + (race === 'vega' ? 'Vega' : 'Rugs.fun') + ' username is already used. If it is yours, message Alex.'), { code: 409 });
    }
    out[race] = v;
  }
  Object.assign(me, out, { namesAt: new Date().toISOString() });
  db.set('members', members);
  return namesOf(kickName);
}

let chat = db.get('chat', null) || { stream: 0, first: {} }; // first chat time per viewer, this stream
let chatDirty = false;
function streamStarted(src) {
  // Keep anyone who started chatting in the last 5 minutes (the live signal can lag the first messages).
  const keep = {};
  for (const [k, t] of Object.entries(chat.first)) if (Date.now() - t < 5 * 60_000) keep[k] = t;
  chat = { stream: Date.now(), first: keep };
  db.set('chat', chat);
  chatDirty = false;
  log('[chat] new stream (' + src + '), chat timers reset');
}
function sawChat(kickName) {
  const k = String(kickName || '').toLowerCase();
  if (!k || chat.first[k]) return;
  chat.first[k] = Date.now();
  chatDirty = true;
}
function firstChatAt(kickName) {
  const t = chat.first[String(kickName || '').toLowerCase()];
  return t ? new Date(t).toISOString() : null;
}
// true, or a short reason why the entry doesn't count (shown in the admin log)
function eligible(kickName) {
  if (DEV_LOGIN && devLinked.has(String(kickName).toLowerCase())) return true;
  if (!isMember(kickName)) return 'not signed in on the site';
  const t = chat.first[String(kickName).toLowerCase()];
  if (!t || Date.now() - t < CHAT_MIN * 60_000) return 'chatting under ' + CHAT_MIN + ' min';
  return true;
}
function chatStatus(kickName) {
  const t = chat.first[String(kickName || '').toLowerCase()];
  return { first: t ? new Date(t).toISOString() : null, need: CHAT_MIN, ready: eligible(kickName) === true, live: !!live.kick.live };
}

// ---------- Kick webhooks (chat check-ins, live status) ----------
const seenEvents = new Map(); // message id -> time, so a retried delivery is only counted once
function giveCfg() {
  const p = pub();
  const g = (p && p.cfg.site && p.cfg.site.giveaway) || {};
  return { on: g.on === true };
}
const devLinked = new Set();
// Recent giveaway chat activity, so Alex can answer "why didn't my entry count?"
const giveLog = [];
// Last chat messages, for the stream overlay (/overlay). Public: it's the same as Kick's own chat.
const chatBuf = [];
function pushChat(ev, who) {
  const idn = (ev.sender && ev.sender.identity) || {};
  chatBuf.push({
    id: String(ev.message_id || Date.now() + '-' + chatBuf.length),
    u: who,
    c: String(idn.username_color || '').slice(0, 9),
    b: (idn.badges || []).map((x) => String(x.type || '')).filter(Boolean).slice(0, 4),
    t: String(ev.content || '').slice(0, 400),
    at: Date.now(),
  });
  if (chatBuf.length > 40) chatBuf.splice(0, chatBuf.length - 40);
}
function onChat(ev) {
  if (!ev || !ev.sender || ev.sender.is_anonymous) return;
  if (live.kick.id && ev.broadcaster && ev.broadcaster.user_id !== live.kick.id) return;
  const who = String(ev.sender.username || '');
  if (!who) return;
  pushChat(ev, who);
  sawChat(who);
  if (!giveCfg().on) return;
  const res = give.onChat(who, ev.content);
  if (!res) return;
  giveLog.unshift({ kick: who, result: res, at: new Date().toISOString() });
  giveLog.length = Math.min(giveLog.length, 40);
}

// ---------- chat bot (posts giveaway messages in Alex's chat) ----------
// Alex (or a bot account he signs in with) connects once in Admin > Giveaway. Tokens stay on this server.
async function botToken() {
  const b = db.get('bot', null);
  if (!b || !b.access) throw new Error('Chat bot not connected. Admin > Giveaway > Connect chat bot.');
  if (Date.now() < b.exp - 120_000) return b.access;
  const t = await kick.refresh(b.refresh);
  db.set('bot', { ...b, ...t });
  return t.access;
}
async function botSay(text) {
  if (!kick.configured) return;
  if (!live.kick.id) await pollKick();
  if (!live.kick.id) throw new Error('Alex\'s Kick channel id is unknown yet.');
  try {
    await kick.sendChat(await botToken(), live.kick.id, text);
    delete live.errors.chat;
  } catch (e) {
    if (e.status === 401) {
      // token rejected: force a refresh once
      const b = db.get('bot', null);
      if (b) { db.set('bot', { ...b, exp: 0 }); try { await kick.sendChat(await botToken(), live.kick.id, text); delete live.errors.chat; return; } catch (e2) { e = e2; } }
    }
    live.errors.chat = e.message;
    throw e;
  }
}
// Saved Vega / Rugs.fun usernames for every giveaway winner, so Alex can tip without asking.
function winnerNames() {
  const a = give.admin();
  const out = {};
  for (const r of [a.cur, ...(a.hist || [])]) {
    if (!r) continue;
    for (const w of r.winners || []) out[w.kick.toLowerCase()] = namesOf(w.kick);
    if (r.pend) out[r.pend.kick.toLowerCase()] = namesOf(r.pend.kick);
  }
  return out;
}
function botInfo() {
  const b = db.get('bot', null);
  return { connected: !!(b && b.access), as: b ? b.kick : null, error: live.errors.chat || null };
}
async function webhook(req, res) {
  const raw = await readRaw(req);
  const h = req.headers;
  if (!kick.configured || !(await kick.verifyWebhook(h, raw))) return json(res, 401, { error: 'Bad signature' });
  const id = h['kick-event-message-id'];
  const ts = Date.parse(h['kick-event-message-timestamp']);
  if (isNaN(ts) || Math.abs(Date.now() - ts) > 10 * 60_000) return json(res, 400, { error: 'Stale event' });
  if (seenEvents.has(id)) return json(res, 200, { ok: true, dup: true });
  seenEvents.set(id, Date.now());
  if (seenEvents.size > 5000) for (const [k, t] of seenEvents) if (Date.now() - t > 3600_000) seenEvents.delete(k);
  let ev;
  try { ev = JSON.parse(raw.toString('utf8')); } catch (_) { return json(res, 400, { error: 'Bad JSON' }); }
  const type = h['kick-event-type'];
  if (type === 'livestream.status.updated') {
    if (!live.kick.id || !ev.broadcaster || ev.broadcaster.user_id === live.kick.id) {
      if (ev.is_live && !live.kick.live) streamStarted('webhook');
      live.kick = { ...live.kick, ok: true, live: !!ev.is_live, title: ev.title || live.kick.title, thumbnail: ev.is_live ? live.kick.thumbnail : '' };
      saveLive();
      log('[kick] stream ' + (ev.is_live ? 'started' : 'ended'));
    }
  } else if (type === 'chat.message.sent') {
    onChat(ev);
  }
  return json(res, 200, { ok: true });
}

// ---------- static files ----------
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/admin.html': ['admin.html', 'text/html; charset=utf-8', 'no-cache'],
  '/overlay': ['overlay.html', 'text/html; charset=utf-8', 'no-cache'],
  '/overlay.html': ['overlay.html', 'text/html; charset=utf-8', 'no-cache'],
  '/overlay-alex.webp': ['overlay-alex.webp', 'image/webp', 'public, max-age=3600'],
  '/og.jpg': ['og.jpg', 'image/jpeg', 'public, max-age=86400'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png', 'public, max-age=86400'],
  '/favicon.ico': ['apple-touch-icon.png', 'image/png', 'public, max-age=86400'],
};
const ROBOTS = `User-agent: *\nAllow: /\nDisallow: /admin.html\nDisallow: /overlay\nDisallow: /api/\nDisallow: /auth/\nSitemap: ${SITE_URL}/sitemap.xml\n`;
const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE_URL}/</loc></url></urlset>\n`;
const fileCache = new Map();
function serveFile(res, urlPath) {
  if (urlPath === '/robots.txt') return send(res, 200, ROBOTS, 'text/plain; charset=utf-8', { 'Cache-Control': 'public, max-age=86400' });
  if (urlPath === '/sitemap.xml') return send(res, 200, SITEMAP, 'application/xml; charset=utf-8', { 'Cache-Control': 'public, max-age=86400' });
  const f = FILES[urlPath];
  if (!f) {
    // Missing files (images, scripts, bot probes) get a plain 404, not a page redirect.
    if (/\.[a-z0-9]{2,5}$/i.test(urlPath)) return send(res, 404, 'Not found', 'text/plain; charset=utf-8', { 'Cache-Control': 'no-store' });
    // Unknown page: send the site, which shows its own 404 screen.
    return redirect(res, '/#lost');
  }
  let buf = fileCache.get(f[0]);
  if (!buf || process.env.NO_CACHE === '1') {
    buf = fs.readFileSync(path.join(ROOT, f[0]));
    fileCache.set(f[0], buf);
  }
  send(res, 200, buf, f[1], { 'Cache-Control': f[2] });
}

// ---------- routes ----------
async function route(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const m = req.method;
  const sess = getSession(req);

  if (p === '/webhooks/kick' && m === 'POST') return webhook(req, res);
  if (p.startsWith('/media/') && (m === 'GET' || m === 'HEAD')) {
    if (media.serve(req, res, decodeURIComponent(p.slice('/media/'.length)))) return;
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8', { 'Cache-Control': 'no-store' });
  }

  // Public read-only feeds the stream overlay can load from any page (e.g. a local OBS file). No cookies are sent cross-site.
  if (m === 'GET' && (p === '/api/live' || p === '/api/chat' || p === '/api/doc/site/pub')) res.setHeader('Access-Control-Allow-Origin', '*');

  // Mutating API calls must carry this header (blocks cross-site form posts).
  if (m !== 'GET' && m !== 'HEAD' && req.headers['x-uca'] !== '1') return json(res, 403, { error: 'Missing header' });

  if (p === '/api/health') return json(res, 200, { ok: true, kick: kick.configured, vega: CASINOS.vega.configured, rugs: CASINOS.rugs.configured, published: !!pub() });

  if (p === '/api/doc/site/pub' && m === 'GET') {
    const d = pub();
    if (!d) return json(res, 200, { exists: false });
    const admin = sess && roleOrOwner(sess.kick);
    return json(res, 200, { exists: true, data: { cfg: JSON.stringify(admin ? d.cfg : publicCfg(d.cfg)), at: d.at, by: d.by, rev: d.rev } });
  }
  if (p === '/api/doc/site/hist' && m === 'GET') {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    return json(res, 200, { exists: true, data: { list: JSON.stringify(db.get('hist', [])) } });
  }
  if (p === '/api/publish' && m === 'PUT') {
    const role = sess && roleOrOwner(sess.kick);
    if (!role) return json(res, 403, { error: 'Sign in with an admin Kick account.' });
    const b = await readBody(req);
    if (!b || typeof b.cfg !== 'object' || !b.cfg.races || !b.cfg.site) return json(res, 400, { error: 'Bad settings' });
    const cur = pub();
    if (cur && b.baseRev !== cur.rev) {
      return json(res, 409, { error: 'The site changed since you opened the admin (a race reset or another admin published).', rev: cur.rev, cfg: JSON.stringify(cur.cfg) });
    }
    let cfg = b.cfg;
    if (role === 'Mod' && cur) {
      // Mods can only manage players and payouts.
      cfg = JSON.parse(JSON.stringify(cur.cfg));
      cfg.players = { ...cfg.players, links: b.cfg.players.links, autoApprove: cfg.players.autoApprove, mods: cfg.players.mods };
      cfg.payouts = b.cfg.payouts;
    }
    if (role !== 'Owner' && cur) cfg.players.mods = cur.cfg.players.mods; // only the owner adds or removes admins
    const rev = savePub(cfg, sess.kick);
    log('[admin] published by @' + sess.kick + ' rev ' + rev);
    setTimeout(() => { raceClock(); pollKick(); pollCasino('vega'); pollCasino('rugs'); }, 500);
    return json(res, 200, { ok: true, rev });
  }

  // Strategy video: upload a file, or turn a Kick clip link into a copy stored on this server.
  if (p === '/api/video/upload' && m === 'POST') {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    return json(res, 200, { ok: true, url: await media.upload(req) });
  }
  if (p === '/api/video/kick' && m === 'POST') {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    const b = await readBody(req, 5_000);
    return json(res, 200, { ok: true, url: await media.fetchClip(String(b.url || '')) });
  }

  if (p === '/api/live') {
    const k = { ...live.kick };
    delete k.id;
    const st = {};
    for (const [r, v] of Object.entries(live.star || {})) st[r] = v ? { ...v, nm: R.mask(v.nm) } : v;
    return json(res, 200, { boards: live.boards, totals: live.totals, kick: k, star: st, give: give.publicInfo(sess && sess.kick), at: live.at });
  }
  if (p === '/api/chat' && m === 'GET') return json(res, 200, { msgs: chatBuf.slice(-25), live: !!live.kick.live });
  if (p === '/api/status') {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    return json(res, 200, { rugsSource: CASINOS.rugs.kind || 'generic', tips: tipsState, members: Object.keys(members).length, chatMin: CHAT_MIN, errors: live.errors, at: live.at, kick: kick.configured, webhooks: kick.configured && process.env.KICK_WEBHOOKS !== 'off' && !live.errors.webhook && !!subsAt, vega: CASINOS.vega.configured, rugs: CASINOS.rugs.configured });
  }

  if (p.startsWith('/api/giveaway')) {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    if (p === '/api/giveaway' && m === 'GET') return json(res, 200, { ...give.admin(), names: winnerNames(), log: giveLog.slice(0, 20), bot: botInfo(), live: !!live.kick.live, on: giveCfg().on });
    if (p === '/api/giveaway/bot' && m === 'DELETE') { db.set('bot', null); return json(res, 200, { ok: true, bot: botInfo() }); }
    const b = await readBody(req, 20_000);
    if (m !== 'POST') return json(res, 404, { error: 'Not found' });
    if (p === '/api/giveaway/start') {
      if (!giveCfg().on) return json(res, 400, { error: 'Switch the giveaway on in Site and publish first.' });
      give.start({ keyword: b.keyword, prize: b.prize, seconds: b.seconds, winners: b.winners, by: sess.kick });
    } else if (p === '/api/giveaway/close') give.close(sess.kick);
    else if (p === '/api/giveaway/roll') give.roll(sess.kick);
    else if (p === '/api/giveaway/cancel') give.cancel(sess.kick);
    else if (p === '/api/giveaway/paid') give.setPaid(String(b.id || ''), String(b.kick || ''), b.paid, b.tx);
    else return json(res, 404, { error: 'Not found' });
    return json(res, 200, { ok: true, ...give.admin(), names: winnerNames(), log: giveLog.slice(0, 20), bot: botInfo(), live: !!live.kick.live, on: giveCfg().on });
  }

  if (p === '/api/me') {
    if (!sess) return json(res, 200, { kick: null, signIn: kick.configured || DEV_LOGIN });
    addMember(sess.kick); // signed in before members were tracked
    return json(res, 200, { kick: sess.kick, role: roleOrOwner(sess.kick), chat: chatStatus(sess.kick), names: namesOf(sess.kick), give: giveCfg().on ? give.publicInfo(sess.kick) : null });
  }
  if (p === '/api/me/names' && m === 'POST') {
    if (!sess) return json(res, 401, { error: 'Sign in with Kick first.' });
    const b = await readBody(req, 5_000);
    return json(res, 200, { ok: true, names: saveNames(sess.kick, b || {}) });
  }
  if (p === '/api/members') {
    if (!(sess && roleOrOwner(sess.kick))) return json(res, 403, { error: 'Admins only' });
    if (m === 'POST') {
      // Free a casino username (e.g. someone saved a name that isn't theirs).
      const b = await readBody(req, 5_000);
      const mem = members[String(b.kick || '').toLowerCase()];
      if (!mem || !['vega', 'rugs'].includes(b.race)) return json(res, 404, { error: 'Not found' });
      log('[admin] @' + sess.kick + ' cleared ' + b.race + ' name of @' + mem.kick);
      mem[b.race] = '';
      db.set('members', members);
    }
    const list = Object.values(members).filter((x) => x.vega || x.rugs).sort((a, b) => String(b.namesAt || '').localeCompare(String(a.namesAt || '')));
    return json(res, 200, { total: Object.keys(members).length, list: list.map((x) => ({ kick: x.kick, vega: x.vega || '', rugs: x.rugs || '', at: x.namesAt || x.at })) });
  }

  // ---- sign in with Kick ----
  if (p === '/auth/kick') {
    const next = safeNext(u.searchParams.get('next'));
    if (!kick.configured) return redirect(res, next + (next.includes('?') ? '&' : '?') + 'signin=off');
    return redirect(res, kick.authorizeUrl(next));
  }
  if (p === '/auth/kick/bot') {
    if (!(sess && roleOrOwner(sess.kick) === 'Owner')) return redirect(res, '/#admin');
    if (!kick.configured) return redirect(res, '/?signin=off#admin');
    return redirect(res, kick.authorizeUrl('bot', 'user:read chat:write'));
  }
  if (p === '/auth/kick/callback') {
    try {
      if (u.searchParams.get('error')) throw new Error('Kick sign-in was cancelled.');
      const r = await kick.finish(u.searchParams.get('code'), u.searchParams.get('state'));
      if (r.next === 'bot') {
        if (!r.tokens) throw new Error('Kick did not return chat permission.');
        db.set('bot', { kick: r.kick, uid: r.uid, ...r.tokens });
        delete live.errors.chat;
        log('[bot] chat bot connected as @' + r.kick);
        return redirect(res, '/?bot=ok#admin');
      }
      setSession(res, { kick: r.kick, uid: r.uid });
      addMember(r.kick);
      log('[auth] signed in @' + r.kick);
      return redirect(res, safeNext(r.next));
    } catch (e) {
      log('[auth]', e.message);
      return redirect(res, '/?signin=failed');
    }
  }
  if (p === '/api/dev/chat' && DEV_LOGIN && m === 'POST') {
    // Testing only: pretend a Kick chat message arrived. ago = minutes since their first chat.
    const b = await readBody(req, 5_000);
    if (b.ago != null) chat.first[String(b.u || '').toLowerCase()] = Date.now() - Number(b.ago) * 60_000;
    onChat({ sender: { username: String(b.u || '') }, content: String(b.t || '') });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/dev/link' && DEV_LOGIN && m === 'POST') {
    // Testing only: mark a Kick name as linked and approved.
    const b = await readBody(req, 5_000);
    devLinked.add(String(b.u || '').toLowerCase());
    return json(res, 200, { ok: true });
  }
  if (p === '/auth/dev' && DEV_LOGIN) {
    const name = String(u.searchParams.get('u') || '').replace(/[^\w.\-]/g, '').slice(0, 25);
    if (!name) return json(res, 400, { error: 'u= required' });
    setSession(res, { kick: name, uid: 0 });
    addMember(name);
    return redirect(res, safeNext(u.searchParams.get('next')));
  }
  if (p === '/auth/logout') {
    cookie(res, 'uca_s', '', 0);
    return redirect(res, safeNext(u.searchParams.get('next')));
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
  if (m !== 'GET' && m !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
  return serveFile(res, p);
}

// ---------- start ----------
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    const code = e.code && Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) log('[error]', req.method, req.url, e.stack || e.message);
    if (!res.headersSent) json(res, code, { error: code === 500 ? 'Server error' : e.message });
  });
});
server.headersTimeout = 20_000;
server.requestTimeout = 10 * 60_000; // long enough for a video upload from a phone

server.listen(PORT, HOST, () => {
  log(`UseCodeAlex running on ${HOST}:${PORT} (public URL ${SITE_URL})`);
  log(`Kick sign-in: ${kick.configured ? 'on' : 'OFF (set KICK_CLIENT_ID/SECRET)'} · Vega API: ${CASINOS.vega.configured ? 'on' : 'off'} · Rugs.fun API: ${CASINOS.rugs.configured ? 'on' : 'off'}${DEV_LOGIN ? ' · DEV LOGIN ON' : ''}`);
});

const timers = [
  setInterval(pollKick, 60_000),
  setInterval(() => { pollCasino('vega'); pollCasino('rugs'); }, POLL_MS),
  setInterval(raceClock, 30_000),
  setInterval(weekClock, 60_000),
  setInterval(() => { if (chatDirty) { chatDirty = false; db.set('chat', chat); } }, 30_000),
  setInterval(() => { try { give.tick(); } catch (e) { log('[give]', e.message); } }, 1000),
];
setTimeout(async () => { pollKick(); await Promise.all([pollCasino('vega'), pollCasino('rugs')]); raceClock(); weekClock(); }, 1000);

function stop() {
  timers.forEach(clearInterval);
  if (chatDirty) db.data.chat = chat;
  try { db.flush(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
