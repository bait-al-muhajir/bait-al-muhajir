// Loads the real pos.html (read-only, from the repo folder) into a JSDOM window, in local-only mode.
// Nothing is written back to the repo: the OFFLINE switch and the CDN script are changed in memory only.
import {JSDOM, VirtualConsole} from "jsdom";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {indexedDB, IDBKeyRange} from "fake-indexeddb";

export const REPO = resolve(process.env.POS_REPO || "..");

export function posSource() {
  let html = readFileSync(resolve(REPO, "pos.html"), "utf8");
  html = html.replace(/<script src="https:\/\/cdn\.jsdelivr\.net[^"]*supabase[^"]*"><\/script>/, "");
  html = html.replace("/*OFFLINE*/false", "/*OFFLINE*/true");
  return html;
}

export async function loadPos({errors = []} = {}) {
  const vc = new VirtualConsole();
  vc.on("jsdomError", e => errors.push(String(e && e.message || e)));
  const dom = new JSDOM(posSource(), {
    url: "https://pos.test/pos.html",
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.indexedDB = indexedDB; w.IDBKeyRange = IDBKeyRange;
      w.print = () => {};
      w.open = () => null;
      w.matchMedia = w.matchMedia || (() => ({matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}}));
      w.fetch = async () => ({ok: false, text: async () => ""});
      w.AudioContext = undefined; w.webkitAudioContext = undefined;
      w.HTMLCanvasElement.prototype.getContext = () => null;
    }
  });
  const w = dom.window;
  for (let i = 0; i < 200; i++) {
    if (w.eval("typeof S !== 'undefined' && !!S && !!S.settings")) break;
    await new Promise(r => setTimeout(r, 25));
  }
  // test helpers: run code inside the page and get plain data back
  const run = (code) => JSON.parse(JSON.stringify(w.eval(code) ?? null));
  const call = (fnSrc, ...args) => {
    w.__args = JSON.parse(JSON.stringify(args));
    return JSON.parse(JSON.stringify(w.eval("(" + fnSrc + ")(...__args)") ?? null));
  };
  return {dom, w, run, call, errors, close: () => w.close()};
}

// a minimal order like the POS makes
export function order(items, extra = {}) {
  let k = 0;
  return {id: "t" + Math.random().toString(36).slice(2), no: 1001, type: "takeaway", status: "open", created: Date.now(), disc: 0,
    items: items.map(([price, qty, more]) => ({k: "k" + (k++), id: "x", name: "Dish", opt: "Regular", price, qty, round: 1, ...(more || {})})), ...extra};
}
