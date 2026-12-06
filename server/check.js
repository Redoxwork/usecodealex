'use strict';
// Quick health check for the casino feeds: shows what Vega and Rugs.fun are sending right now.
// Run on the server:  node /opt/usecodealex/server/check.js
// It only reads from the APIs; it changes nothing on the site.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const envFile = path.join(__dirname, '.env');
try {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
} catch (_) { console.log('No .env found at', envFile); }

const DATA = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (_) {}
const cfg = (() => { try { return JSON.parse(db.pub.cfg); } catch (_) { try { return db.pub.cfg || {}; } catch (__) { return {}; } } })();
const races = (cfg && cfg.races) || {};
const ago = (t) => { if (!t) return '?'; const m = Math.round((Date.now() - t) / 60000); return m < 60 ? m + ' min ago' : (m / 60).toFixed(1) + ' h ago'; };

function curl(url, headers) {
  return new Promise((ok) => {
    const cfgTxt = Object.entries(headers).map(([k, v]) => `header = "${k}: ${String(v).replace(/["\\]/g, '')}"`).join('\n') + '\n';
    const p = execFile('curl', ['-s', '-m', '20', '-K', '-', '-w', '\n%{http_code}', url], { maxBuffer: 20 * 1024 * 1024 }, (err, out) => {
      out = out || '';
      const i = out.lastIndexOf('\n');
      ok({ status: Number(out.slice(i + 1)) || 0, text: out.slice(0, i), err: err && err.message });
    });
    p.stdin.end(cfgTxt);
  });
}

async function vega() {
  console.log('\n=== VEGA ===');
  const key = process.env.VEGA_API_KEY;
  if (!key) return console.log('No VEGA_API_KEY in .env');
  const rc = races.vega || {};
  const end = Date.parse(rc.end || '') || Date.now();
  const st = Date.parse(rc.start || '');
  const monthBack = new Date(end); monthBack.setUTCMonth(monthBack.getUTCMonth() - 1);
  const from = !isNaN(st) ? st : monthBack.getTime();
  console.log('Race window the site uses:', new Date(from).toISOString(), '->', new Date(Math.min(Date.now(), end)).toISOString());
  const url = `https://api.vega.bet/api/v1/leaderboard?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(Math.min(Date.now(), end)).toISOString())}&limit=100` + (process.argv[2] || '');
  const headers = { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', [process.env.VEGA_API_HEADER || 'x-api-key']: key };
  const r = await curl(url, headers);
  console.log('HTTP', r.status, r.err || '');
  let j; try { j = JSON.parse(r.text); } catch (_) { return console.log('Not JSON:', r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)); }
  const list = j.leaderboard || [];
  console.log(list.length + ' players from Vega:');
  const find = (process.argv[3] || '').toLowerCase();
  if (find) { const hit = list.filter((u) => String(u.user_name).toLowerCase().includes(find)); console.log(hit.length ? 'FOUND: ' + JSON.stringify(hit) : 'NOT FOUND: ' + find); }
  console.log('Keys Vega sends:', Object.keys(j).join(', '));
  list.forEach((u, i) => console.log('  ' + (i + 1) + '. ' + u.user_name + '  wager $' + u.wager_amount + '  deposit $' + u.deposit_amount + '  id ' + u.user_id));
}

async function rugs() {
  console.log('\n=== RUGS.FUN ===');
  const key = process.env.RUGS_PARTNER_KEY;
  if (!key) return console.log('No RUGS_PARTNER_KEY in .env');
  const all = [];
  let cursor = null;
  for (let i = 0; i < 50; i++) {
    const r = await fetch('https://backend.rugs.fun/api/v1/referral/referred-users?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    const t = await r.text();
    if (!r.ok) return console.log('HTTP', r.status, t.slice(0, 200));
    const j = JSON.parse(t);
    all.push(...(j.data || []));
    if (!j.hasNextPage || !j.nextCursor) break;
    cursor = j.nextCursor;
  }
  const snap = db.rugsXp || {};
  console.log(all.length + ' referred players. Race baseline taken ' + ago(snap.at) + '. Race start in admin: ' + ((races.rugs || {}).start || '(none)'));
  const rows = all.map((u) => {
    const xp = Number(u.xpAllTime) || 0;
    const base = (snap.base || {})[String(u.username).toLowerCase()];
    const last = (snap.last || {})[String(u.username).toLowerCase()];
    return { n: u.username, xp, base, last };
  }).sort((a, b) => b.xp - a.xp).slice(0, 12);
  console.log('Top by all-time XP  (XP now | XP at race start | XP the site saw last):');
  for (const r of rows) console.log('  ' + r.n + '  ' + r.xp + ' | ' + (r.base ?? '-') + ' | ' + (r.last ?? '-') + (r.last != null && r.xp !== r.last ? '   <- changed since last pull' : ''));
}

(async () => {
  console.log('Board numbers the site has saved:');
  for (const k of ['vega', 'rugs']) console.log('  ' + k + ': ' + ((db.fullBoards || {})[k] || []).length + ' players, total $' + (((db.live || {}).totals || {})[k] ?? '?'));
  console.log('Errors saved:', JSON.stringify((db.live || {}).errors || {}));
  try { await vega(); } catch (e) { console.log('Vega check failed:', e.message); }
  if (!process.argv[2] && !process.argv[3]) try { await rugs(); } catch (e) { console.log('Rugs check failed:', e.message); }
})();
