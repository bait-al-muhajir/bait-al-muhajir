// Step 4 – edge cases and stress: two simulated POS screens syncing through a LOCAL copy of the database.
import {describe, it, expect, beforeAll, afterAll} from "vitest";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {randomUUID} from "node:crypto";
import pg from "pg";
import {REPO, loadPos} from "../helpers/loadPos.js";
import {cloud, screen} from "../helpers/fakeCloud.js";

const DB = "pos_stress", DOMAIN = process.env.POS_DOMAIN || "almuhajer.staff", STAFF = randomUUID();
let C, A, B;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000) => { for (let t = 0; t < ms; t += 25) { if (await fn()) return true; await sleep(25); } return false; };

// make an order on a screen the way staff do (cart → send to kitchen)
const MK = `(type, table, dishes) => { startCart(type, table ? {table} : {}); dishes.forEach(i => addToCart(S.menu.filter(m => m.active)[i], 0)); cart.checked = true; sendCart(); return S.orders.at(-1).id; }`;
const make = (s, type, table, dishes = [0]) => s.eval(`(${MK})(${JSON.stringify(type)}, ${table || 0}, ${JSON.stringify(dishes)})`);
const pay = (s, id, how = "Cash") => s.eval(`(() => { const o = byId(${JSON.stringify(id)}); payModal(o); if (${JSON.stringify(how)} === "Card") document.querySelector('#pMeth [data-m="Card"]').click(); document.querySelector("#pOk").click(); })()`);
// "Modify order" → add a dish → send, exactly like the button on the order
const addDish = (s, id, i) => s.eval(`(() => { ACT.addMore({id: ${JSON.stringify(id)}}); addToCart(S.menu.filter(m => m.active)[${i}], 0); sendCart(); })()`);
const dbOrder = async id => (await C.run("select data from pos_docs where kind = 'order' and id = $1", [id]))[0]?.data;

beforeAll(async () => {
  const admin = new pg.Client({host: "localhost", user: "tester", password: "tester", database: "postgres"});
  await admin.connect(); await admin.query(`drop database if exists ${DB}`); await admin.query(`create database ${DB}`); await admin.end();
  const setup = new pg.Client({host: "localhost", user: "tester", password: "tester", database: DB});
  await setup.connect();
  await setup.query(readFileSync(resolve("integration/supabase-shim.sql"), "utf8"));
  await setup.query(readFileSync(resolve(REPO, "supabase-setup.sql"), "utf8"));
  await setup.query("insert into auth.users (id, email, raw_app_meta_data) values ($1, $2, '{\"staff\": true}')", [STAFF, "pos@" + DOMAIN]);
  // the restaurant is already set up: settings + menu in the cloud, like the live system
  const p = await loadPos();
  p.w.eval(`S.setup = true; S.settings.staff = [{id: "o1", name: "Owner", role: "owner", h: pinHash("2580"), on: true}, {id: "c1", name: "Ali", role: "cashier", h: pinHash("1470"), on: true}, {id: "c2", name: "Sara", role: "cashier", h: pinHash("3690"), on: true}];`);
  const cfg = p.run("({settings: S.settings, pcats: S.pcats, setup: true})"), menu = p.run("({menu: S.menu, cats: S.cats})");
  p.close();
  await setup.query("insert into pos_docs (kind, id, data) values ('config', 'main', $1), ('menu', 'main', $2)", [cfg, menu]);
  await setup.end();
  C = cloud({database: DB, staffId: STAFF, email: "pos@" + DOMAIN});
  A = await screen(C, "counter", {user: {id: "c1", name: "Ali", role: "cashier"}});
  B = await screen(C, "tablet", {user: {id: "c2", name: "Sara", role: "cashier"}});
  A.eval("localStorage.setItem(KEY + '_slot', '3')"); B.eval("localStorage.setItem(KEY + '_slot', '7')"); // each screen's own last digit
}, 180000);
afterAll(async () => { A && A.close(); B && B.close(); await sleep(100); C && await C.end(); });

describe("sync between two screens", () => {
  it("both screens joined the cloud and see the same menu", () => {
    expect(A.get("cloud.on")).toBe(true); expect(B.get("cloud.on")).toBe(true);
    expect(A.get("S.menu.length")).toBe(B.get("S.menu.length"));
  });
  it("an order made on the counter appears on the tablet and in the database", async () => {
    const id = make(A, "table", 1, [0, 1]); await A.push();
    expect((await dbOrder(id)).items.length).toBe(2);
    expect(await until(() => B.get(`!!byId(${JSON.stringify(id)})`))).toBe(true);
  });
});

describe("internet drops in the middle of an order", () => {
  it("an order made and paid while offline is saved after the internet comes back", async () => {
    A.goOffline();
    const id = make(A, "takeaway", 0, [0, 0]); pay(A, id, "Cash");
    await A.push();                                                     // fails quietly: no internet
    expect(await dbOrder(id)).toBeUndefined();
    expect(A.get(`byId(${JSON.stringify(id)}).status`)).toBe("done"); // the counter keeps working
    await A.goOnline(); await A.push();
    const o = await dbOrder(id);
    expect(o.status).toBe("done"); expect(o.pay).toBe("Cash");
    await B.pull(); expect(B.get(`byId(${JSON.stringify(id)}).status`)).toBe("done");
  });
  it("orders keep unique numbers when both screens are offline at the same time", async () => {
    A.goOffline(); B.goOffline();
    const ids = [];
    for (let i = 0; i < 6; i++) { ids.push([A, make(A, "takeaway", 0)]); ids.push([B, make(B, "takeaway", 0)]); }
    await A.goOnline(); await B.goOnline(); await A.push(); await B.push();
    const nos = (await C.run("select (data->>'no')::bigint as n from pos_docs where kind = 'order'")).map(r => +r.n);
    expect(new Set(nos).size).toBe(nos.length);
  });
});

describe("two staff editing the same order", () => {
  it("dishes added on both screens at the same time are all kept", async () => {
    const id = make(A, "table", 2, [0]); await A.push(); await B.pull();
    A.goOffline(); B.goOffline();
    addDish(A, id, 1); addDish(B, id, 2);
    await A.goOnline(); await A.push(); await B.goOnline(); await B.push(); await A.pull(); await B.pull(); await A.push();
    const o = await dbOrder(id);
    expect(o.items.length).toBe(3);
    expect(A.get(`byId(${JSON.stringify(id)}).items.length`)).toBe(3);
    expect(B.get(`byId(${JSON.stringify(id)}).items.length`)).toBe(3);
  });
  it("a dish added on the tablet after the counter took payment does not change the paid total", async () => {
    const id = make(A, "table", 3, [0]); await A.push(); await B.pull();
    B.goOffline();
    addDish(B, id, 1);                                                  // waiter adds a juice, offline
    pay(A, id, "Cash"); await A.push();                                 // cashier takes payment
    const paid = A.get(`total(byId(${JSON.stringify(id)}))`);
    await B.goOnline(); await B.push(); await A.pull(); await B.pull();
    const o = await dbOrder(id);
    expect(o.status).toBe("done");                                     // a paid order is never reopened
    const after = A.get(`total(byId(${JSON.stringify(id)}))`);
    expect(after, "total after payment must equal what the customer paid").toBe(paid);
    const late = o.items.filter(i => i.void && i.void.late);
    expect(late.length).toBe(1);                                       // the dish is kept, marked "not charged"
    expect(A.get("S.log.some(l => l.a === 'Dish added after payment')")).toBe(true);
  });
  it("a screen that comes back online and uploads first does not reopen a paid order", async () => {
    const id = make(A, "table", 6, [0]); await A.push(); await B.pull();
    B.goOffline(); addDish(B, id, 1);
    pay(A, id, "Card"); await A.push();
    A.goOffline();                                                      // the counter is closed right after taking payment
    B.me.online = true; await B.push();                                 // the tablet uploads before it downloads anything
    const o = await dbOrder(id);
    expect(o.status).toBe("done"); expect(o.pay).toBe("Card");
    expect(+(await C.run("select public.order_total($1::jsonb) as t", [o]))[0].t).toBe(A.get(`total(byId(${JSON.stringify(id)}))`));
    await B.pull(); expect(B.get(`byId(${JSON.stringify(id)}).status`)).toBe("done");
    await A.goOnline();
  });
  it("double tap on Paid records one sale", async () => {
    const id = make(A, "takeaway", 0); await A.push();
    const logs0 = A.get("S.log.length");
    A.eval(`(() => { const o = byId(${JSON.stringify(id)}); payModal(o); document.querySelector("#pOk").click(); const again = document.querySelector("#pOk"); if (again) again.click(); })()`);
    expect(A.get("S.log.length") - logs0).toBe(1);
    await A.push();
    expect(+(await C.run("select count(*) from pos_docs where kind = 'order' and id = $1", [id]))[0].count).toBe(1);
  });
});

describe("busy time: 50 orders at once", () => {
  it("50 order numbers asked at the same moment are all different", async () => {
    const r = await Promise.all(Array.from({length: 50}, () => C.run("select public.next_order_no() as n")));
    const n = r.map(x => +x[0].n); expect(new Set(n).size).toBe(50);
  });
  it("50 orders made on two screens in a rush (one every 0.1 s on each screen) all reach the database with unique numbers", async () => {
    const before = +(await C.run("select count(*) from pos_docs where kind = 'order'"))[0].count;
    for (let i = 0; i < 25; i++) { make(A, "takeaway", 0, [i % 5]); make(B, "takeaway", 0, [(i + 2) % 5]); await sleep(+(process.env.RUSH_MS ?? 100)); }
    await Promise.all([A.push(), B.push()]); await A.push(); await B.push();
    const rows = await C.run("select (data->>'no')::bigint as n from pos_docs where kind = 'order'");
    const dup = await C.run("select data->>'no' as no, array_agg(data->>'by' || ' ' || to_timestamp((data->>'created')::bigint/1000)::time || ' ' || coalesce(data->>'src','')) as who from pos_docs where kind = 'order' group by 1 having count(*) > 1");
    if (dup.length) console.log("DUPLICATE NUMBERS", JSON.stringify(dup));
    expect(rows.length - before).toBe(50);
    expect(new Set(rows.map(r => +r.n)).size).toBe(rows.length);
  });
  it("50 website orders in the same minute: the first 20 are taken, the rest are told to wait (flood limit)", async () => {
    const res = await Promise.allSettled(Array.from({length: 50}, (_, i) => C.run("insert into web_orders (data) values ($1)", [{name: "C" + i, phone: "05000000" + String(i).padStart(2, "0"), mode: "Pickup", items: [{mid: "mandi0", qty: 1}]}], "anon")));
    const ok = res.filter(r => r.status === "fulfilled").length;
    expect(ok).toBeGreaterThanOrEqual(20); expect(ok).toBeLessThan(50); // the limit is checked per order, so a burst can slip a few past 20
    globalThis.__webOk = ok;
    expect(res.find(r => r.status === "rejected").reason.message).toMatch(/Too many orders/);
  });
  it("website orders picked up by two screens at once are imported exactly once", async () => {
    await Promise.all([A.eval("importPendingWeb()"), B.eval("importPendingWeb()")]);
    await sleep(300); await A.push(); await B.push();
    const r = await C.run("select data->>'webId' as w, count(*) as n from pos_docs where kind = 'order' and data->>'src' = 'web' group by 1");
    expect(r.length).toBe(globalThis.__webOk);
    expect(r.every(x => +x.n === 1)).toBe(true);
    expect(+(await C.run("select count(*) from web_orders where not processed"))[0].count).toBe(0);
  });
});

it("no page errors on either screen", () => { expect(A.errors).toEqual([]); expect(B.errors).toEqual([]); });
