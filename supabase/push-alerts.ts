// Bait Al Muhajir POS – push-alerts (paste this whole file into the Supabase Edge Function editor)
// @ts-nocheck
// ---- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) with WebCrypto only ----
const te = new TextEncoder();
const b64uEnc = (buf) => { let s = ""; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const b64uDec = (str) => { const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4)); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
const concat = (...arrs) => { const n = arrs.reduce((s, a) => s + a.length, 0), out = new Uint8Array(n); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
async function hmac(key, data) { const k = await crypto.subtle.importKey("raw", key, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]); return new Uint8Array(await crypto.subtle.sign("HMAC", k, data)); }
async function hkdf(salt, ikm, info, len) { const prk = await hmac(salt, ikm); const okm = await hmac(prk, concat(info, new Uint8Array([1]))); return okm.slice(0, len); }

async function encryptPayload(p256dhB64, authB64, payloadStr, saltOpt, asKeysOpt) {
  const uaPublic = b64uDec(p256dhB64), authSecret = b64uDec(authB64);
  const asKeys = asKeysOpt || await crypto.subtle.generateKey({name: "ECDH", namedCurve: "P-256"}, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, {name: "ECDH", namedCurve: "P-256"}, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({name: "ECDH", public: uaKey}, asKeys.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = saltOpt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, {name: "AES-GCM"}, false, ["encrypt"]);
  const plain = concat(te.encode(payloadStr), new Uint8Array([2]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce}, key, plain));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

async function vapidHeader(endpoint, vapidPublicB64, vapidJwk, contact) {
  const aud = new URL(endpoint).origin;
  const header = b64uEnc(te.encode(JSON.stringify({typ: "JWT", alg: "ES256"})));
  const claims = b64uEnc(te.encode(JSON.stringify({aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact || "mailto:admin@example.com"})));
  const key = await crypto.subtle.importKey("jwk", {...vapidJwk, ext: true}, {name: "ECDSA", namedCurve: "P-256"}, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, key, te.encode(header + "." + claims)));
  return `vapid t=${header}.${claims}.${b64uEnc(sig)}, k=${vapidPublicB64}`;
}

async function sendPush(sub, payloadObj, cfg) {
  const body = await encryptPayload(sub.p256dh, sub.auth, JSON.stringify(payloadObj));
  const res = await fetch(sub.endpoint, {method: "POST", headers: {
    "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", "TTL": "3600", "Urgency": "high",
    "Authorization": await vapidHeader(sub.endpoint, cfg.vapid_public, cfg.vapid_private_jwk, cfg.contact)}, body});
  return res.status;
}

// ---- What to notify, and who ----
const TEN = 10 * 60e3;
const money = n => "AED " + (Math.round(n * 100) / 100);
function orderTotal(d) { return (d.items || []).reduce((s, i) => s + (+i.price || 0) * (+i.qty || 0), 0) - (+d.disc || 0); }
function computeEvents(webRows, docRows, now) {
  const pending = new Map(), handled = new Set(), ev = [];
  for (const r of docRows) { const d = r.data || {}; if (d.src === "web" && d.webId) { if (d.status === "new") pending.set(d.webId, {wid: d.webId, no: d.no, mode: d.type === "delivery" ? "Delivery" : d.type === "table" ? "Table " + d.table : "Pickup", total: orderTotal(d), name: (d.cust || {}).name || "", created: +d.created || now}); else handled.add(d.webId); } }
  for (const w of webRows) { if (w.processed || handled.has(w.id) || pending.has(w.id)) continue; const d = w.data || {}; pending.set(w.id, {wid: w.id, no: null, mode: d.mode === "Dine-in" ? "Table " + (d.table || "?") : d.mode || "Online", total: +d.total || 0, name: d.name || "", created: Date.parse(w.created_at) || now}); }
  for (const p of pending.values()) {
    const age = now - p.created, mins = Math.round(age / 60000), desc = p.mode + " · " + money(p.total) + (p.name ? " · " + p.name : "");
    const label = p.no ? " #" + p.no : "";
    if (age < TEN) ev.push({key: "new:" + p.wid, roles: ["cashier", "waiter"], title: "🔔 New online order" + label, body: desc + " · tap to open", tag: "new-" + p.wid});
    const k = Math.floor(age / TEN);
    if (k >= 1 && k <= 6) ev.push({key: "late:" + p.wid + ":" + k, roles: ["cashier", "waiter"], title: "⏰ Online order" + label + " waiting " + mins + " min", body: "Please confirm or reject it now · " + desc, tag: "late-" + p.wid});
  }
  for (const r of docRows) { const d = r.data || {}, c = d.cancel || {}; if (d.status === "cancelled" && c.at && now - c.at < 2 * 3600e3) ev.push({key: "canc:" + r.id, roles: ["owner"], title: d.prevStatus === "new" ? "✕ Online order rejected" : "✕ Order cancelled", body: "#" + d.no + " · " + money(orderTotal(d)) + " · " + (c.reason || "") + (c.remark && c.remark !== "Rejected online order" ? " – " + c.remark : "") + (c.by ? " · by " + c.by : ""), tag: "canc-" + r.id}); }
  return ev;
}

// ---- Edge Function: called every 30 seconds by the database (and right away when a website order arrives) ----
const URL0 = Deno.env.get("SUPABASE_URL")!;
// server keys are supplied by Supabase automatically (new "secret" key first, then the legacy service_role key)
const KEYS: string[] = [];
try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "null"); const v = !j ? null : typeof j === "string" ? j : Array.isArray(j) ? j[0] : (j.default || Object.values(j)[0]); if (v) KEYS.push(String(v)); } catch (_) {}
if (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) KEYS.push(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
let ki = 0;
const hdr = () => { const k = KEYS[ki] || ""; const h: Record<string, string> = {apikey: k, "Content-Type": "application/json"}; if (k.startsWith("eyJ")) h.Authorization = "Bearer " + k; return h; };
async function rest(path: string, init: RequestInit = {}) {
  let r = await fetch(URL0 + "/rest/v1/" + path, {...init, headers: {...hdr(), ...(init.headers as Record<string, string> || {})}});
  while ((r.status === 401 || r.status === 403) && ki < KEYS.length - 1) { ki++; r = await fetch(URL0 + "/rest/v1/" + path, {...init, headers: {...hdr(), ...(init.headers as Record<string, string> || {})}}); }
  if (!r.ok) throw new Error(path.split("?")[0] + " " + r.status + " " + (await r.text()).slice(0, 200));
  const t = await r.text(); return t ? JSON.parse(t) : null;
}
const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString());

// a POS screen can also wake this function (backup for when the database's own timer cannot reach it)
const CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS"};
async function isStaff(req: Request) {
  const tk = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!tk.startsWith("eyJ")) return false;
  try {
    const r = await fetch(URL0 + "/auth/v1/user", {headers: {apikey: KEYS[0] || "", Authorization: "Bearer " + tk}});
    if (!r.ok) return false;
    const u = await r.json();
    return !!(u && u.app_metadata && u.app_metadata.staff === true);
  } catch (_) { return false; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", {headers: CORS});
  try {
    const cfg = (await rest("push_config?id=eq.1&select=*"))[0];
    if (!cfg || (req.headers.get("x-cron-secret") !== cfg.cron_secret && !(await isStaff(req)))) return new Response("forbidden", {status: 403, headers: CORS});
    const now = Date.now();
    const web = await rest(`web_orders?select=id,created_at,processed,data&created_at=gte.${iso(now - 3 * 3600e3)}&order=created_at.asc&limit=200`);
    const docs = await rest(`pos_docs?select=id,data&kind=eq.order&updated_at=gte.${iso(now - 6 * 3600e3)}&limit=1000`);
    const events = computeEvents(web || [], docs || [], now);
    let sent = 0, gone = 0;
    if (events.length) {
      const subs = await rest("push_subs?select=endpoint,p256dh,auth,role");
      for (const ev of events) {
        // claim the event once; if it was already sent, the insert returns nothing
        const got = await rest("push_log?on_conflict=key", {method: "POST", headers: {Prefer: "resolution=ignore-duplicates,return=representation"}, body: JSON.stringify([{key: ev.key}])});
        if (!got || !got.length) continue;
        for (const s of (subs || []).filter((s: any) => ev.roles.includes(s.role))) {
          try {
            const st = await sendPush(s, {title: ev.title, body: ev.body, tag: ev.tag}, cfg);
            if (st === 404 || st === 410) { gone++; await rest("push_subs?endpoint=eq." + encodeURIComponent(s.endpoint), {method: "DELETE"}); }
            else if (st < 300) sent++;
          } catch (_) { /* one bad phone must not stop the others */ }
        }
      }
    }
    if (Math.random() < 0.02) await rest(`push_log?at=lt.${iso(now - 3 * 86400e3)}`, {method: "DELETE"});
    return new Response(JSON.stringify({events: events.length, sent, gone}), {headers: {...CORS, "Content-Type": "application/json"}});
  } catch (e) {
    return new Response("error: " + (e as Error).message, {status: 500, headers: CORS});
  }
});
