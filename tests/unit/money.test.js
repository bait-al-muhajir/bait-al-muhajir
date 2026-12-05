// Step 1 – unit tests for the money logic in the real pos.html (totals, discounts, VAT, splits, rounding).
import {describe, it, expect, beforeAll, afterAll, beforeEach} from "vitest";
import {loadPos, order} from "../helpers/loadPos.js";

let p, w;
beforeAll(async () => {
  p = await loadPos(); w = p.w;
  w.eval(`printHTML = h => { (window.__printed = window.__printed || []).push(h); }; save = () => {}; beep = () => {};`);
  w.eval(`S.user = {id: "u1", name: "Tester", role: "cashier"};`);
});
afterAll(() => p.close());
beforeEach(() => { w.__printed = []; w.eval(`closeModal(); S.settings.trn = ""; S.settings.vat = 5;`); });

const T = (o) => { w.__o = o; return w.eval("total(__o)"); };
const SUB = (o) => { w.__o = o; return w.eval("sub(__o)"); };
const text = sel => (w.document.querySelector(sel) || {}).textContent || "";

describe("rounding helpers", () => {
  it("r2 rounds to 2 decimals", () => {
    expect(w.eval("r2(1.234)")).toBe(1.23);
    expect(w.eval("r2(1.235)")).toBe(1.24);
    expect(w.eval("r2(0.1 + 0.2)")).toBe(0.3);
    expect(w.eval("r2('abc')")).toBe(0);
    expect(w.eval("r2(null)")).toBe(0);
  });
  it("r2 rounds half-fils up (1.005 → 1.01, 2.675 → 2.68)", () => {
    expect(w.eval("r2(1.005)")).toBe(1.01);
    expect(w.eval("r2(2.675)")).toBe(2.68);
    expect(w.eval("r2(-1.005)")).toBe(-1.01);
  });
  it("money shows whole numbers without decimals and others with 2", () => {
    expect(w.eval("money(25)")).toBe("25");
    expect(w.eval("money(25.5)")).toBe("25.50");
    expect(w.eval("money(12345.678)")).toBe("12,345.68");
    expect(w.eval("aed(7)")).toBe("AED 7");
  });
});

describe("order totals", () => {
  it("zero items → 0", () => { expect(T(order([]))).toBe(0); expect(SUB(order([]))).toBe(0); });
  it("adds price × qty", () => { expect(T(order([[25, 2], [7, 1], [3.5, 3]]))).toBe(67.5); });
  it("voided (removed) dishes are not counted", () => { expect(T(order([[25, 2], [40, 1, {void: true}]]))).toBe(50); });
  it("discount is taken off", () => { expect(T(order([[25, 2]], {disc: 10}))).toBe(40); });
  it("discount bigger than the bill never gives a negative total", () => { expect(T(order([[25, 1]], {disc: 100}))).toBe(0); });
  it("floating point: 0.1 + 0.2 style prices", () => { expect(T(order([[0.1, 1], [0.2, 1]]))).toBe(0.3); expect(T(order([[1.15, 3]]))).toBe(3.45); });
  it("large order: 60 dishes × 99 each at AED 99", () => {
    const o = order(Array.from({length: 60}, () => [99, 99]));
    expect(T(o)).toBe(60 * 99 * 99);
    expect(w.eval("nItems(__o)")).toBe(5940);
  });
  it("a negative price line (refund line) reduces the total but never below 0", () => {
    expect(T(order([[50, 1], [-10, 1]]))).toBe(40);
    expect(T(order([[5, 1], [-10, 1]]))).toBe(0);
  });
  it("delivery charge line counts in the total", () => {
    expect(T(order([[30, 1], [5, 1, {mid: "dfee", name: "Delivery charge"}]]))).toBe(35);
  });
});

describe("payments split by method", () => {
  it("paidBy for a single method", () => {
    w.__o = order([[30, 2]], {pay: "Cash", status: "done"});
    expect(w.eval("paidBy(__o, 'Cash')")).toBe(60);
    expect(w.eval("paidBy(__o, 'Card')")).toBe(0);
  });
  it("paidBy for a split counts each part under its own method", () => {
    w.__o = order([[30, 2]], {pay: "Split", split: [{amt: 20, pay: "Card"}, {amt: 40, pay: "Cash"}]});
    expect(w.eval("paidBy(__o, 'Card')")).toBe(20);
    expect(w.eval("paidBy(__o, 'Cash')")).toBe(40);
    expect(w.eval("splitText(__o)")).toBe("Card 20.00 + Cash 40.00");
  });
});

describe("prepaid deliveries", () => {
  it("fully prepaid → driver collects nothing", () => {
    w.__o = order([[40, 1]], {type: "delivery", prepaid: {amt: 40, pay: "Card"}});
    w.eval("finishDelivery(__o)");
    expect(w.eval("__o.pay")).toBe("Card");
    expect(w.eval("drvDue(__o)")).toBe(0);
    expect(w.eval("__o.settled")).toBe(true);
  });
  it("dish added after prepaying → driver collects only the rest", () => {
    w.__o = order([[40, 1], [12.5, 1]], {type: "delivery", prepaid: {amt: 40, pay: "Card"}});
    expect(w.eval("preLeft(__o)")).toBe(12.5);
    w.eval("finishDelivery(__o)");
    expect(w.eval("__o.pay")).toBe("Split");
    expect(w.eval("drvDue(__o)")).toBe(12.5);
  });
  it("not prepaid → cash on delivery, full amount", () => {
    w.__o = order([[40, 1]], {type: "delivery"});
    w.eval("finishDelivery(__o)");
    expect(w.eval("drvDue(__o)")).toBe(40);
  });
});

describe("VAT on receipts", () => {
  const receipt = (o, trn) => {
    w.eval(`S.settings.trn = ${JSON.stringify(trn)}; S.settings.vat = 5;`);
    w.__o = o; w.eval("receipt(__o)");
    return w.__printed.at(-1);
  };
  const num = (html, label) => { const m = html.match(new RegExp(label + "[^<]*</td><td class=\"r[^\"]*\">([-0-9.,]+)")); return m ? +m[1].replace(/,/g, "") : null; };
  it("no TRN → plain receipt, no VAT lines", () => {
    const h = receipt(order([[105, 1]], {status: "done", pay: "Cash"}), "");
    expect(h).toContain("RECEIPT"); expect(h).not.toContain("VAT 5%");
  });
  it("TRN must be exactly 15 digits", () => {
    w.eval(`S.settings.trn = "12345"`); expect(w.eval("vatOn()")).toBe(false);
    w.eval(`S.settings.trn = "100000000000003"`); expect(w.eval("vatOn()")).toBe(true);
    w.eval(`S.settings.vat = 0`); expect(w.eval("vatOn()")).toBe(false);
  });
  it.each([[105, 5, 100], [10, 0.48, 9.52], [1, 0.05, 0.95], [33.33, 1.59, 31.74], [9999.99, 476.19, 9523.8]])(
    "total %s → VAT %s + net %s, and they add up", (t, vat, net) => {
      const h = receipt(order([[t, 1]], {status: "done", pay: "Cash"}), "100000000000003");
      expect(h).toContain("TAX INVOICE");
      expect(num(h, "VAT 5%")).toBe(vat);
      expect(num(h, "Total excl. VAT")).toBe(net);
      expect(+(num(h, "VAT 5%") + num(h, "Total excl. VAT")).toFixed(2)).toBe(t);
    });
  it("VAT is worked out on the total after discount", () => {
    const h = receipt(order([[110, 1]], {status: "done", pay: "Cash", disc: 5, discReason: "regular"}), "100000000000003");
    expect(num(h, "VAT 5%")).toBe(5);
    expect(num(h, "Total excl. VAT")).toBe(100);
  });
  it("change given is shown on cash receipts", () => {
    const h = receipt(order([[37, 1]], {status: "done", pay: "Cash", cash: 50}), "");
    expect(num(h, "Change")).toBe(13);
  });
});

describe("pay screen", () => {
  const open = o => { w.__o = o; w.eval("S.orders.push(__o); payModal(__o)"); return w.eval("__o"); };
  const click = sel => w.document.querySelector(sel).click();
  const type = (sel, v) => { const el = w.document.querySelector(sel); el.value = v; el.oninput && el.oninput(); };
  it("cash payment closes the order with change", () => {
    open(order([[37, 1]]));
    type("#pCash", "50"); expect(text("#pChangeBox")).toContain("13");
    click("#pOk");
    expect(w.eval("__o.status")).toBe("done"); expect(w.eval("__o.pay")).toBe("Cash"); expect(w.eval("__o.cash")).toBe(50);
  });
  it("money given less than the total is refused", () => {
    open(order([[37, 1]]));
    type("#pCash", "20"); click("#pOk");
    expect(w.eval("__o.status")).toBe("open"); expect(text("#pErr")).toMatch(/less than/);
  });
  it("discount needs a reason and can't be bigger than the bill", () => {
    open(order([[37, 1]]));
    type("#pDisc", "5"); click("#pOk");
    expect(w.eval("__o.status")).toBe("open"); expect(text("#pErr")).toMatch(/reason/);
    type("#pDisc", "50"); type("#pDiscR", "manager"); click("#pOk");
    expect(w.eval("__o.status")).toBe("open"); expect(text("#pErr")).toMatch(/bigger/);
  });
  it("discount with reason is saved and the total drops", () => {
    open(order([[37, 1]]));
    type("#pDisc", "7"); type("#pDiscR", "regular customer"); click("#pOk");
    expect(w.eval("total(__o)")).toBe(30); expect(w.eval("__o.discReason")).toBe("regular customer");
  });
  it("money given with a discount: exact amount after discount is accepted", () => {
    open(order([[37, 1]]));
    type("#pDisc", "7"); type("#pDiscR", "regular customer"); type("#pCash", "30"); click("#pOk");
    expect(w.eval("__o.status")).toBe("done");
  });
  it("card payment", () => {
    open(order([[37, 1]]));
    click('#pMeth [data-m="Card"]'); click("#pOk");
    expect(w.eval("__o.pay")).toBe("Card"); expect(w.eval("__o.cash")).toBe(null);
  });
  it("double tap on Paid records the sale once", () => {
    open(order([[37, 1]]));
    const logs0 = w.eval("S.log.length");
    w.document.querySelector("#pOk").click();
    const again = w.document.querySelector("#pOk"); if (again) again.click(); // the screen has closed, so a second tap lands on nothing
    expect(again).toBe(null);
    expect(w.eval("S.log.length") - logs0).toBe(1);
  });
});

describe("split bill", () => {
  const amounts = () => [...w.document.querySelectorAll("#modal .card b")].map(b => b.textContent).filter(t => /^AED/.test(t)).map(t => +t.replace(/[^0-9.]/g, ""));
  const split = (o, d = 0, n = 2) => {
    w.__o = o; w.eval(`S.orders.push(__o); splitModal(__o, ${d}, ${d ? "'test'" : "''"})`);
    for (let i = 2; i < n; i++) w.document.querySelector('#modal [data-n="1"]').click();
    return amounts();
  };
  it.each([[8.7, 2], [1.15, 2], [10, 3], [100, 3], [57.5, 2], [99.99, 4], [0.07, 2], [1234.56, 7]])(
    "equal split of AED %s between %s people is as even as possible and adds up", (bill, n) => {
      const A = split(order([[bill, 1]]), 0, n);
      expect(A.length).toBe(n);
      expect(+A.reduce((a, b) => a + b, 0).toFixed(2)).toBe(bill);
      expect(+(Math.max(...A) - Math.min(...A)).toFixed(2)).toBeLessThanOrEqual(0.01);
    });
  it("equal split after a discount shares the discounted bill", () => {
    const A = split(order([[50, 2]]), 10, 3);
    expect(+A.reduce((a, b) => a + b, 0).toFixed(2)).toBe(90);
    expect(A).toEqual([30, 30, 30]);
  });
  it("split by dishes: each person pays their dishes, discount shared fairly", () => {
    w.__o = order([[30, 1], [10, 1]]); w.eval("S.orders.push(__o); splitModal(__o, 4, 'test')");
    w.document.querySelector('#modal [data-mode="dish"]').click();
    // dish 0 → person 1, dish 1 → person 2
    w.document.querySelector('#modal [data-u="1"][data-g="1"]').click();
    const A = amounts();
    expect(A).toEqual([27, 9]);
  });
  it("all paid closes the order with the parts", () => {
    split(order([[45, 1]]), 0, 3);
    w.document.querySelector("#spOk").click();
    expect(w.eval("__o.status")).toBe("done"); expect(w.eval("__o.split.length")).toBe(3);
    expect(w.eval("r2(__o.split.reduce((a,p)=>a+p.amt,0))")).toBe(45);
  });
  it("amounts that don't add up are refused", () => {
    split(order([[45, 1]]), 0, 2);
    w.document.querySelector('#modal [data-mode="amt"]').click();
    const ins = w.document.querySelectorAll("#modal [data-amt]");
    ins[0].value = "10"; ins[0].oninput(); ins[1].value = "10"; ins[1].oninput();
    w.document.querySelector("#spOk").click();
    expect(w.eval("__o.status")).toBe("open"); expect(text("#spErr")).toMatch(/add up/);
  });
});

describe("phone numbers", () => {
  it.each([["0501234567", "0501234567"], ["+971 50 123 4567", "0501234567"], ["00971501234567", "0501234567"], ["501234567", "0501234567"]])(
    "%s → %s", (a, b) => { expect(w.eval(`localPhone(${JSON.stringify(a)})`)).toBe(b); expect(w.eval(`okPhone(localPhone(${JSON.stringify(a)}))`)).toBe(true); });
  it("bad numbers are refused", () => { expect(w.eval("okPhone('12345')")).toBe(false); expect(w.eval("okPhone('')")).toBe(false); });
  it("normPhone gives the WhatsApp form", () => { expect(w.eval("normPhone('0501234567')")).toBe("971501234567"); });
});

it("no page errors while loading and testing", () => { expect(p.errors).toEqual([]); });
