// Step 3 – end-to-end tests: the real pos.html in Chrome, local-only mode (no cloud, printer captured).
import {test, expect} from "@playwright/test";
import {servePos, capturePrints} from "../helpers/serve.js";

const PIN = "2580";
let errors;

async function start(page) {
  errors = []; page.on("pageerror", e => errors.push(e.message));
  await servePos(page);
  await page.goto("https://pos.test/pos.html");
  await page.fill("#suOwn", "Owner Test"); await page.fill("#suPinO", PIN); await page.click("#suOk");
  await page.waitForSelector("#pinpad button");
  await login(page, PIN);
  await capturePrints(page);
}
async function login(page, pin) { for (const k of pin + "✓") await page.click(`#pinpad [data-k="${k}"]`); }
const S = (page, js, arg) => page.evaluate(js, arg);
const prints = page => page.evaluate(() => window.__prints);
async function tableOrder(page, t, dishes = [0, 0, 1]) {
  await page.click('[data-a="go"]:has-text("Tables")');
  await page.click(`[data-a="startTable"][data-t="${t}"]`);
  await page.click('[data-a="tblGuests"][data-g="4"]');
  for (const n of dishes) await page.click(`[data-a="addItem"] >> nth=${n}`);
}
const hideToast = page => page.evaluate(() => $("#toast").classList.remove("show"));
async function send(page) { await page.click('[data-a="sendCart"]'); await expect(page.locator("#toast")).toContainText("sent to kitchen"); }
async function openTable(page, t) { await page.click('[data-a="go"]:has-text("Tables")'); await page.click(`[data-a="openOrder"][data-lp="${t}"]`); }
const lastOrder = page => S(page, () => S.orders.at(-1));
// price and name of the n-th dish tile on the order screen (each restaurant has its own menu)
const dish = (page, n) => page.evaluate(n => { const el = document.querySelectorAll('[data-a="addItem"]')[n]; const m = menuById(el.dataset.id); return {name: m.en, price: m.opts[0][1]}; }, n);
const aed = v => "AED " + (Number.isInteger(v) ? v : v.toFixed(2));

// measure which parts of the POS code the browser tests run (Chrome's built-in coverage)
test.beforeEach(async ({page}) => { await page.coverage.startJSCoverage({resetOnNavigation: false}); });
test.afterEach(async ({page}, info) => {
  const cov = await page.coverage.stopJSCoverage().catch(() => []);
  const {mkdirSync, writeFileSync} = await import("node:fs");
  mkdirSync("results/coverage", {recursive: true});
  const pos = cov.filter(e => e.url.endsWith("pos.html")).map(e => ({functions: e.functions, length: (e.source || "").length}));
  writeFileSync(`results/coverage/${info.project.name}-${info.testId}.json`, JSON.stringify(pos));
  expect(errors, "no errors on the page").toEqual([]);
});

test("first setup refuses an easy PIN, then the owner logs in; a wrong PIN is refused", async ({page}) => {
  errors = []; page.on("pageerror", e => errors.push(e.message));
  await servePos(page); await page.goto("https://pos.test/pos.html");
  await page.fill("#suOwn", "Owner Test"); await page.fill("#suPinO", "1234"); await page.click("#suOk");
  await expect(page.locator("#suErr")).toContainText("Too easy");
  await page.fill("#suPinO", PIN); await page.click("#suOk");
  await page.waitForSelector("#pinpad button");
  await login(page, "1357"); await expect(page.locator("#loginErr")).toContainText("Wrong PIN");
  await login(page, PIN); await expect(page.locator("#app")).toBeVisible();
});

test("open a table, add and remove dishes, send to kitchen, kitchen ticket", async ({page}) => {
  await start(page);
  await tableOrder(page, 1, [0, 0, 1]);
  const d0 = await dish(page, 0), d1 = await dish(page, 1);
  await expect(page.locator("#cartTot")).toHaveText(aed(d0.price * 2 + d1.price));
  await page.click('[data-a="qty"][data-x="1"][data-d="-1"]');        // remove the second dish
  await expect(page.locator("#cartTot")).toHaveText(aed(d0.price * 2));
  await send(page);
  await page.click("#toast button");                                    // 🖨️ Print
  const p = await prints(page);
  expect(p.at(-1)).toContain(d0.name); expect(p.at(-1)).not.toContain(d1.name);
  const o = await lastOrder(page);
  expect(o.status).toBe("open"); expect(o.table).toBe(1); expect(o.items[0].qty).toBe(2);
});

test("customer cancels a dish after it went to the kitchen: reason asked, change ticket, total drops", async ({page}) => {
  await start(page);
  await tableOrder(page, 2, [0, 1]); const d0 = await dish(page, 0); await send(page); await hideToast(page);
  await openTable(page, 2); await page.click('#modal [data-a="addMore"]');
  await page.click('[data-a="qty"][data-x="1"][data-d="-1"]');
  await page.click('[data-a="sendCart"]');
  await page.click("#rOk"); await expect(page.locator("#modal")).toContainText("Why");     // reason is required
  await page.selectOption("#rReason", {index: 1}); await page.click("#rOk");
  await expect(page.locator("#rErr")).toContainText("remark");          // a remark is required too
  await page.fill("#rRemark", "guest changed his mind"); await page.click("#rOk");
  await page.click("#toast button"); expect((await prints(page)).at(-1)).toContain("ORDER CHANGED");
  const o = await lastOrder(page);
  expect(await S(page, () => total(S.orders.at(-1)))).toBe(d0.price);
  expect(o.items.filter(i => i.void).length).toBe(1);                   // kept, marked as removed (for the log)
  expect((o.mods || []).length).toBe(1);
});

test("pay by cash with change, receipt printed, table is free again", async ({page}) => {
  await start(page);
  await tableOrder(page, 3, [0]); const d0 = await dish(page, 0); await send(page); await hideToast(page);
  await openTable(page, 3); await page.click('#modal [data-a="pay"]');
  await page.fill("#pCash", String(d0.price + 24)); await page.dispatchEvent("#pCash", "input"); await expect(page.locator("#pChangeBox")).toContainText("24");
  await page.click("#pOk");
  const o = await lastOrder(page);
  expect(o.status).toBe("done"); expect(o.pay).toBe("Cash"); expect(o.cash).toBe(d0.price + 24);
  await page.click('[data-a="go"]:has-text("Tables")');
  await expect(page.locator('[data-a="startTable"][data-t="3"]')).toBeVisible();
});

test("takeaway paid by card, receipt shows the total", async ({page}) => {
  await start(page);
  await page.locator('[data-a="newOrder"]:visible').first().click();
  await page.click('[data-a="startType"][data-type="takeaway"]');
  const d2 = await dish(page, 2); await page.click('[data-a="addItem"] >> nth=2'); await send(page);
  const o = await lastOrder(page); expect(o.type).toBe("takeaway");
  await S(page, id => payModal(S.orders.find(x => x.id === id)), o.id);
  await hideToast(page); await page.click('#pMeth [data-m="Card"]'); await page.click("#pOk");
  expect((await lastOrder(page)).pay).toBe("Card");
  await S(page, () => receipt(S.orders.at(-1)));
  const r = (await prints(page)).at(-1);
  expect(r).toContain("Card"); expect(r).toContain(d2.price.toFixed(2));
});

test("a table of 4 splits the bill equally, two pay cash and two pay card", async ({page}) => {
  await start(page);
  await tableOrder(page, 4, [0, 0, 1, 1]); const bill = 2 * (await dish(page, 0)).price + 2 * (await dish(page, 1)).price; await send(page); await hideToast(page);
  await openTable(page, 4); await page.click('#modal [data-a="pay"]'); await page.click("#pSplit");
  await page.click('#modal [data-n="1"]'); await page.click('#modal [data-n="1"]');
  await page.click('[data-pm="2"][data-m="Card"]'); await page.click('[data-pm="3"][data-m="Card"]');
  await page.click("#spOk");
  const o = await lastOrder(page);
  expect(o.pay).toBe("Split"); expect(+o.split.reduce((a, p) => a + p.amt, 0).toFixed(2)).toBe(bill);
  expect(Math.max(...o.split.map(p => p.amt)) - Math.min(...o.split.map(p => p.amt))).toBeLessThanOrEqual(0.011);
  expect(await S(page, () => paidBy(S.orders.at(-1), "Card"))).toBe(+(o.split[2].amt + o.split[3].amt).toFixed(2));
});

test("end of day: day closing with the drawer count, and the sales report", async ({page}) => {
  await start(page);
  await tableOrder(page, 5, [0]); const d0 = await dish(page, 0); await send(page); await hideToast(page);
  await openTable(page, 5); await page.click('#modal [data-a="pay"]'); await page.click('[data-quick="exact"]'); await page.click("#pOk");
  await S(page, () => go("closeday"));
  const exp = +(await page.getAttribute('[data-a="closeDay"]', "data-exp"));
  expect(exp).toBe(300 + d0.price);                                      // float 300 + cash sale
  await page.fill("#zCount", String(exp - 6)); await page.click('[data-a="closeDay"]');
  await expect(page.locator("#zErr")).toContainText("note");             // a difference needs a note
  await page.fill("#zNote", "short 6"); await page.click('[data-a="closeDay"]');
  const z = await S(page, () => S.closes.at(-1));
  expect(z.diff).toBe(-6);
  await page.click("#toast button"); expect((await prints(page)).at(-1)).toContain("DAY CLOSING");
  await S(page, () => go("reports"));
  await expect(page.locator("#main")).toContainText(aed(d0.price));
});
