// Kage Kami accounts store: anonymous accounts (no email, no password), their cloud save and their ranked standing.
// An account is a random code the player's own launcher makes (like KK-7F3Q-92XM-...); the server keeps only a SHA-256 of
// it, so a leaked database can't be used to sign in. Two backends: Postgres (DATABASE_URL, e.g. a free Neon database or
// Render Postgres) and memory (for tests and local play; forgotten on restart).
const crypto = require('crypto');
const MODES = ['ffa', 'duel'], MAX_SAVE = 64 * 1024;
// the game's ranks: 0 Academy Student ... 5 Kage (RK_TIERS); -1 is unranked (still in placements)
const KAGE = 5, KAGE_TOP = 500;
// Village War (server 2.4): a weekly server-wide score of online matches by village; each account adds at most VW_MAX
// results a week, and at most one every VW_GAP ms (an online match lasts longer than that)
const VILLAGES = ['leaf', 'sand', 'mist', 'cloud', 'stone'], VW_MAX = 40, VW_GAP = 10 * 60 * 1000;
// online match modes the server knows (2.5). Ranked is ffa and duel only (MODES); the Chūnin Exam Arena ("arena", 8 players
// in 4 cells of two) is played online but never counts for ranked or Village War.
const MATCH_MODES = ['ffa', 'duel', 'aram', 'kura', 'arena'], VW_SKIP = ['arena'];
// ISO week of a time, as "2026-W44" (weeks start on Monday, UTC)
function weekOf(t = Date.now()) {
  const d = new Date(t), day = (d.getUTCDay() + 6) % 7, th = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3));
  const y = th.getUTCFullYear(), w1 = new Date(Date.UTC(y, 0, 4)), wk = 1 + Math.round(((th - w1) / 864e5 - 3 + ((w1.getUTCDay() + 6) % 7)) / 7);
  return y + '-W' + String(wk).padStart(2, '0');
}

function memory() {
  const acct = new Map(), save = new Map(), rank = new Map(), vw = new Map(), vwa = new Map();
  return {
    kind: 'memory',
    async ready() {},
    async touch(h) { const now = Date.now(); const a = acct.get(h); if (a) { a.seen = now; return false; } acct.set(h, { at: now, seen: now }); return true; },
    async getAcct(h) { const a = acct.get(h); return a ? { at: a.at } : null; },
    async getRank(h, mode) { const r = rank.get(h + ':' + mode); return r ? { ...r } : null; },
    async getSave(h) { const s = save.get(h); return s ? JSON.parse(s) : null; },
    async setSave(h, d) { save.set(h, JSON.stringify(d)); },
    async setRank(h, row) { rank.set(h + ':' + row.mode, { h, ...row }); },
    async top(mode, n) { return [...rank.values()].filter(r => r.mode === mode).sort(order).slice(0, n); },
    async kage(mode, n) { const all = [...rank.values()].filter(r => r.mode === mode && r.tier === KAGE).sort(order); return { rows: all.slice(0, n), total: all.length }; },
    async counts() { return { accounts: acct.size, ranked: rank.size }; },
    // one row per account for the current week only (a new week starts the count again), so no history is kept
    async addVW(h, wk, v, win, now) { const a = vwa.get(h), n = a && a.wk === wk ? a.n : 0; if (n >= VW_MAX || (a && now - a.at < VW_GAP)) return false;
      vwa.set(h, { wk, n: n + 1, at: now }); const s = vw.get(wk + ':' + v) || { w: 0, g: 0 }; vw.set(wk + ':' + v, { w: s.w + (win ? 1 : 0), g: s.g + 1 }); return true; },
    async getVW(wk) { return VILLAGES.map(v => ({ v, ...(vw.get(wk + ':' + v) || { w: 0, g: 0 }) })); },
    async close() {},
  };
}
// placed players first, then by rank, seals and rating (the same order the game draws)
const order = (a, b) => ((b.tier >= 0) - (a.tier >= 0)) || (b.tier - a.tier) || (b.seals - a.seals) || (b.mmr - a.mmr);

function postgres(url, log) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /host=\/|sslmode=disable/.test(url);
  // 2.7: KK_DB_VERIFY=1 checks the database's certificate (Neon's is a normal public one), so nobody between Render and the
  // database can read or change accounts; it stays off by default only so an existing server can't lose its database on update
  const verify = process.env.KK_DB_VERIFY === '1';
  const pool = new Pool({ connectionString: url, max: 4, idleTimeoutMillis: 30000, ssl: local ? false : { rejectUnauthorized: verify } });
  pool.on('error', e => log('Database connection error: ' + e.message));
  const q = (s, v) => pool.query(s, v);
  return {
    kind: 'postgres',
    async ready() {
      await q(`CREATE TABLE IF NOT EXISTS kk_acct (h text PRIMARY KEY, at bigint NOT NULL, seen bigint NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS kk_save (h text PRIMARY KEY REFERENCES kk_acct(h) ON DELETE CASCADE, d jsonb NOT NULL, at bigint NOT NULL)`);
      await q(`CREATE TABLE IF NOT EXISTS kk_rank (h text NOT NULL REFERENCES kk_acct(h) ON DELETE CASCADE, mode text NOT NULL, nm text NOT NULL, tier int NOT NULL, seals int NOT NULL,
        mmr int NOT NULL, g int NOT NULL, w int NOT NULL, at bigint NOT NULL, PRIMARY KEY (h, mode))`);
      await q(`CREATE INDEX IF NOT EXISTS kk_rank_order ON kk_rank (mode, (tier >= 0) DESC, tier DESC, seals DESC, mmr DESC)`);
      await q(`CREATE TABLE IF NOT EXISTS kk_vw (wk text NOT NULL, v text NOT NULL, w int NOT NULL, g int NOT NULL, PRIMARY KEY (wk, v))`);
      await q(`CREATE TABLE IF NOT EXISTS kk_vwa (h text PRIMARY KEY REFERENCES kk_acct(h) ON DELETE CASCADE, wk text NOT NULL, n int NOT NULL, at bigint NOT NULL)`);
    },
    async touch(h) { const now = Date.now(); const r = await q(`INSERT INTO kk_acct (h, at, seen) VALUES ($1, $2, $2) ON CONFLICT (h) DO UPDATE SET seen = $2 RETURNING (xmax = 0) AS fresh`, [h, now]); return !!r.rows[0].fresh; },
    async getAcct(h) { const r = await q(`SELECT at FROM kk_acct WHERE h = $1`, [h]); return r.rows[0] ? { at: +r.rows[0].at } : null; },
    async getRank(h, mode) { const r = await q(`SELECT tier, seals, mmr, g, w, at FROM kk_rank WHERE h = $1 AND mode = $2`, [h, mode]); const x = r.rows[0];
      return x ? { tier: x.tier, seals: x.seals, mmr: x.mmr, g: x.g, w: x.w, at: +x.at } : null; },
    async getSave(h) { const r = await q(`SELECT d FROM kk_save WHERE h = $1`, [h]); return r.rows[0] ? r.rows[0].d : null; },
    async setSave(h, d) { await q(`INSERT INTO kk_save (h, d, at) VALUES ($1, $2, $3) ON CONFLICT (h) DO UPDATE SET d = $2, at = $3`, [h, JSON.stringify(d), Date.now()]); },
    async setRank(h, r) { await q(`INSERT INTO kk_rank (h, mode, nm, tier, seals, mmr, g, w, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (h, mode) DO UPDATE SET nm=$3, tier=$4, seals=$5, mmr=$6, g=$7, w=$8, at=$9`, [h, r.mode, r.nm, r.tier, r.seals, r.mmr, r.g, r.w, r.at]); },
    async top(mode, n) { const r = await q(`SELECT h, mode, nm, tier, seals, mmr, g, w, at FROM kk_rank WHERE mode = $1 ORDER BY (tier >= 0) DESC, tier DESC, seals DESC, mmr DESC LIMIT $2`, [mode, n]);
      return r.rows.map(x => ({ ...x, at: +x.at })); },
    async kage(mode, n) {
      const r = await q(`SELECT h, mode, nm, tier, seals, mmr, g, w, at FROM kk_rank WHERE mode = $1 AND tier = $2 ORDER BY seals DESC, mmr DESC LIMIT $3`, [mode, KAGE, n]);
      const c = await q(`SELECT count(*) n FROM kk_rank WHERE mode = $1 AND tier = $2`, [mode, KAGE]);
      return { rows: r.rows.map(x => ({ ...x, at: +x.at })), total: +c.rows[0].n }; },
    async counts() { const a = await q(`SELECT (SELECT count(*) FROM kk_acct) a, (SELECT count(*) FROM kk_rank) r`); return { accounts: +a.rows[0].a, ranked: +a.rows[0].r }; },
    // one statement does it all: claims the account's slot (cap, gap and week checked in the database; kk_vwa holds one
    // row per account, reset when the week changes, so no weekly history is kept) and adds to the village's count
    async addVW(h, wk, v, win, now) {
      const r = await q(`WITH c AS (INSERT INTO kk_vwa (h, wk, n, at) VALUES ($1, $2, 1, $3) ON CONFLICT (h) DO UPDATE
          SET n = CASE WHEN kk_vwa.wk = $2 THEN kk_vwa.n + 1 ELSE 1 END, wk = $2, at = $3
          WHERE $3 - kk_vwa.at >= $5 AND (kk_vwa.wk <> $2 OR kk_vwa.n < $4) RETURNING n)
        INSERT INTO kk_vw (wk, v, w, g) SELECT $2, $6, $7, 1 FROM c ON CONFLICT (wk, v) DO UPDATE SET w = kk_vw.w + EXCLUDED.w, g = kk_vw.g + 1
        RETURNING 1`, [h, wk, now, VW_MAX, VW_GAP, v, win ? 1 : 0]);
      return r.rows.length > 0; },
    async getVW(wk) { const r = await q(`SELECT v, w, g FROM kk_vw WHERE wk = $1`, [wk]); const m = new Map(r.rows.map(x => [x.v, x]));
      return VILLAGES.map(v => ({ v, w: m.has(v) ? +m.get(v).w : 0, g: m.has(v) ? +m.get(v).g : 0 })); },
    async close() { await pool.end(); },
  };
}

// codes: KK- and four groups of four from an alphabet without 0/O/1/I (80 bits); the client makes them
const CODE_RE = /^KK(-[A-HJ-NP-Z2-9]{4}){4}$/;
const hashCode = code => crypto.createHash('sha256').update('kagekami-acct:' + code).digest('hex');
// what other players see on the leaderboard instead of anything about the account: a short hash of the hash
const pubOf = h => 'a' + crypto.createHash('sha256').update('pub:' + h).digest('hex').slice(0, 12);
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
function cleanRank(m) {
  if (!m || typeof m !== 'object' || !MODES.includes(m.mode)) return null;
  const g = clampInt(m.g, 0, 100000), w = clampInt(m.w, 0, g);
  return { mode: m.mode, nm: cleanName(m.nm), tier: clampInt(m.tier, -1, KAGE), seals: clampInt(m.seals, 0, 100000), mmr: clampInt(m.mmr, 0, 10000), g, w, at: Date.now() };
}

// Server 2.6: a ranked row is held to what the game's own rules (Rank in the game, 13.44+) allow. The game places a player
// after RK_PLACE (5) games at Chūnin at most with up to 80 seals, a win then gives at most 30 seals, and 100 seals promote;
// so after g games rank * 100 + seals is at most 280 + 30 * (g - 5). On top of that, games played go up by at most one per
// RANK_GAME_MS since the account's last row (or since the account was made). A row with fewer games than the last one is a
// new season and starts again from the account's age. Anything beyond is cut back, never refused, so a real player's
// board keeps updating.
const RK_PLACE = 5, RANK_GAME_MS = 2 * 60 * 1000;
// Server 2.7: credit ({games, wins}, from the matches the server itself saw this player seated in) caps the new games and
// wins, and with a placed row the rank can rise by at most 30 seals a counted win.
function checkRank(row, prev, since, now, gameMs = RANK_GAME_MS, credit = null, winSeals = 30) {
  winSeals = Math.max(1, Math.min(30, Math.round(+winSeals) || 30));   // 2.7.2: most seals one counted win may add (KK_RANK_WIN_SEALS)
  const r = { ...row }, base = prev && r.g >= prev.g ? prev : null, g0 = base ? base.g : 0, w0 = base ? base.w : 0;
  if (gameMs > 0) { const room = 1 + Math.floor(Math.max(0, now - (base ? base.at : since)) / gameMs); if (r.g > g0 + room) r.g = g0 + room; }
  if (credit) { r.g = Math.min(r.g, g0 + credit.games); r.w = Math.min(r.w, w0 + credit.wins); }
  r.w = Math.min(r.w, r.g); if (base) r.w = Math.min(r.w, base.w + (r.g - base.g));
  if (base && r.g === base.g) { r.tier = base.tier; r.seals = base.seals; r.mmr = base.mmr; r.w = base.w; return r; }   // no new game, no new rank
  if (r.g < RK_PLACE || r.tier < 0) { r.tier = -1; r.seals = 0; }
  else { let cap = 280 + winSeals * (r.g - RK_PLACE); if (credit && base && base.tier >= 0 && base.g >= RK_PLACE) cap = Math.min(cap, base.tier * 100 + base.seals + winSeals * Math.max(0, r.w - base.w));
    let pts = r.tier * 100 + r.seals; if (pts > cap) { pts = cap; r.tier = Math.min(KAGE, Math.floor(pts / 100)); r.seals = pts - r.tier * 100; } }
  // rating moves at most 64 a game (the placement K factor)
  const m0 = base ? base.mmr : 1000, dm = 64 * (r.g - g0) + (base ? 0 : 200); r.mmr = Math.max(m0 - dm, Math.min(m0 + dm, r.mmr));
  return r;
}

function open(o = {}) {
  const log = o.log || (() => {});
  if (o.databaseUrl) return postgres(o.databaseUrl, log);
  if (o.memory) return memory();
  return null;
}
module.exports = { open, checkRank, RANK_GAME_MS, CODE_RE, hashCode, pubOf, cleanRank, cleanName, MODES, MAX_SAVE, KAGE, KAGE_TOP, VILLAGES, VW_MAX, VW_GAP, MATCH_MODES, VW_SKIP, weekOf };
