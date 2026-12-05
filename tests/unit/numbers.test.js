// order numbers on a screen that works alone (not connected to the cloud) simply count up
import {it, expect, beforeAll, afterAll} from "vitest";
import {loadPos} from "../helpers/loadPos.js";
let p; beforeAll(async () => { p = await loadPos(); }); afterAll(() => p.close());
it("a screen working alone gives 1, 2, 3… with no gaps", () => {
  const a = p.w.eval("nextNo()"); p.w.eval(`S.orders.push({id: "n1", no: ${a}, items: [], status: "open"})`);
  const b = p.w.eval("nextNo()"); p.w.eval(`S.orders.push({id: "n2", no: ${b}, items: [], status: "open"})`);
  const c = p.w.eval("nextNo()");
  expect([b - a, c - b]).toEqual([1, 1]);
});
