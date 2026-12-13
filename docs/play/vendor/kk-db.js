// Web copy for the browser demo (website/make_play.py): the seed is read from beside the page.
// Kage Kami desktop: window.claude.use("db") without claude.ai. The game keeps custom icons, voice lines and store setup in
// the artifact's shared db; the desktop app ships a copy of it (kk://game/saved-online.json, exported from the online game
// at each release), and edits made in the app are kept on this computer (localStorage) on top of that copy.
(() => {
  const SEED = fetch("saved-online.json").then(r => r.ok ? r.json() : {}).catch(() => ({}));
  const key = c => "kk-db-" + c;
  const local = c => { try { return JSON.parse(localStorage.getItem(key(c)) || "{}") || {}; } catch (e) { return {}; } };   // id -> doc, or null for deleted
  const saveLocal = (c, m) => { try { localStorage.setItem(key(c), JSON.stringify(m)); } catch (e) { throw { code: "quota_exceeded", message: "This computer's storage for the game is full." }; } };
  const subs = {};   // collection -> Set of listeners
  async function docs(c) {
    const seed = (await SEED)[c] || {}, mine = local(c), all = { ...seed };
    for (const [id, d] of Object.entries(mine)) { if (d === null) delete all[id]; else all[id] = d; }
    return Object.entries(all).map(([id, d]) => ({ id, exists: true, data: () => JSON.parse(JSON.stringify(d)) }));
  }
  const notify = async c => { const s = subs[c]; if (!s || !s.size) return; const d = await docs(c); for (const f of s) try { f({ docs: d, size: d.length, empty: !d.length }); } catch (e) { console.error(e); } };
  const write = (c, id, d) => { const m = local(c); m[id] = d; saveLocal(c, m); notify(c); return Promise.resolve(); };
  // with an account (server 2.2) the ranked board is the server's shared leaderboard and the save lives with the account
  const A = () => window.__kkAcct || null;
  const acctOn = async () => { const a = A(); return !!(a && await a.ready); };
  const MODES = ["ffa", "duel"];
  let boardC = null, boardAt = 0, boardP = null;
  async function boardDocs(fresh) {   // both modes, kept for a few seconds so several readers share one request
    if (!fresh && boardC && Date.now() - boardAt < 5000) return boardC;
    if (boardP) return boardP;
    boardP = boardFetch().then(d => { boardC = d; boardAt = Date.now(); boardP = null; return d; }, e => { boardP = null; throw e; });
    return boardP;
  }
  async function boardFetch() {
    const a = A(), me = a.me(), by = a.by(), out = [];
    for (const mode of MODES) { const r = await a.ask({ t: "top", mode }).catch(() => null); if (!r || !r.rows) continue;
      for (const x of r.rows) { const mine = x.id === me; out.push({ id: x.id + "_" + mode, exists: true, data: () => ({ ...x, by: mine && by ? by : x.id }) }); } }
    return out;
  }
  const rankSubs = new Set(); let rankT = 0;
  const rankPoll = async () => { clearTimeout(rankT); if (!rankSubs.size) return; try { const d = await boardDocs(true); for (const f of rankSubs) try { f({ docs: d, size: d.length, empty: !d.length }); } catch (e) {} } catch (e) {} rankT = setTimeout(rankPoll, 60000); };
  const rankedAcct = {
    doc: id => ({ id, get: async () => ({ id, exists: false, data: () => undefined }),
      set: async b => {   // 19.3+ writes one doc per player ({nm, rows: {mode: {...}}}); older games wrote one row per mode
        const rows = b && b.rows && typeof b.rows === "object" ? Object.entries(b.rows).filter(([m]) => MODES.includes(m)).map(([m, r]) => ({ ...r, mode: m })) : [b];
        for (const r of rows) await A().ask({ t: "rank", row: { mode: r.mode, nm: b.nm, tier: r.tier, seals: r.seals, mmr: r.mmr, g: r.g, w: r.w } }).catch(() => {});
        setTimeout(rankPoll, 2500); },
      update: async () => {}, delete: async () => {} }),
    onSnapshot(fn) { rankSubs.add(fn); rankPoll(); return () => rankSubs.delete(fn); },
    get: async () => { const d = await boardDocs(); return { docs: d, size: d.length, empty: !d.length }; },
  };
  const saveAcct = (c, fallback) => ({
    doc: id => id !== "save" ? fallback.doc(id) : ({ id,
      get: async () => { const r = await A().ask({ t: "save" }); return r.d ? { id, exists: true, data: () => r.d } : { id, exists: false, data: () => undefined }; },
      set: async d => { for (let k = 0; k < 3; k++) { try { await A().ask({ t: "save", d }); return; } catch (e) { if (e.message !== "busy") throw e; await new Promise(r => setTimeout(r, 1800)); } } },
      update: async () => {}, delete: async () => {} }),
    onSnapshot: (f, e) => fallback.onSnapshot(f, e), get: () => fallback.get(),
  });
  // decide per call: the account may sign in after the game has asked for the collection
  const routed = c => {
    const loc = localCol(c), ranked = c === "ranked", save = /^data\/users\//.test(c);
    if (!ranked && !save) return loc;
    const pick = async () => (await acctOn()) ? (ranked ? rankedAcct : saveAcct(c, loc)) : loc;
    return {
      doc: id => ({ id, get: async () => (await pick()).doc(id).get(), set: async b => (await pick()).doc(id).set(b), update: async b => (await pick()).doc(id).update(b), delete: async () => (await pick()).doc(id).delete() }),
      onSnapshot(fn, err) { let off = null, dead = false; pick().then(x => { if (!dead) off = x.onSnapshot(fn, err); }); return () => { dead = true; if (off) off(); }; },
      get: async () => (await pick()).get(),
    };
  };
  const localCol = c => ({
    doc: id => ({
      id,
      get: async () => { const d = (await docs(c)).find(x => x.id === id); return d || { id, exists: false, data: () => undefined }; },
      set: body => write(c, id, body),
      update: async patch => { const cur = (await docs(c)).find(x => x.id === id); return write(c, id, { ...(cur ? cur.data() : {}), ...patch }); },
      delete: () => write(c, id, null),
    }),
    onSnapshot(fn, err) { (subs[c] = subs[c] || new Set()).add(fn); notify(c).catch(e => err && err(e)); return () => subs[c].delete(fn); },
    get: async () => { const d = await docs(c); return { docs: d, size: d.length, empty: !d.length }; },
  });
  const db = { collection: routed };
  const prev = window.claude;
  window.claude = { use: async n => n === "db" ? db : prev && typeof prev.use === "function" ? prev.use(n) : null };
})();
