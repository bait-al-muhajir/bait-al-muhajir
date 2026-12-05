// Step 2 – integration tests against a LOCAL copy of each restaurant's database (built from the repo's supabase-setup.sql).
// Never points at the live Supabase projects.
import {describe, it, expect, beforeAll, afterAll} from "vitest";
import pg from "pg";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {loadPos, order, REPO} from "../helpers/loadPos.js";

const DB = process.env.POS_DB || "pos_almuhajer";
const DOMAIN = process.env.POS_DOMAIN || "almuhajer.staff";
const OTHER = DOMAIN === "almuhajer.staff" ? "muhajir.staff" : "almuhajer.staff";
const cfg = {host: process.env.PGHOST || "localhost", user: process.env.PGUSER || "tester", password: process.env.PGPASSWORD || "tester", database: DB};
let db, pos;
const U = {staff: randomUUID(), look: randomUUID(), noflag: randomUUID(), other: randomUUID(), outsider: randomUUID()};

// run sql as a Supabase role ("anon" or a logged-in user id), inside a transaction that is rolled back unless keep=true
async function as(who, sql, params = [], keep = false) {
  const c = await db.connect();
  try {
    await c.query("begin");
    if (who === "anon") await c.query("set local role anon");
    else { await c.query("set local role authenticated"); await c.query("select set_config('request.jwt.claim.sub', $1, true)", [who]); }
    const r = await c.query(sql, params);
    await c.query(keep ? "commit" : "rollback");
    return r.rows;
  } catch (e) { await c.query("rollback").catch(() => {}); throw e; } finally { c.release(); }
}
const fails = async (p, re) => { let err; try { await p; } catch (e) { err = e; } expect(err, "expected the database to refuse").toBeTruthy(); if (re) expect(String(err.message)).toMatch(re); };
const asStaff = (sql, p, keep) => as(U.staff, sql, p, keep);

beforeAll(async () => {
  db = new pg.Pool(cfg);
  // rebuild a clean copy from the repo's own SQL (also proves the setup is safe to run again)
  await db.query(readFileSync(resolve("integration/supabase-shim.sql"), "utf8"));
  await db.query("drop schema if exists public cascade; create schema public; grant usage on schema public to anon, authenticated, service_role;");
  await db.query("delete from auth.users; drop sequence if exists public.order_no_seq");
  await db.query(readFileSync(resolve(REPO, "supabase-setup.sql"), "utf8"));
  // push tables as the kit creates them (keys are dummies)
  await db.query(`create table if not exists public.push_subs (endpoint text primary key, p256dh text, auth text, role text, created_at timestamptz default now());
    alter table public.push_subs enable row level security;
    create policy "staff read subs" on public.push_subs for select to authenticated using ((select public.is_staff()));
    create policy "staff add subs" on public.push_subs for insert to authenticated with check ((select public.is_staff()));
    revoke all on public.push_subs from anon; grant select, insert, update, delete on public.push_subs to authenticated;
    create table if not exists public.push_config (id int primary key check (id = 1), vapid_private_jwk jsonb, cron_secret text);
    alter table public.push_config enable row level security; revoke all on public.push_config from anon, authenticated;
    insert into public.push_config values (1, '{"d":"secret"}', 'cron-secret');`);
  const add = (id, email, staff) => db.query("insert into auth.users (id, email, raw_app_meta_data) values ($1, $2, $3)", [id, email, staff ? {staff: true} : {}]);
  await add(U.staff, "pos@" + DOMAIN, true);
  await add(U.look, "pos2@" + DOMAIN + ".evil.com", true);        // look-alike email, even if marked
  await add(U.noflag, "signup@" + DOMAIN, false);                 // signed up alone: right domain, not marked
  await add(U.other, "pos@" + OTHER, true);                       // the OTHER restaurant's staff login
  await add(U.outsider, "someone@gmail.com", false);
  pos = await loadPos();
}, 180000);
afterAll(async () => { await db.end(); pos && pos.close(); });

describe("setup SQL", () => {
  it("can be run again on a database that already holds orders, and keeps them", async () => {
    await asStaff("insert into pos_docs (kind, id, data) values ('order', 'keep-me', '{\"no\":1}')", [], true);
    await db.query(readFileSync(resolve(REPO, "supabase-setup.sql"), "utf8"));
    const r = await db.query("select data from pos_docs where id = 'keep-me'");
    expect(r.rows[0].data.no).toBe(1);
  });
  it("RISK (check sign-ups are OFF): running it again marks every login ending in the staff domain as staff", async () => {
    expect((await as(U.noflag, "select public.is_staff() as s"))[0].s).toBe(true);
    await db.query("update auth.users set raw_app_meta_data = '{}' where id = $1", [U.noflag]); // put the test account back
  });
});

describe("who counts as staff", () => {
  it.each([["staff login", "staff", true], ["look-alike email", "look", false], ["right domain but not marked by owner", "noflag", false], ["other restaurant's login", "other", false], ["random account", "outsider", false]])(
    "%s → is_staff = %s", async (_, k, want) => {
      const r = await as(U[k], "select public.is_staff() as s");
      expect(r[0].s).toBe(want);
    });
});

describe("order lifecycle saved in the database", () => {
  it("create → add items → status → payment → closed, read back exactly", async () => {
    const o = order([[25, 2]], {id: "life-1", no: 2001, type: "table", table: 3});
    await asStaff("insert into pos_docs (kind, id, data) values ('order', $1, $2)", [o.id, o], true);
    o.items.push({k: "k9", id: "y", name: "Juice", opt: "Regular", price: 12, qty: 1, round: 2});
    await asStaff("update pos_docs set data = $2 where kind = 'order' and id = $1", [o.id, o], true);
    Object.assign(o, {status: "done", pay: "Cash", cash: 100, closed: Date.now(), closedBy: "Tester"});
    const t0 = (await db.query("select updated_at from pos_docs where id = $1", [o.id])).rows[0].updated_at;
    await new Promise(r => setTimeout(r, 20));
    await asStaff("insert into pos_docs (kind, id, data) values ('order', $1, $2) on conflict (kind, id) do update set data = excluded.data", [o.id, o], true);
    const row = (await asStaff("select data, updated_at, public.order_total(data) as t from pos_docs where kind = 'order' and id = $1", [o.id]))[0];
    expect(row.data).toEqual(o);
    expect(+row.t).toBe(62);
    expect(row.updated_at > t0).toBe(true); // the server stamps every change, so other screens pick it up
  });
  it("order numbers are shared and never repeat", async () => {
    const a = (await asStaff("select public.next_order_no() as n", [], true))[0].n, b = (await asStaff("select public.next_order_no() as n", [], true))[0].n;
    expect(+b).toBe(+a + 1);
  });
  it("order number can be moved up, but not by a huge jump", async () => {
    await fails(asStaff("select public.ensure_min_order_no(999999999)"), /too large/);
  });
});

describe("the database total matches the POS total", () => {
  const cases = [[[[25, 2], [7, 1]], {}], [[[25, 2], [40, 1, {void: true}]], {}], [[[25, 2]], {disc: 10}], [[[25, 1]], {disc: 100}], [[[0.1, 1], [0.2, 1]], {}], [[[1.15, 3]], {}], [[[99, 99]], {}], [[[30, 1], [5, 1, {mid: "dfee"}]], {}], [[], {}]];
  it.each(cases.map((c, i) => [i, ...c]))("case %s", async (_, items, extra) => {
    const o = order(items, extra);
    pos.w.__o = o; const js = pos.w.eval("total(__o)");
    const sql = +(await db.query("select public.order_total($1::jsonb) as t", [o])).rows[0].t;
    expect(sql).toBeCloseTo(js, 2);
  });
});

describe("security rules: the public (website visitors)", () => {
  it("can read the menu", async () => {
    await asStaff("insert into pos_docs (kind, id, data) values ('menu', 'main', '{\"menu\":[]}') on conflict do nothing", [], true);
    expect((await as("anon", "select kind from pos_docs")).every(r => r.kind === "menu")).toBe(true);
  });
  it("cannot see orders, settings, drivers or customers", async () => {
    await asStaff("insert into pos_docs (kind, id, data) values ('config', 'main', '{\"settings\":{\"staff\":[{\"h\":\"pinhash\"}]}}'), ('customer', '971500000000', '{\"name\":\"A\"}') on conflict do nothing", [], true);
    expect(await as("anon", "select * from pos_docs where kind <> 'menu'")).toEqual([]);
  });
  it("cannot change or delete anything in pos_docs", async () => {
    await fails(as("anon", "update pos_docs set data = '{}' where kind = 'menu'"));
    await fails(as("anon", "delete from pos_docs"));
    await fails(as("anon", "insert into pos_docs (kind, id, data) values ('order', 'x', '{}')"));
  });
  it("can send a website order but cannot read anyone's orders", async () => {
    await as("anon", "insert into web_orders (data) values ($1)", [{name: "Ali", phone: "0501234567", items: [{mid: "mandi0", qty: 1}]}], true);
    await fails(as("anon", "select * from web_orders"));
  });
  it("cannot mark an order as already processed, or pick its own id or time", async () => {
    const id = randomUUID();
    await as("anon", "insert into web_orders (id, created_at, data, processed) values ($1, '2000-01-01', '{}', false)", [id], true);
    const r = await db.query("select id, created_at, processed from web_orders where id = $1", [id]);
    expect(r.rows.length).toBe(0); // the server replaced the id
    const r2 = await as("anon", "insert into web_orders (data, processed) values ('{\"x\":1}', true)", [], true).catch(e => e);
    if (!(r2 instanceof Error)) expect(+(await db.query("select count(*) from web_orders where processed and data->>'x' = '1'")).rows[0].count).toBe(0);
  });
  it("cannot change or delete website orders", async () => {
    await fails(as("anon", "update web_orders set processed = true"));
    await fails(as("anon", "delete from web_orders"));
  });
  it("oversized orders are refused", async () => {
    await fails(as("anon", "insert into web_orders (data) values ($1)", [{note: "x".repeat(21000)}]));
  });
  it("cannot get order numbers, driver events, push phones or push keys", async () => {
    await fails(as("anon", "select public.next_order_no()"));
    await fails(as("anon", "select * from driver_events"));
    await fails(as("anon", "select * from push_subs"));
    await fails(as("anon", "select * from push_config"));
  });
});

describe("security rules: logins that are not staff", () => {
  it.each(["look", "noflag", "other", "outsider"])("%s sees no orders and cannot write", async k => {
    await asStaff("insert into pos_docs (kind, id, data) values ('order', 'sec-1', '{\"no\":5}') on conflict do nothing", [], true);
    expect(await as(U[k], "select * from pos_docs where kind <> 'menu'")).toEqual([]);
    expect(await as(U[k], "select * from web_orders")).toEqual([]);
    await fails(as(U[k], "insert into pos_docs (kind, id, data) values ('order', 'evil', '{}')"));
    const upd = await as(U[k], "update pos_docs set data = '{}' where id = 'sec-1' returning id");
    expect(upd).toEqual([]);
    const del = await as(U[k], "delete from pos_docs where id = 'sec-1' returning id");
    expect(del).toEqual([]);
    await fails(as(U[k], "select public.next_order_no()"), /not allowed/);
    await fails(as(U[k], "select * from push_config"));
  });
});

describe("staff roles inside the POS (owner / cashier / waiter)", () => {
  it("KNOWN RISK: the database has one staff login, so a cashier's screen can read owner-only data such as PIN hashes", async () => {
    const r = await asStaff("select data->'settings'->'staff' as s from pos_docs where kind = 'config' and id = 'main'");
    expect(r[0].s).toBeTruthy(); // documented in the report: roles are enforced by the app, not the database
  });
});

describe("customer order tracking", () => {
  const track = "T".repeat(10) + randomUUID().replace(/-/g, "").slice(0, 20);
  it("shows status, dishes and total, but never phone, name or address", async () => {
    const o = order([[25, 2], [9, 1, {void: true}]], {id: "trk-1", type: "delivery", status: "out", track, disc: 5, cust: {name: "Ali", phone: "0501234567", addr: "Villa 9"}, driver: "d1"});
    await asStaff("insert into pos_docs (kind, id, data) values ('driver', 'd1', '{\"name\":\"Ravi Kumar\",\"key\":\"secretkeysecretkeysecretkey\"}'), ('order', $1, $2) on conflict do nothing", [o.id, o], true);
    const r = (await as("anon", "select public.track_order($1) as t", [track]))[0].t;
    expect(r.status).toBe("out"); expect(+r.total).toBe(45); expect(r.driver).toBe("Ravi");
    const s = JSON.stringify(r);
    expect(s).not.toContain("0501234567"); expect(s).not.toContain("Villa"); expect(s).not.toContain("Ali"); expect(s).not.toContain("secretkey");
  });
  it("short or odd codes return nothing", async () => {
    expect((await as("anon", "select public.track_order('abc') as t"))[0].t).toBe(null);
    expect((await as("anon", "select public.track_order($1) as t", ["' or 1=1 --" + "x".repeat(20)]))[0].t).toBe(null);
  });
  it("a website order not yet opened shows as sent", async () => {
    const t2 = "W".repeat(30);
    await as("anon", "insert into web_orders (data) values ($1)", [{track: t2, mode: "Delivery", total: 50, phone: "0509999999", items: [{name: "Mandi", qty: 1}]}], true);
    const r = (await as("anon", "select public.track_order($1) as t", [t2]))[0].t;
    expect(r.status).toBe("sent"); expect(JSON.stringify(r)).not.toContain("0509999999");
  });
});

describe("driver link", () => {
  const K1 = "k1".repeat(13), K2 = "k2".repeat(13);
  beforeAll(async () => {
    const d = (id, key, active = true) => ({name: id + " Driver", key, active});
    const o = (id, drv, status) => order([[40, 1]], {id, type: "delivery", status, driver: drv, cust: {name: "C", phone: "0500000000", addr: "A"}, created: Date.now()});
    await asStaff(`insert into pos_docs (kind, id, data) values ('driver','dA',$1),('driver','dB',$2),('driver','dOff',$3),('order','oA',$4),('order','oB',$5),('order','oA2',$6)
      on conflict (kind, id) do update set data = excluded.data`,
      [d("dA", K1), d("dB", K2), d("dOff", "k3".repeat(13), false), o("oA", "dA", "out"), o("oB", "dB", "out"), o("oA2", "dA", "open")], true);
  });
  it("a driver sees only his own deliveries", async () => {
    const r = (await as("anon", "select public.driver_me($1) as r", [K1]))[0].r;
    expect(r.ok).toBe(true); expect(r.jobs.map(j => j.id).sort()).toEqual(["oA", "oA2"]);
  });
  it("cannot mark another driver's order delivered", async () => {
    const r = (await as("anon", "select public.driver_done($1, 'oB') as r", [K1]))[0].r;
    expect(r.ok).toBe(false); expect(r.msg).toBe("not yours");
  });
  it("cannot mark an order delivered while it is still being cooked", async () => {
    const r = (await as("anon", "select public.driver_done($1, 'oA2') as r", [K1]))[0].r;
    expect(r.ok).toBe(false);
  });
  it("Delivered is recorded once even if tapped twice", async () => {
    await as("anon", "select public.driver_done($1, 'oA')", [K1], true);
    await as("anon", "select public.driver_done($1, 'oA')", [K1], true);
    expect(+(await db.query("select count(*) from driver_events where order_id = 'oA' and not processed")).rows[0].count).toBe(1);
  });
  it("a switched-off driver or a wrong link gets nothing", async () => {
    expect((await as("anon", "select public.driver_me($1) as r", ["k3".repeat(13)]))[0].r.ok).toBe(false);
    expect((await as("anon", "select public.driver_me($1) as r", ["zz".repeat(13)]))[0].r.ok).toBe(false);
  });
});

describe("dishes removed with a reason (as the POS saves them)", () => {
  const removed = {reason: "Customer changed mind", remark: "no onions left", by: "Ali", at: 1};
  it("are not counted in the server total", async () => {
    const o = order([[25, 2], [28, 1, {void: removed}]]);
    expect(+(await db.query("select public.order_total($1::jsonb) as t", [o])).rows[0].t).toBe(50);
  });
  it("do not show on the customer tracking page, and the total is right", async () => {
    const t = "R".repeat(30), o = order([[25, 2], [28, 1, {void: removed, name: "Removed Dish"}]], {id: "trk-rm", status: "open", track: t});
    await asStaff("insert into pos_docs (kind, id, data) values ('order', $1, $2) on conflict (kind, id) do update set data = excluded.data", [o.id, o], true);
    const r = (await as("anon", "select public.track_order($1) as t", [t]))[0].t;
    expect(+r.total).toBe(50); expect(JSON.stringify(r.items)).not.toContain("Removed Dish");
  });
  it("are not in the cash the driver is told to collect", async () => {
    const K = "rm".repeat(13), o = order([[40, 1], [30, 1, {void: removed}]], {id: "drv-rm", type: "delivery", status: "out", driver: "dRm", cust: {name: "C", phone: "0500000000", addr: "A"}});
    await asStaff("insert into pos_docs (kind, id, data) values ('driver', 'dRm', $1), ('order', $2, $3) on conflict (kind, id) do update set data = excluded.data", [{name: "R", key: K, active: true}, o.id, o], true);
    const r = (await as("anon", "select public.driver_me($1) as r", [K]))[0].r;
    expect(+r.jobs[0].total).toBe(40); expect(r.jobs[0].items.length).toBe(1);
  });
});

describe("the update script for the live database", () => {
  it("fixes removed dishes on a database built from the current live setup, and changes no data", async () => {
    // the functions as they were live on 5 Dec 2026 (before the fix): removed dishes only counted as removed when exactly true
    const live = readFileSync(resolve(REPO, "supabase-setup.sql"), "utf8").replaceAll("coalesce(i->>'void', 'false') = 'false'", "coalesce(i->>'void', 'false') <> 'true'");
    const c = await db.connect();
    try {
      await c.query("drop schema if exists livecopy cascade");
      // run the live functions in this database, then the update script, and compare
      await c.query(live.replace(/^-- 6\.[\s\S]*?where email like[^;]*;/m, ""));
      const o = order([[25, 2], [28, 1, {void: {reason: "x"}}]]);
      expect(+(await c.query("select public.order_total($1::jsonb) as t", [o])).rows[0].t).toBe(78); // the bug, as it is live today
      const before = (await c.query("select md5(string_agg(kind || id || data::text, ',' order by kind, id)) as h, count(*) as n from pos_docs")).rows[0];
      await c.query(readFileSync(resolve(REPO, "supabase-update-removed-dishes.sql"), "utf8"));
      expect(+(await c.query("select public.order_total($1::jsonb) as t", [o])).rows[0].t).toBe(50);
      const after = (await c.query("select md5(string_agg(kind || id || data::text, ',' order by kind, id)) as h, count(*) as n from pos_docs")).rows[0];
      expect(after).toEqual(before);
    } finally { c.release(); }
  });
});
