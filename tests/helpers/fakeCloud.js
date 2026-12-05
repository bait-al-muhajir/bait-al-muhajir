// A stand-in for supabase-js that runs every call against the LOCAL Postgres copy, as the logged-in staff user,
// so several simulated POS screens can sync with each other exactly as they do through the real cloud.
// Realtime is simulated: every write made through any screen is sent to the other screens' listeners.
import pg from "pg";
import {JSDOM, VirtualConsole} from "jsdom";
import {IDBFactory, IDBKeyRange} from "fake-indexeddb";
import {posSource} from "./loadPos.js";

export function cloud({database, staffId, email}) {
  const pool = new pg.Pool({host: process.env.PGHOST || "localhost", user: process.env.PGUSER || "tester", password: process.env.PGPASSWORD || "tester", database, max: 20});
  const listeners = []; // {client, table, event, cb}
  const stats = {queries: 0};
  async function run(sql, params, who = staffId) {
    stats.queries++;
    const c = await pool.connect();
    try {
      await c.query("begin");
      if (who === "anon") await c.query("set local role anon");
      else { await c.query("set local role authenticated"); await c.query("select set_config('request.jwt.claim.sub', $1, true)", [who]); }
      const r = await c.query(sql, params); await c.query("commit"); return r.rows;
    } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
  }
  function emit(from, table, eventType, rows) {
    for (const l of listeners) {
      if (l.table !== table || (l.event !== "*" && l.event !== eventType) || !l.client.online || !l.client.live) continue;
      rows.forEach(r => setTimeout(() => { if (l.client.online) l.cb(l.client.w.JSON.parse(JSON.stringify(eventType === "DELETE" ? {eventType, old: r, new: {}} : {eventType, new: r, old: {}}))); }, 5));
    }
  }
  function client(name) {
    const me = {name, online: true, live: true, w: null};
    const off = () => ({data: null, error: {message: "Failed to fetch"}});
    const wrap = v => me.w ? me.w.JSON.parse(JSON.stringify(v)) : v;
    function builder(table) {
      const q = {table, op: "select", cols: "*", where: [], order: null, range: null, limit: null, single: false, rows: null, set: null, returning: false};
      const add = (sql, v) => { q.where.push([sql, v]); return b; };
      const b = {
        select(cols) { if (q.op === "select") q.cols = cols || "*"; else q.returning = true; return b; },
        insert(rows) { q.op = "insert"; q.rows = [].concat(rows); return b; },
        upsert(rows) { q.op = "upsert"; q.rows = [].concat(rows); return b; },
        update(set) { q.op = "update"; q.set = set; return b; },
        delete() { q.op = "delete"; return b; },
        eq(c, v) { return add(`${c} = $`, v); }, neq(c, v) { return add(`${c} <> $`, v); },
        gt(c, v) { return add(`${c} > $`, v); }, gte(c, v) { return add(`${c} >= $`, v); }, lt(c, v) { return add(`${c} < $`, v); },
        in(c, v) { return add(`${c} = any($)`, v); },
        order(c, o) { q.order = `${c} ${o && o.ascending === false ? "desc" : "asc"}`; return b; },
        range(a, z) { q.range = [a, z]; return b; }, limit(n) { q.limit = n; return b; },
        maybeSingle() { q.single = true; return b; },
        then(res, rej) { return exec().then(res, rej); }
      };
      async function exec() {
        if (!me.online) return off();
        const params = [], where = q.where.length ? " where " + q.where.map(([s, v]) => { params.push(v); return s.replace("$", "$" + params.length); }).join(" and ") : "";
        try {
          let rows;
          if (q.op === "select") {
            let sql = `select ${q.cols} from public.${table}${where}`;
            if (q.order) sql += " order by " + q.order;
            if (q.range) sql += ` offset ${q.range[0]} limit ${q.range[1] - q.range[0] + 1}`; else if (q.limit) sql += " limit " + q.limit;
            rows = await run(sql, params);
            return {data: wrap(q.single ? rows[0] || null : rows), error: null};
          }
          if (q.op === "insert" || q.op === "upsert") {
            const cols = Object.keys(q.rows[0]), vals = [], ps = [];
            q.rows.forEach(r => vals.push("(" + cols.map(c => { ps.push(typeof r[c] === "object" && r[c] !== null ? JSON.stringify(r[c]) : r[c]); return "$" + ps.length; }).join(",") + ")"));
            let sql = `insert into public.${table} (${cols.join(",")}) values ${vals.join(",")}`;
            if (q.op === "upsert") sql += ` on conflict (kind, id) do update set ${cols.filter(c => !["kind", "id"].includes(c)).map(c => `${c} = excluded.${c}`).join(",")}`;
            rows = await run(sql + " returning *", ps);
            emit(me, table, q.op === "insert" ? "INSERT" : "UPDATE", rows);
            return {data: q.returning ? wrap(rows) : null, error: null};
          }
          if (q.op === "update") {
            const sets = Object.keys(q.set).map((c, i) => `${c} = $${i + 1}`);
            const w2 = q.where.map(([s], i) => s.replace("$", "$" + (sets.length + i + 1)));
            const allP = Object.values(q.set).concat(q.where.map(x => x[1]));
            rows = await run(`update public.${table} set ${sets.join(",")}${w2.length ? " where " + w2.join(" and ") : ""} returning *`, allP);
            emit(me, table, "UPDATE", rows);
            return {data: q.returning ? wrap(rows) : null, error: null};
          }
          if (q.op === "delete") {
            rows = await run(`delete from public.${table}${where} returning *`, params);
            emit(me, table, "DELETE", rows);
            return {data: null, error: null};
          }
        } catch (e) { return {data: null, error: {message: e.message}}; }
      }
      return b;
    }
    me.sb = {
      from: builder,
      async rpc(fn, args) {
        if (!me.online) return off();
        const keys = Object.keys(args || {});
        try { const r = await run(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(",")}) as v`, keys.map(k => args[k])); return {data: wrap(r[0].v), error: null}; }
        catch (e) { return {data: null, error: {message: e.message}}; }
      },
      auth: {
        async getSession() { return {data: {session: {user: {email}, access_token: "test"}}}; },
        async signInWithPassword() { return {data: {}, error: null}; }, async signOut() { return {}; },
        onAuthStateChange() { return {data: {subscription: {unsubscribe() {}}}}; }
      },
      channel() {
        const ch = {
          on(_t, f, cb) { listeners.push({client: me, table: f.table, event: f.event, cb}); return ch; },
          subscribe(cb) { setTimeout(() => cb && cb("SUBSCRIBED"), 5); return ch; }
        };
        return ch;
      },
      removeChannel() {}
    };
    return me;
  }
  return {pool, run, client, stats, end: () => pool.end()};
}

// opens one POS screen (its own browser storage) connected to the shared test cloud
export async function screen(cl, name, {user} = {}) {
  const me = cl.client(name), errors = [];
  const vc = new VirtualConsole(); vc.on("jsdomError", e => errors.push(String(e && e.message || e)));
  const html = posSource().replace("/*OFFLINE*/true", "/*OFFLINE*/false");
  const dom = new JSDOM(html, {
    url: `https://${name}.pos.test/pos.html`, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.indexedDB = new IDBFactory(); w.IDBKeyRange = IDBKeyRange;
      w.supabase = {createClient: () => me.sb};
      w.print = () => {}; w.open = () => null; w.fetch = async () => ({ok: false, text: async () => ""});
      w.matchMedia = () => ({matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}});
      w.HTMLCanvasElement.prototype.getContext = () => null;
      Object.defineProperty(w.navigator, "onLine", {get: () => me.online});
    }
  });
  const w = me.w = dom.window;
  for (let i = 0; i < 400 && !w.eval("typeof initialDone !== 'undefined' && initialDone"); i++) await new Promise(r => setTimeout(r, 25));
  w.eval(`printHTML = h => { (window.__prints = window.__prints || []).push(h); }; beep = () => {};`);
  if (user) w.eval(`S.user = ${JSON.stringify(user)}; render && render();`);
  const s = {
    name, w, me, errors, dom,
    eval: code => w.eval(code),
    get: code => JSON.parse(JSON.stringify(w.eval(code) ?? null)),
    async push() { await w.eval("pushSync(true)"); for (let i = 0; i < 200 && w.eval("cloud.busy"); i++) await new Promise(r => setTimeout(r, 20)); },
    async pull() { w.eval("localStorage.setItem(KEY + '_pulled', new Date(Date.now() - 600000).toISOString())"); await w.eval("pullSince()"); await new Promise(r => setTimeout(r, 30)); },
    goOffline() { me.online = false; w.dispatchEvent(new w.Event("offline")); },
    async goOnline() { me.online = true; w.dispatchEvent(new w.Event("online")); await new Promise(r => setTimeout(r, 50)); },
    close() { me.online = false; w.close(); }
  };
  return s;
}
