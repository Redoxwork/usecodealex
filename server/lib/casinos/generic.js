'use strict';
// Generic "JSON over HTTPS" affiliate adapter.
//
// Every casino adapter returns the same shape:
//   { rows: [[username, amount], ...], total: number }
// where amount is the player's wager inside the race window
// (USD for Vega, SOL for Rugs.fun) and total is the community total.
//
// Configure it with environment variables (PREFIX is VEGA or RUGS):
//   PREFIX_API_URL      URL. {start} and {end} are replaced with ISO dates,
//                       {start_ms} / {end_ms} with unix milliseconds.
//   PREFIX_API_KEY      secret sent in a header (optional)
//   PREFIX_API_HEADER   header name for the key (default: Authorization, sent as "Bearer <key>")
//   PREFIX_LIST_PATH    where the player list sits in the JSON, e.g. "data" or "result.players"
//   PREFIX_NAME_FIELD   username field in each item (default: username)
//   PREFIX_WAGER_FIELD  wager field in each item (default: wagered)
//   PREFIX_DIVIDE       divide amounts by this (e.g. 1e9 for lamports to SOL, 100 for cents)
//
// If the real API needs something this can't express (signing, paging, a POST body),
// copy this file to vega.js / rugs.js and change fetchBoard(). Nothing else changes.

const { execFile } = require('child_process');

// Cloudflare's "Just a moment..." bot check stops Node's built-in fetch on some APIs (Vega) but lets
// curl through. When that page shows up we switch this casino to curl. The key goes in through stdin
// (curl -K -), so it never appears in the process list.
function curlGet(url, headers) {
  return new Promise((ok, bad) => {
    const cfg = Object.entries(headers).map(([k, v]) => `header = "${String(k)}: ${String(v).replace(/["\\]/g, '')}"`).join('\n') + '\n';
    const p = execFile('curl', ['-s', '-m', '20', '-K', '-', '-w', '\n%{http_code}', url], { maxBuffer: 20 * 1024 * 1024 }, (err, out) => {
      if (err && !out) return bad(new Error('curl failed: ' + err.message));
      const i = out.lastIndexOf('\n');
      ok({ status: Number(out.slice(i + 1)) || 0, text: out.slice(0, i) });
    });
    p.stdin.end(cfg);
  });
}
const isChallenge = (status, text) => status === 403 && /just a moment|cf-chl|challenge-platform|cloudflare/i.test(text);

function pick(obj, path) {
  if (!path) return obj;
  return String(path).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

function make(prefix) {
  const env = (k, d) => process.env[`${prefix}_${k}`] || d;
  return {
    name: prefix.toLowerCase(),
    useCurl: false,
    get configured() {
      return !!env('API_URL');
    },
    async fetchBoard({ start, end }) {
      const url = env('API_URL')
        .replace('{start}', encodeURIComponent(new Date(start).toISOString()))
        .replace('{end}', encodeURIComponent(new Date(end).toISOString()))
        .replace('{start_ms}', String(start))
        .replace('{end_ms}', String(end));
      // Some casino APIs sit behind Cloudflare, which turns away requests that don't look like a browser.
      const headers = { Accept: 'application/json', 'User-Agent': env('USER_AGENT', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36') };
      const key = env('API_KEY');
      if (key) {
        const h = env('API_HEADER', 'Authorization');
        headers[h] = h.toLowerCase() === 'authorization' ? `Bearer ${key}` : key;
      }
      let res;
      if (!this.useCurl && env('USE_CURL', '') !== '1') {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
        res = { status: r.status, text: await r.text() };
        if (isChallenge(res.status, res.text)) { this.useCurl = true; res = null; }
      }
      if (!res) res = await curlGet(url, headers);
      if (res.status === 429) throw new Error(`${prefix} API is rate limiting us (429). The board keeps its last numbers and tries again next round.`);
      if (isChallenge(res.status, res.text)) throw new Error(`${prefix} API: Cloudflare bot check is blocking the server. Ask ${prefix === 'VEGA' ? 'Vega' : 'them'} to allow the server IP through Cloudflare.`);
      if (res.status < 200 || res.status >= 300) throw new Error(`${prefix} API ${res.status}: ${res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)}`);
      const j = JSON.parse(res.text);
      const list = pick(j, env('LIST_PATH', ''));
      if (!Array.isArray(list)) throw new Error(`${prefix} API: no list at "${env('LIST_PATH', '(root)')}"`);
      const nf = env('NAME_FIELD', 'username');
      const wf = env('WAGER_FIELD', 'wagered');
      const div = Number(env('DIVIDE', '1')) || 1;
      const rows = list
        .map((it) => [String(pick(it, nf) || '').trim(), Number(pick(it, wf)) / div || 0])
        .filter((p) => p[0] && p[1] > 0)
        .sort((a, b) => b[1] - a[1]);
      const total = rows.reduce((s, p) => s + p[1], 0);
      return { rows, total };
    },
  };
}

module.exports = { make };
