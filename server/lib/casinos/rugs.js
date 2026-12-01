'use strict';
// Rugs.fun Partner API (https://backend.rugs.fun/api/partner/docs).
// It has no wager amount or date range, but XP is earned at 1 XP per $0.01 of volume
// (every buy and sell, leverage included). So a race board is:
//   (XP now - XP when the race started) / 100  =  $ wagered during the race.
// The XP snapshot per race lives in the server's database (key 'rugsXp').
const API = process.env.RUGS_PARTNER_URL || 'https://backend.rugs.fun/api';
const MAX_PAGES = 50; // 100 players a page

function make(store, log = () => {}) {
  const key = () => process.env.RUGS_PARTNER_KEY || '';
  const get = async (path) => {
    const r = await fetch(API + path, { headers: { 'X-API-Key': key(), Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    const t = await r.text();
    if (!r.ok) throw Object.assign(new Error(`Rugs.fun API ${r.status}: ${t.slice(0, 160)}`), { status: r.status });
    return JSON.parse(t);
  };

  async function players() {
    const out = [];
    let cursor = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const j = await get('/v1/referral/referred-users?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      for (const u of j.data || []) {
        if (!u || !u.username) continue;
        out.push({ name: String(u.username), xp: Number(u.xpAllTime) || 0, since: Number(u.referralDate) || 0 });
      }
      if (!j.hasNextPage || !j.nextCursor) break;
      cursor = j.nextCursor;
    }
    return out;
  }

  return {
    name: 'rugs',
    kind: 'rugs-xp',
    get configured() { return !!key(); },

    // { start, end, raceEnd } in ms. Returns full (unmasked) rows of [username, $ wagered this race].
    async fetchBoard({ start }) {
      const list = await players();
      const now = Object.fromEntries(list.map((p) => [p.name.toLowerCase(), p.xp]));
      let snap = store.get('rugsXp', null);
      if (!snap || !snap.base) {
        // First run: everyone starts from the XP they have right now.
        snap = { start, base: { ...now }, at: Date.now() };
        log('[rugs] race baseline saved for ' + Object.keys(snap.base).length + ' players');
      }
      snap.start = start;
      for (const p of list) {
        const k = p.name.toLowerCase();
        if (k in snap.base) continue;
        // Joined during the race: count everything (their XP is all from this race).
        // Already a player but not seen before: start them from now.
        snap.base[k] = p.since && p.since >= start ? 0 : p.xp;
      }
      snap.last = now;
      store.set('rugsXp', snap);
      const rows = list
        .map((p) => [p.name, Math.max(0, (p.xp - (snap.base[p.name.toLowerCase()] || 0)) / 100)])
        .filter((r) => r[1] > 0)
        .sort((a, b) => b[1] - a[1]);
      return { rows, total: rows.reduce((s, r) => s + r[1], 0) };
    },

    // Called when a race's start date arrives: everyone starts from the XP they have at that moment.
    startNow() {
      store.set('rugsXp', null);
      log('[rugs] race start: baseline will be taken now');
    },

    // Called when a race closes: the next race starts from the last numbers we saw,
    // so nothing played between the final pull and the next one is lost.
    // (Changing the end date in the admin does NOT reset the race.)
    newRace() {
      const snap = store.get('rugsXp', null);
      if (!snap || !snap.last) { store.set('rugsXp', null); return; }
      store.set('rugsXp', { start: Date.now(), base: { ...snap.last }, last: snap.last, at: Date.now() });
      log('[rugs] new race: baseline reset for ' + Object.keys(snap.last).length + ' players');
    },

    // Tips Alex sent (newest first). Partner-only: returns null when the key can't read tips.
    async tips(limit = 100) {
      try {
        const j = await get('/v1/referral/tips?limit=' + limit);
        return (j.data || []).map((t) => ({ name: t.username || '', at: Number(t.time) || 0, usd: (Number(t.amount) || 0) / 100 }));
      } catch (e) {
        if (e.status === 403) return null;
        throw e;
      }
    },
  };
}

module.exports = { make };
