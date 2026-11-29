'use strict';
// Keyword giveaways run live on stream (PickMe style).
//
// 1. Alex starts a giveaway in the admin: keyword, prize, how long entries stay open, how many winners.
//    The bot posts it in his Kick chat.
// 2. Viewers type the keyword. It counts for anyone who signed in with Kick on the site and has been
//    chatting in this stream for 10+ minutes, once each. Anyone who won in the last 7 days is skipped.
// 3. When time is up entries close. Alex taps Roll winner: the admin spins, the bot posts the winner.
// 4. The winner types !claim within 30 seconds, or the site rerolls automatically.
const crypto = require('crypto');

const CLAIM_MS = 30_000;
const SPIN_MS = 4_500;
const COOLDOWN_MS = 7 * 86_400_000;
const lc = (s) => String(s || '').toLowerCase();
const err = (msg, code = 400) => Object.assign(new Error(msg), { code });
const mins = (s) => (s % 60 ? s + 's' : s / 60 + ' min');

class Rounds {
  constructor(store, { chat, eligible, firstChat, chatMin = 10, log }) {
    this.chatMin = chatMin;
    this.store = store;
    this.chat = chat; // async (text) => void
    this.eligible = eligible; // (kick) => true, or a short reason it doesn't count
    this.firstChat = firstChat || (() => null); // (kick) => ISO time of their first chat this stream
    this.log = log;
  }

  _st() {
    const s = this.store.get('rounds', null) || {};
    s.cur = s.cur || null;
    s.hist = s.hist || [];
    s.wins = s.wins || [];
    return s;
  }
  _save(s) {
    s.hist = s.hist.slice(0, 40);
    const cut = Date.now() - COOLDOWN_MS;
    s.wins = s.wins.filter((w) => Date.parse(w.at) > cut);
    this.store.set('rounds', s);
  }
  _say(text) {
    Promise.resolve()
      .then(() => this.chat(text))
      .catch((e) => this.log('[give] chat', e.message));
  }
  _cooling(s) {
    const cut = Date.now() - COOLDOWN_MS;
    return new Set(s.wins.filter((w) => Date.parse(w.at) > cut).map((w) => lc(w.kick)));
  }
  _finish(s, r, status) {
    r.status = status;
    r.endedAt = new Date().toISOString();
    r.pend = null;
    if (!s.hist.some((h) => h.id === r.id)) s.hist.unshift(r);
    else s.hist = s.hist.map((h) => (h.id === r.id ? r : h));
  }
  _pool(s, r) {
    const cool = this._cooling(s);
    const out = new Set([...r.winners.map((w) => lc(w.kick)), ...r.forfeit.map(lc)]);
    return r.entries.filter((e) => !out.has(lc(e.kick)) && !cool.has(lc(e.kick)));
  }

  start({ keyword, prize, seconds, winners, by }) {
    const s = this._st();
    if (s.cur && !['done', 'cancelled'].includes(s.cur.status)) throw err('A giveaway is already running. Finish or cancel it first.', 409);
    const kw = String(keyword || '').trim();
    if (!/^!?[A-Za-z0-9_]{2,20}$/.test(kw)) throw err('Keyword must be 2 to 20 letters or numbers, optionally starting with ! (e.g. !alex).');
    if (lc(kw) === '!claim') throw err('!claim is used for claiming. Pick another keyword.');
    const sec = Math.round(Number(seconds));
    if (!(sec >= 15 && sec <= 3600)) throw err('Entry time must be between 15 seconds and 60 minutes.');
    const want = Math.round(Number(winners));
    if (!(want >= 1 && want <= 10)) throw err('Winners must be 1 to 10.');
    const pz = String(prize || '').trim().slice(0, 40);
    if (!pz) throw err('Add a prize, e.g. 0.1 SOL.');
    const now = Date.now();
    const r = {
      id: now.toString(36) + crypto.randomBytes(2).toString('hex'),
      keyword: kw, prize: pz, want, seconds: sec, by,
      openedAt: new Date(now).toISOString(), closesAt: new Date(now + sec * 1000).toISOString(),
      status: 'open', entries: [], ignored: 0, winners: [], forfeit: [], pend: null,
    };
    s.cur = r;
    this._save(s);
    this._say(`🎁 GIVEAWAY OPEN! Type ${kw} to enter · Prize: ${pz}${want > 1 ? ' · ' + want + ' winners' : ''} · ${mins(sec)} to enter. Sign in with Kick on usecodealex.com and be chatting ${this.chatMin}+ min to count`);
    this.log('[give] @' + by + ' started ' + kw + ' for ' + pz);
    return r;
  }

  // A chat message from Kick. Returns a short reason (for the admin log), or null if it wasn't for us.
  onChat(kick, content) {
    const s = this._st();
    const r = s.cur;
    if (!r || !kick) return null;
    const first = lc(String(content || '').trim().split(/\s+/)[0]);
    const now = Date.now();

    if (first === '!claim' && r.status === 'claim' && r.pend && lc(r.pend.kick) === lc(kick)) {
      if (now > Date.parse(r.pend.until)) return 'claim too late';
      const e = r.entries.find((x) => lc(x.kick) === lc(r.pend.kick));
      const w = { kick: r.pend.kick, at: new Date().toISOString(), paid: false, tx: '', chat: e ? e.chat || null : null };
      r.winners.push(w);
      s.wins.push({ kick: w.kick, at: w.at });
      r.pend = null;
      this._say(`✅ @${w.kick} claimed ${r.prize}! GG`);
      if (r.winners.length >= r.want) this._finish(s, r, 'done');
      else r.status = 'closed';
      this._save(s);
      return 'claimed';
    }

    if (r.status !== 'open' || first !== lc(r.keyword)) return null;
    if (now > Date.parse(r.closesAt)) return null;
    if (r.entries.some((e) => lc(e.kick) === lc(kick))) return 'already in';
    const ok = this.eligible(kick);
    const why = ok !== true ? ok || 'not eligible' : this._cooling(s).has(lc(kick)) ? 'won in the last 7 days' : null;
    if (why) {
      r.ignored++;
      this._save(s);
      return why;
    }
    r.entries.push({ kick, at: new Date().toISOString(), chat: this.firstChat(kick) });
    this._save(s);
    return 'entered';
  }

  close(by) {
    const s = this._st();
    const r = s.cur;
    if (!r || r.status !== 'open') throw err('No giveaway is taking entries.');
    this._close(s, r, by);
    this._save(s);
  }
  _close(s, r) {
    r.closesAt = new Date().toISOString();
    if (!r.entries.length) {
      this._finish(s, r, 'done');
      this._say('⏱ Entries closed. Nobody eligible entered this time.');
      return;
    }
    r.status = 'closed';
    this._say(`⏱ Entries closed! ${r.entries.length} ${r.entries.length === 1 ? 'entry' : 'entries'}. Rolling the winner…`);
  }

  roll(by) {
    const s = this._st();
    const r = s.cur;
    if (!r || r.status !== 'closed') throw err(r && r.status === 'open' ? 'Entries are still open. Close them first.' : 'Nothing to roll right now.');
    const w = this._roll(s, r);
    if (!w) {
      this._finish(s, r, 'done');
      this._save(s);
      this._say('Nobody left to roll. Giveaway finished.');
      throw err('Nobody left to roll.');
    }
    this._save(s);
    this.log('[give] @' + by + ' rolled @' + w);
    return r;
  }
  _roll(s, r) {
    const pool = this._pool(s, r);
    if (!pool.length) return null;
    const w = pool[crypto.randomInt(pool.length)];
    const reveal = Date.now() + SPIN_MS;
    r.pend = { kick: w.kick, revealAt: new Date(reveal).toISOString(), until: new Date(reveal + CLAIM_MS).toISOString(), pool: pool.length };
    r.status = 'spin';
    return w.kick;
  }

  cancel(by) {
    const s = this._st();
    const r = s.cur;
    if (!r || ['done', 'cancelled'].includes(r.status)) throw err('No giveaway is running.');
    this._finish(s, r, 'cancelled');
    this._save(s);
    this._say('Giveaway cancelled.');
    this.log('[give] @' + by + ' cancelled ' + r.id);
  }

  // Runs every second: closes entries, reveals rolled winners, rerolls no-shows.
  tick() {
    const s = this._st();
    const r = s.cur;
    if (!r) return;
    const now = Date.now();
    if (r.status === 'open' && now >= Date.parse(r.closesAt)) {
      this._close(s, r);
      this._save(s);
    } else if (r.status === 'spin' && r.pend && now >= Date.parse(r.pend.revealAt)) {
      r.status = 'claim';
      this._save(s);
      this._say(`🎉 @${r.pend.kick} won ${r.prize}! Type !claim in chat within 30 seconds`);
    } else if (r.status === 'claim' && r.pend && now > Date.parse(r.pend.until)) {
      const gone = r.pend.kick;
      r.forfeit.push(gone);
      r.pend = null;
      const n = this._roll(s, r);
      if (n) this._say(`⌛ @${gone} didn't claim in time. Rerolling…`);
      else {
        this._finish(s, r, 'done');
        this._say(`⌛ @${gone} didn't claim in time and nobody is left to roll. Giveaway finished.`);
      }
      this._save(s);
    }
  }

  setPaid(id, kick, paid, tx) {
    const s = this._st();
    const r = (s.cur && s.cur.id === id ? s.cur : null) || s.hist.find((h) => h.id === id);
    const w = r && r.winners.find((x) => lc(x.kick) === lc(kick));
    if (!w) throw err('Winner not found.', 404);
    w.paid = !!paid;
    w.tx = String(tx || '').slice(0, 140);
    if (s.cur && s.cur.id === id) s.cur = r;
    s.hist = s.hist.map((h) => (h.id === id ? r : h));
    this._save(s);
  }

  admin() {
    const s = this._st();
    const r = s.cur;
    return { now: Date.now(), cur: r, names: r ? r.entries.map((e) => e.kick) : [], hist: s.hist.slice(0, 20), claimSec: CLAIM_MS / 1000, spinMs: SPIN_MS };
  }

  // For visitors: what's running now and recent winners. `me` gets their own status.
  publicInfo(me) {
    const s = this._st();
    const r = s.cur;
    const live = r && ['open', 'closed', 'spin', 'claim'].includes(r.status);
    const recent = [];
    for (const h of [r, ...s.hist]) {
      if (!h) continue;
      for (const w of h.winners) if (!recent.some((x) => x.at === w.at)) recent.push({ kick: w.kick, prize: h.prize, at: w.at });
    }
    recent.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const out = {
      cur: live ? { keyword: r.keyword, prize: r.prize, status: r.status, closesAt: r.closesAt, entries: r.entries.length, want: r.want,
        winner: r.status === 'claim' && r.pend ? r.pend.kick : null } : null,
      recent: recent.slice(0, 5),
    };
    if (me && live) {
      out.me = {
        in: r.entries.some((e) => lc(e.kick) === lc(me)),
        cooling: this._cooling(s).has(lc(me)),
        claim: r.status === 'claim' && r.pend && lc(r.pend.kick) === lc(me) ? r.pend.until : null,
      };
    }
    return out;
  }
}

module.exports = { Rounds, CLAIM_MS };
