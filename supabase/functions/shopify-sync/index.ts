// Bloxhype ⇄ Shopify (Supabase Edge Function "shopify-sync").
//
// 1. Called by the database whenever an order is created or its status changes:
//    - creates a Shopify DRAFT order (prices re-checked here against the shop, not trusted from the browser)
//      and saves its pay link (invoice URL) on the order, so the buyer pays on Shopify's checkout
//    - keeps a status tag in sync (e.g. "Cancelled")
// 2. Called by Shopify (orders/paid webhook): marks the Bloxhype order paid and moves it to Pending fulfillment.
// 3. Called by the database for admin actions: {action:"setup"} registers the webhook,
//    {action:"markPaid", ref} completes the draft as paid (for payments verified by hand, e.g. GCash).
//
// Secrets (Supabase → Edge Functions → Secrets):
//   SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET (also used to verify Shopify webhooks)
//   BH_HOOK_SECRET   shared with the database (supabase-shopify.sql)
//   SITE_URL         optional, default https://bloxhype.pages.dev (where item prices are read from)
//   SHOPIFY_API_VERSION optional, default 2026-04

const env = (k: string) => Deno.env.get(k) || "";
const LIVE_SHOP = env("SHOPIFY_SHOP").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
// Test mode: orders placed with an @example.com or @bloxhype.test email go to the free dev store,
// where Shopify's test card gateway is on (card number 1 = approved). Real orders are never affected.
const TEST_SHOP = (env("SHOPIFY_TEST_SHOP") || "bloxhype-test.myshopify.com").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
const isTest = (o: any) => /@(example\.com|bloxhype\.test)$/i.test(String(o?.email || ""));
const shopOf = (o: any) => isTest(o) ? TEST_SHOP : LIVE_SHOP;
const VER = env("SHOPIFY_API_VERSION") || "2026-04";
const SB = env("SUPABASE_URL"), SRK = env("SUPABASE_SERVICE_ROLE_KEY");
const SITE = (env("SITE_URL") || "https://bloxhype.pages.dev").replace(/\/$/, "");
const SELF = `${SB}/functions/v1/shopify-sync`;

const LABEL: Record<string, string> = {
  new: "New", pending_payment: "Awaiting verification", pending_fulfillment: "Pending fulfillment",
  out_of_stock: "Out of stock", for_admin: "For admin", for_refund: "For refund",
  fulfilled: "Fulfilled", cancelled: "Cancelled",
};
const ALL_TAGS = [...Object.values(LABEL), "Awaiting payment"];

const toks: Record<string, { t: string; exp: number }> = {};
async function token(SHOP: string): Promise<string> {
  if (SHOP === LIVE_SHOP && env("SHOPIFY_ADMIN_TOKEN")) return env("SHOPIFY_ADMIN_TOKEN");
  const c = toks[SHOP]; if (c && Date.now() < c.exp) return c.t;
  const r = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env("SHOPIFY_CLIENT_ID"), client_secret: env("SHOPIFY_CLIENT_SECRET") }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Shopify sign-in failed: " + JSON.stringify(j).slice(0, 300));
  toks[SHOP] = { t: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 300) * 1000 };
  return j.access_token;
}
async function gql(SHOP: string, query: string, variables: unknown) {
  const r = await fetch(`https://${SHOP}/admin/api/${VER}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await token(SHOP) },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.errors) throw new Error("Shopify: " + JSON.stringify(j.errors).slice(0, 400));
  return j.data;
}
const db = (path: string, init: RequestInit = {}) => fetch(`${SB}/rest/v1/${path}`, {
  ...init,
  headers: { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) },
}).then(r => r.json());
const getOrder = async (ref: string) => (await db(`orders?ref=eq.${encodeURIComponent(ref)}&select=*`))[0];
const patch = (ref: string, body: unknown, extra = "") => db(`orders?ref=eq.${encodeURIComponent(ref)}${extra}`, { method: "PATCH", body: JSON.stringify(body) });
const note = (ref: string, body: string, internal = true) => db("messages", { method: "POST", body: JSON.stringify({ ref, sender: "system", body, internal }) });

const shopCurs: Record<string, string> = {};
async function stockBack(id: number, name: string, o: any) {
  const row = (await db(`catalog?id=eq.${id}&select=qty`))?.[0];
  if (!row || row.qty == null) return;
  await db(`catalog?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ qty: row.qty + 1, updated_at: new Date().toISOString() }) });
  await db("stock_moves", { method: "POST", body: JSON.stringify({ item_id: id, item_name: name, delta: 1, qty_after: row.qty + 1, reason: "cancel", ref: o.ref, customer: o.username, staff_name: "Automatic (freebie removed)" }) });
}
async function shopCurrency(shop: string) {
  if (!shopCurs[shop]) shopCurs[shop] = (await gql(shop, `{ shop { currencyCode } }`, {}))?.shop?.currencyCode || "USD";
  return shopCurs[shop];
}
let rates: Record<string, number> | null = null;
async function usdTo(cur: string) {
  if (cur === "USD") return 1;
  if (!rates) rates = (await fetch("https://open.er-api.com/v6/latest/USD").then(r => r.json()).catch(() => ({})))?.rates || {};
  const x = rates![cur]; if (!x) throw new Error("No exchange rate for " + cur);
  return x;
}

// ---- server-side price check: real prices come from the live shop + the catalog table, never the browser ----
type Item = { id: number; n: string; p: number };
async function shopPrices() {
  const src = await fetch(`${SITE}/index.html`, { cache: "no-store" }).then(r => r.text());
  const items = new Map<number, Item>();
  const re = /\{id:(\d+),n:'((?:[^'\\]|\\.)*)',(?:img:'[^']*',)?p:([\d.]+)/g; let m;
  while ((m = re.exec(src))) items.set(+m[1], { id: +m[1], n: m[2].replace(/\\'/g, "'"), p: +m[3] });
  const codes: Record<string, { type: string; v: number; min?: number; first?: boolean }> = {};
  const block = src.match(/const CODES=\{([\s\S]*?)\n\};/)?.[1] || "";
  const cre = /(\w+):\{type:'(pct|amt)',v:([\d.]+)(?:,min:([\d.]+))?/g; let c;
  while ((c = cre.exec(block))) codes[c[1].toUpperCase()] = { type: c[2], v: +c[3], min: c[4] ? +c[4] : undefined };
  // discount codes are managed by admins in the staff page (discount_codes table)
  const dc = await db("discount_codes?active=eq.true&select=code,type,value,min_total,label,uses_left,expires_at");
  if (Array.isArray(dc)) { for (const k in codes) delete codes[k]; for (const r of dc.filter((r: any) => (r.uses_left == null || r.uses_left > 0) && (!r.expires_at || Date.parse(r.expires_at) > Date.now()))) codes[String(r.code).toUpperCase()] = { type: r.type, v: +r.value, min: r.min_total ? +r.min_total : undefined, first: /first order/i.test(String(r.label || "")) }; }
  const over = await db("catalog?select=id,price,hidden");
  if (Array.isArray(over)) for (const r of over) { const it = items.get(r.id); if (it && r.price != null) it.p = +r.price; }
  // freebie tiers: the same list the shop shows (<script id="freebies">)
  let free: FreeTier[] = [];
  try { free = JSON.parse(src.match(/<script id="freebies" type="application\/json">([\s\S]*?)<\/script>/)?.[1] || "{}").tiers || []; } catch (_) { free = []; }
  return { items, codes, free };
}
type FreeTier = { min: number; opts: { k: string; n: string; items: { id: number; n: string }[] }[] };
const BUNDLE_MIN = 2, BUNDLE_PCT = 10;
async function verify(o: any) {
  const { items, codes, free } = await shopPrices();
  const all = o.items || [], freeLines = all.filter((i: any) => i.free), paidLines = all.filter((i: any) => !i.free);
  const lines = paidLines.map((i: any) => {
    const real = items.get(Number(i.id));
    return { title: String(i.n).slice(0, 255), qty: Math.max(1, i.qty | 0), price: real ? real.p : Number(i.price || 0), known: !!real };
  });
  const sub = +lines.reduce((a: number, l: any) => a + l.price * l.qty, 0).toFixed(2);
  // bundle deal (same rule as the shop): 2+ items in the bag = 10% off, then any code on the rest
  const count = lines.reduce((a: number, l: any) => a + l.qty, 0);
  const bundle = count >= BUNDLE_MIN ? +(sub * BUNDLE_PCT / 100).toFixed(2) : 0;
  let disc = bundle; const code = String(o.code || "").toUpperCase();
  let cd = codes[code]; const rest = sub - bundle;
  // codes labelled "first order" only work if this buyer (Roblox username or email) has no earlier paid order
  if (cd?.first) {
    const q = (f: string, v: string) => db(`orders?paid_at=not.is.null&ref=neq.${encodeURIComponent(o.ref || "")}&${f}=ilike.${encodeURIComponent(String(v || "").trim())}&select=ref&limit=1`);
    const prev = [...(o.username ? await q("username", o.username) : []), ...(o.email ? await q("email", o.email) : [])];
    if (prev.length) cd = undefined;
  }
  if (cd && !(cd.min && sub < cd.min)) disc = +(bundle + Math.min(rest, cd.type === "pct" ? rest * cd.v / 100 : cd.v)).toFixed(2);
  const total = +(sub - disc).toFixed(2);
  // freebie: one choice from a tier the order total reaches, with exactly that choice's items
  let freebie: { ok: boolean; key: string; n: string; min: number } | null = null;
  if (freeLines.length) {
    const key = String(freeLines[0].free);
    const tier = free.filter(t => total + 0.001 >= t.min).find(t => t.opts.some(x => x.k === key));
    const opt = tier?.opts.find(x => x.k === key);
    const ids = freeLines.map((i: any) => Number(i.id)).sort().join(), want = (opt?.items || []).map(i => i.id).sort().join();
    freebie = { ok: !!opt && ids === want && freeLines.every((i: any) => String(i.free) === key && (i.qty | 0) <= 1), key, n: opt?.n || key, min: tier?.min || 0 };
  }
  return { lines, sub, disc, total, code: disc > bundle ? code : "", unknown: lines.filter((l: any) => !l.known).length, freebie, freeLines };
}

async function create(o: any) {
  const v = await verify(o);
  if (Math.abs(v.total - Number(o.total || 0)) > 0.01 || v.unknown) {
    await patch(o.ref, { subtotal: v.sub, discount: v.disc, total: v.total, code: v.code });
    await note(o.ref, `⚠ Price check: the browser sent $${Number(o.total || 0).toFixed(2)}, the shop price is $${v.total.toFixed(2)}. The pay link uses the shop price.` + (v.unknown ? ` ${v.unknown} item(s) were not found in the shop and kept the sent price.` : ""));
  }
  const pc = /^[A-Z]{3}$/.test(o.currency || "") ? o.currency : "USD";
  try { return await draftIn(o, v, pc, pc === "USD" ? 1 : await usdTo(pc)); }
  catch (_) { const sc = await shopCurrency(shopOf(o)); return await draftIn(o, v, sc, await usdTo(sc)); } // currency not enabled in Shopify Markets: use the shop currency
}
async function draftIn(o: any, v: any, cur: string, k: number) {
  const amt = (n: number) => ({ amount: (n * k).toFixed(2), currencyCode: cur });
  const S = shopOf(o);
  const found = await gql(S, `query($q: String!) { customers(first: 1, query: $q) { nodes { id } } }`, { q: `email:${o.email}` }).catch(() => null);
  const cid = found?.customers?.nodes?.[0]?.id;
  const input: any = {
    email: o.email,
    presentmentCurrencyCode: cur,
    note: `Bloxhype order ${o.ref}\nRoblox username: ${o.username}\nTotal: $${v.total.toFixed(2)} USD` + (cur !== "USD" ? ` (${cur} ${(v.total * k).toFixed(2)})` : "") + (o.discord ? `\nDiscord: ${o.discord}` : ""),
    tags: [...(isTest(o) ? ["TEST"] : []), "Bloxhype", LABEL[o.status] || "New", `Roblox: ${o.username}`],
    customAttributes: [{ key: "Bloxhype order", value: o.ref }, { key: "Roblox username", value: o.username }, ...(o.discord ? [{ key: "Discord", value: o.discord }] : [])],
    lineItems: v.lines.map((l: any) => ({ title: l.title, quantity: l.qty, originalUnitPriceWithCurrency: amt(l.price), requiresShipping: false, taxable: false })),
  };
  if (cid) input.purchasingEntity = { customerId: cid };
  if (v.disc > 0) input.appliedDiscount = { title: v.code || "Discount", value: +(v.disc * k).toFixed(2), valueType: "FIXED_AMOUNT" };
  const d = await gql(S, `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id name invoiceUrl } userErrors { field message } } }`, { input });
  const res = d?.draftOrderCreate;
  if (!res?.draftOrder) throw new Error("Shopify rejected the draft order: " + JSON.stringify(res?.userErrors || d).slice(0, 400));
  return res.draftOrder as { id: string; name: string; invoiceUrl: string };
}
// email the buyer their order number, how to find the order again, and the pay link (Shopify sends it)
// email the buyer their pay link (Shopify sends it). The order number is only shown after payment.
async function sendInvoice(o: any, id: string) {
  const msg = `Thanks for shopping at Bloxhype!

Your items are reserved. Use the button below to complete your payment.

` +
    `As soon as you've paid, you'll get your order number and a link to chat with our staff and receive your items.

` +
    `Staff will never ask for your Roblox password.`;
  const d = await gql(shopOf(o), `mutation($id: ID!, $email: EmailInput) { draftOrderInvoiceSend(id: $id, email: $email) { userErrors { message } } }`,
    { id, email: { to: o.email, subject: `Complete your Bloxhype payment`, customMessage: msg } });
  const e = d?.draftOrderInvoiceSend?.userErrors; if (e?.length) throw new Error(e.map((x: any) => x.message).join("; "));
}
async function setTag(S: string, id: string, status: string) {
  const want = LABEL[status] || "New";
  await gql(S, `mutation($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }`, { id, tags: ALL_TAGS.filter(t => t !== want) });
  const d = await gql(S, `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id, tags: [want] });
  const e = d?.tagsAdd?.userErrors; if (e?.length) throw new Error("Shopify tag error: " + e.map((x: any) => x.message).join("; "));
}

// ---- Shopify webhook ----
async function hmacOk(raw: string, sig: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env("SHOPIFY_CLIENT_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const b64 = btoa(String.fromCharCode(...mac));
  if (b64.length !== sig.length) return false;
  let diff = 0; for (let i = 0; i < b64.length; i++) diff |= b64.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
async function onPaid(p: any) {
  const ref = (p.note_attributes || []).find((a: any) => a.name === "Bloxhype order")?.value;
  if (!ref) return "not a Bloxhype order";
  const o = await getOrder(ref); if (!o) return "unknown ref";
  if (o.paid_at) return "already paid";
  const payCountry = p.billing_address?.country_code || p.customer?.default_address?.country_code || null;
  const upd: any = { paid_at: new Date().toISOString(), pay_country: payCountry, shopify_id: p.admin_graphql_api_id, shopify_name: p.name, shopify_error: null, ...(p.confirmation_number ? { shopify_conf: p.confirmation_number } : {}) };
  const open = ["new", "pending_payment"].includes(o.status);
  if (open) upd.status = "pending_fulfillment"; else if (o.status === "cancelled") upd.status = "for_refund";
  await patch(ref, upd);
  const amount = `${p.presentment_currency || p.currency} ${p.total_price_set?.presentment_money?.amount || p.total_price}`;
  const mismatch = payCountry && o.ip_country && payCountry !== o.ip_country;
  await note(ref, `💳 Paid on Shopify (${p.name}): ${amount}.` + (payCountry ? ` Billing country: ${payCountry}.` : "") + (o.ip_country ? ` Location at checkout: ${o.ip_country}.` : "") +
    (mismatch ? `\n⚠ Billing country and location don't match. Check before delivering.` : "") +
    (o.status === "cancelled" ? `\n⚠ This order was CANCELLED before payment arrived. Moved to For refund.` : ""));
  return "paid";
}

// buyer finished Shopify checkout with a manual method (GCash/Maya, bank transfer): link the order, ask staff to verify
async function onCreate(p: any) {
  const ref = (p.note_attributes || []).find((a: any) => a.name === "Bloxhype order")?.value;
  if (!ref || p.financial_status === "paid") return "skip";
  const o = await getOrder(ref); if (!o || o.paid_at) return "skip";
  if (String(o.shopify_id || "").includes("/Order/")) return "already linked";
  const upd: any = { shopify_id: p.admin_graphql_api_id, shopify_name: p.name, shopify_conf: p.confirmation_number || null };
  if (o.status === "new") upd.status = "pending_payment";
  await patch(ref, upd);
  const how = (p.payment_gateway_names || []).join(", ") || "a manual method";
  await note(ref, `🧾 Checked out on Shopify (${p.name}) with ${how}. NOT PAID YET: send the payment details in the chat, check the receipt, then press Mark paid.`);
  if (p.confirmation_number) await note(ref, `Your checkout confirmation #${p.confirmation_number} is linked to this order. We'll send the payment details here.`, false);
  return "linked";
}

async function setup(S: string) {
  const has = await gql(S, `{ webhookSubscriptions(first: 50) { nodes { id topic endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } } }`, {}).catch(() => null);
  const out: string[] = [];
  for (const t of ["ORDERS_PAID", "ORDERS_CREATE"]) {
    if (has?.webhookSubscriptions?.nodes?.some((n: any) => n.topic === t && n.endpoint?.callbackUrl === SELF)) { out.push(t + " ok"); continue; }
    const d = await gql(S, `mutation($t: WebhookSubscriptionTopic!, $s: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $t, webhookSubscription: $s) { webhookSubscription { id } userErrors { field message } } }`,
      { t, s: { callbackUrl: SELF, format: "JSON" } });
    const e = d?.webhookSubscriptionCreate?.userErrors; if (e?.length) throw new Error("Webhook: " + JSON.stringify(e));
    out.push(t + " added");
  }
  return out.join(", ");
}
async function markPaid(ref: string) {
  const o = await getOrder(ref);
  if (PP_ON && !String(o?.shopify_id || "").startsWith("gid://")) { // PayPal mode: no Shopify order to update
    if (!o || o.paid_at) return "skip";
    await patch(ref, { paid_at: new Date().toISOString(), ...(["new", "pending_payment"].includes(o.status) ? { status: "pending_fulfillment" } : {}) });
    return "marked paid";
  }
  if (o?.shopify_id?.includes("/Order/")) {
    const m = await gql(shopOf(o), `mutation($input: OrderMarkAsPaidInput!) { orderMarkAsPaid(input: $input) { order { id } userErrors { message } } }`, { input: { id: o.shopify_id } });
    const me = m?.orderMarkAsPaid?.userErrors; if (me?.length) throw new Error("Shopify: " + me.map((x: any) => x.message).join("; "));
    return "marked paid";
  }
  if (!o?.shopify_id?.includes("/DraftOrder/")) throw new Error("No unpaid Shopify order for this order");
  const d = await gql(shopOf(o), `mutation($id: ID!) { draftOrderComplete(id: $id) { draftOrder { order { id name } } userErrors { message } } }`, { id: o.shopify_id });
  const e = d?.draftOrderComplete?.userErrors; if (e?.length) throw new Error("Shopify: " + e.map((x: any) => x.message).join("; "));
  return "completed";
}

// ---- staff page (admin only): add / remove staff, change role. Caller proves who they are with their login token.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const authApi = (path: string, init: RequestInit = {}) => fetch(`${SB}/auth/v1/${path}`, { ...init, headers: { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json", ...(init.headers || {}) } });
async function teamAction(req: Request, body: any) {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const who = await fetch(`${SB}/auth/v1/user`, { headers: { apikey: SRK, Authorization: `Bearer ${jwt}` } }).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!who?.id) return reply({ error: "Please sign in again." }, 401);
  const me = (await db(`staff?id=eq.${who.id}&select=id,name,role`))[0];
  if (me?.role !== "admin") return reply({ error: "Admins only." }, 403);
  const name = String(body.name || "").trim().slice(0, 40), role = body.role === "admin" ? "admin" : "agent";
  if (body.action === "teamAdd") {
    const email = String(body.email || "").trim().toLowerCase(), pw = String(body.password || "");
    if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply({ error: "Enter a name and a valid email." }, 400);
    if (pw.length < 8) return reply({ error: "Temporary password must be at least 8 characters." }, 400);
    const r = await authApi("admin/users", { method: "POST", body: JSON.stringify({ email, password: pw, email_confirm: true }) });
    const u = await r.json().catch(() => ({}));
    if (!r.ok || !u.id) return reply({ error: /already|registered|exists/i.test(JSON.stringify(u)) ? "That email already has an account." : "Could not create the login: " + (u.msg || u.message || r.status) }, 400);
    const ins = await db("staff", { method: "POST", body: JSON.stringify({ id: u.id, name, role }) });
    if (!Array.isArray(ins)) { await authApi(`admin/users/${u.id}`, { method: "DELETE" }); return reply({ error: "Could not add to the team." }, 500); }
    return reply({ ok: true });
  }
  const id = String(body.id || "");
  if (!/^[0-9a-f-]{36}$/.test(id)) return reply({ error: "Unknown staff member." }, 400);
  if (id === me.id) return reply({ error: "You can't change or remove your own account here." }, 400);
  if (body.action === "teamRole") { await db(`staff?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ role }) }); return reply({ ok: true }); }
  if (body.action === "teamRemove") {
    const r = await authApi(`admin/users/${id}`, { method: "DELETE" }); // removes their login; the staff row goes with it
    if (!r.ok) await db(`staff?id=eq.${id}`, { method: "DELETE" });
    return reply({ ok: true });
  }
  return reply({ error: "Unknown action" }, 400);
}


// ---- PayPal Checkout (direct, no Shopify). On when the PAYPAL_CLIENT_ID and PAYPAL_SECRET secrets are set.
//   PAYPAL_ENV = "sandbox" for testing with sandbox keys, anything else = live.
const PP_ON = !!(env("PAYPAL_CLIENT_ID") && env("PAYPAL_SECRET"));
const PP = env("PAYPAL_ENV") === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
let ppTok: { t: string; exp: number } | null = null;
async function ppToken() {
  if (ppTok && Date.now() < ppTok.exp) return ppTok.t;
  const r = await fetch(`${PP}/v1/oauth2/token`, { method: "POST", body: "grant_type=client_credentials",
    headers: { Authorization: "Basic " + btoa(env("PAYPAL_CLIENT_ID").trim() + ":" + env("PAYPAL_SECRET").trim()), "Content-Type": "application/x-www-form-urlencoded" } });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`PayPal sign-in failed (${env("PAYPAL_ENV") === "sandbox" ? "sandbox" : "live"} mode, client ${env("PAYPAL_CLIENT_ID").slice(0, 4)}…, secret length ${env("PAYPAL_SECRET").trim().length}${env("PAYPAL_SECRET") !== env("PAYPAL_SECRET").trim() ? ", secret has extra spaces" : ""}): ${j.error || r.status} ${j.error_description || ""}`.trim());
  ppTok = { t: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 300) * 1000 };
  return ppTok.t;
}
const ppApi = async (path: string, body?: unknown, id?: string) => {
  const r = await fetch(`${PP}${path}`, { method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${await ppToken()}`, "Content-Type": "application/json", ...(id ? { "PayPal-Request-Id": id } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { ok: r.ok, j: await r.json().catch(() => ({})) };
};
async function paypalAction(body: any) {
  if (body.action === "ppConfig") return reply({ clientId: PP_ON ? env("PAYPAL_CLIENT_ID") : null });
  if (!PP_ON) return reply({ error: "PayPal is not set up yet." }, 400);
  try {
    const o = await getOrder(String(body.ref || ""));
    if (!o || String(o.username).toLowerCase() !== String(body.user || "").trim().toLowerCase()) return reply({ error: "Order not found" }, 404);
    if (o.paid_at) return reply({ paid: true });
    if (!["new", "pending_payment"].includes(o.status)) return reply({ error: "This order can no longer be paid." }, 400);
    const v = await verify(o); // real prices, never the browser's
    if (Math.abs(v.total - Number(o.total || 0)) > 0.01) await patch(o.ref, { subtotal: v.sub, discount: v.disc, total: v.total, code: v.code });
    if (v.freebie && !v.freebie.ok) { // not earned (or tampered with): take the free lines off and put their stock back
      await patch(o.ref, { items: (o.items || []).filter((i: any) => !i.free) });
      for (const l of v.freeLines) await stockBack(Number(l.id), String(l.n), o);
      await note(o.ref, `⚠ Freebie removed: the order total ($${v.total.toFixed(2)}) doesn't reach the tier for "${v.freebie.n}".`);
      v.freebie = null;
    }
    if (body.action === "ppCreate") {
      const { ok, j } = await ppApi("/v2/checkout/orders", {
        intent: "CAPTURE",
        purchase_units: [{ reference_id: o.ref, custom_id: o.ref, invoice_id: o.ref + "-" + Date.now().toString(36),
          description: `Bloxhype order ${o.ref}`,
          amount: { currency_code: "USD", value: v.total.toFixed(2) } }],
        application_context: { brand_name: "Bloxhype", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW" },
      });
      if (!ok || !j.id) return reply({ error: "PayPal could not start checkout." }, 502);
      return reply({ id: j.id });
    }
    if (body.action === "ppCapture") {
      const id = String(body.id || "");
      if (!/^[A-Z0-9]{5,40}$/.test(id)) return reply({ error: "Bad payment id" }, 400);
      const got = await ppApi(`/v2/checkout/orders/${id}`);
      if (got.j?.purchase_units?.[0]?.custom_id !== o.ref) return reply({ error: "Payment does not belong to this order." }, 400);
      let c = got.j;
      if (c.status !== "COMPLETED") c = (await ppApi(`/v2/checkout/orders/${id}/capture`, {}, "cap-" + id)).j;
      const cap = c?.purchase_units?.[0]?.payments?.captures?.[0];
      if (c?.status !== "COMPLETED" || !cap || !["COMPLETED", "PENDING"].includes(cap.status)) return reply({ error: "The payment did not go through. Please try another card or PayPal account." }, 402);
      const paidAmt = Number(cap.amount?.value || 0);
      const country = c.payer?.address?.country_code || null;
      await patch(o.ref, { paid_at: new Date().toISOString(), pay_country: country, shopify_name: "PayPal " + cap.id, shopify_error: null,
        status: o.status === "cancelled" ? "for_refund" : "pending_fulfillment" }, "&paid_at=is.null");
      const short = paidAmt + 0.01 < v.total;
      await note(o.ref, `💳 Paid with PayPal: USD ${paidAmt.toFixed(2)} (transaction ${cap.id}${cap.status === "PENDING" ? ", PENDING in PayPal: check before delivering" : ""}).` +
        (country ? ` Payer country: ${country}.` : "") + (o.ip_country ? ` Location at checkout: ${o.ip_country}.` : "") +
        (country && o.ip_country && country !== o.ip_country ? `\n⚠ Payer country and location don't match. Check before delivering.` : "") +
        (short ? `\n⚠ Paid less than the order total ($${v.total.toFixed(2)}). Do not deliver.` : ""));
      if (v.freebie) await note(o.ref, paidAmt + 0.01 >= v.freebie.min
        ? `🎁 Freebie earned ($${v.freebie.min} tier): ${v.freebie.n}. Deliver it with the order.`
        : `⚠ Freebie "${v.freebie.n}" NOT earned: paid $${paidAmt.toFixed(2)}, the tier needs $${v.freebie.min}. Don't deliver the free item.`);
      if (v.code) { // one-use codes (prize wheel) get used up
        const row = (await db(`discount_codes?code=eq.${encodeURIComponent(v.code)}&select=uses_left`))?.[0];
        if (row && row.uses_left != null) await db(`discount_codes?code=eq.${encodeURIComponent(v.code)}&uses_left=eq.${row.uses_left}`, { method: "PATCH", body: JSON.stringify({ uses_left: Math.max(0, row.uses_left - 1) }) });
      }
      let spin = "";
      if (!short) { // every paid order gets one bonus spin on the prize wheel
        spin = "SPIN-" + o.ref.replace(/^BH-/, "");
        const made = await db("spins?on_conflict=code", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
          body: JSON.stringify({ code: spin, kind: "order", ref: o.ref, username: o.username, email: o.email || "" }) }).catch(() => null);
        if (Array.isArray(made) && made.length) await note(o.ref, `🎡 Thanks for your order! You got a bonus spin on the Bloxhype prize wheel.\nYour code: ${spin}\nUse it at ${SITE}/#/spin/${spin} with your Roblox username.`, false);
        else if (!Array.isArray(made)) spin = "";
      }
      return reply({ paid: true, spin });
    }
  } catch (e) { return reply({ error: String((e as Error).message).slice(0, 200) }, 400); }
  return reply({ error: "Unknown action" }, 400);
}

// Roblox profile lookup (Roblox's own APIs block browsers): username -> id, @name, display name, headshot
const rbxCache = new Map<string, { t: number; v: unknown }>();
async function rbxUser(b: any) {
  const u = String(b.user || "").trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(u)) return reply({ found: false });
  const k = u.toLowerCase(), hit = rbxCache.get(k);
  if (hit && Date.now() - hit.t < 6 * 3600e3) return reply(hit.v);
  const r = await fetch("https://users.roblox.com/v1/usernames/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ usernames: [u], excludeBannedUsers: true }) });
  if (!r.ok) return reply({ error: "Roblox lookup failed" }, 502);
  const d = (await r.json().catch(() => ({})))?.data?.[0];
  let v: Record<string, unknown> = { found: false };
  if (d) {
    const t = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${d.id}&size=150x150&format=Png&isCircular=false`).then(x => x.json()).catch(() => ({}));
    v = { found: true, id: d.id, name: d.name, displayName: d.displayName, avatar: t?.data?.[0]?.imageUrl || null, profile: `https://www.roblox.com/users/${d.id}/profile` };
  }
  rbxCache.set(k, { t: Date.now(), v });
  return reply(v);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return new Response("ok");
  const raw = await req.text();
  if (!req.headers.get("x-shopify-hmac-sha256") && !req.headers.get("x-bh-secret")) {
    try { const b = JSON.parse(raw || "{}"); if (String(b.action || "").startsWith("team")) return await teamAction(req, b);
      if (String(b.action || "").startsWith("pp")) return await paypalAction(b);
      if (b.action === "rbxUser") return await rbxUser(b); } catch (_) { /* fall through */ }
  }
  // Shopify webhook
  const sig = req.headers.get("x-shopify-hmac-sha256");
  if (sig) {
    if (!(await hmacOk(raw, sig))) return new Response("bad signature", { status: 401 });
    const topic = req.headers.get("x-shopify-topic") || "";
    try { return new Response(topic === "orders/paid" ? await onPaid(JSON.parse(raw)) : topic === "orders/create" ? await onCreate(JSON.parse(raw)) : "ignored"); }
    catch (e) { return new Response(String((e as Error).message), { status: 500 }); }
  }
  // database calls
  if (!env("BH_HOOK_SECRET") || req.headers.get("x-bh-secret") !== env("BH_HOOK_SECRET")) return new Response("forbidden", { status: 403 });
  const body = JSON.parse(raw || "{}");
  try {
    if (body.action === "setup") return new Response(`live: ${await setup(LIVE_SHOP)}; test: ${await setup(TEST_SHOP).catch(e => "skipped (" + e.message + ")")}`);
    if (body.action === "markPaid") return new Response(await markPaid(body.ref));
  } catch (e) {
    if (body.ref) await note(body.ref, "⚠ Shopify: " + String((e as Error).message).slice(0, 400)).catch(() => {});
    return new Response(String((e as Error).message), { status: 500 });
  }
  const ref = body.ref;
  if (!ref) return new Response("missing ref", { status: 400 });
  try {
    let o = await getOrder(ref);
    if (!o) return new Response("no order", { status: 404 });
    if (PP_ON && !String(o.shopify_id || "").startsWith("gid://")) return new Response("paypal mode: no Shopify sync");
    if (!o.shopify_id || o.shopify_id === "error") {
      // claim the right to create it, so two calls never make two Shopify orders
      const claimed = await patch(ref, { shopify_id: "creating" }, "&or=(shopify_id.is.null,shopify_id.eq.error)");
      if (!Array.isArray(claimed) || !claimed.length) return new Response("busy");
      try {
        const s = await create(o);
        await patch(ref, { shopify_id: s.id, shopify_name: s.name, pay_url: s.invoiceUrl, shopify_error: null });
        await sendInvoice(o, s.id).catch(e => note(ref, "⚠ Order email not sent: " + String(e.message).slice(0, 300)));
        const now = await getOrder(ref);
        if (now.status !== o.status) await setTag(shopOf(o), s.id, now.status);
      } catch (e) { await patch(ref, { shopify_id: "error", shopify_error: String((e as Error).message).slice(0, 500) }); throw e; }
    } else if (o.shopify_id === "creating") {
      await new Promise(r => setTimeout(r, 4000)); o = await getOrder(ref);
      if (o.shopify_id?.startsWith("gid://")) await setTag(shopOf(o), o.shopify_id, o.status);
    } else {
      await setTag(shopOf(o), o.shopify_id, o.status);
      if (o.shopify_error) await patch(ref, { shopify_error: null });
    }
    return new Response("synced");
  } catch (e) {
    await patch(ref, { shopify_error: String((e as Error).message).slice(0, 500) }).catch(() => {});
    return new Response(String((e as Error).message), { status: 500 });
  }
});
