// Bloxhype → Shopify order sync (Supabase Edge Function "shopify-sync").
// Called by the database whenever an order is created or its status changes.
// Creates the order in Shopify once, then keeps a status tag in sync (e.g. "Cancelled").
//
// Secrets (Supabase → Edge Functions → Secrets):
//   SHOPIFY_SHOP           your-store.myshopify.com
//   SHOPIFY_CLIENT_ID      from your Shopify app (Dev Dashboard → app → Settings)
//   SHOPIFY_CLIENT_SECRET  from the same page
//   (or SHOPIFY_ADMIN_TOKEN instead of the two above, if your app gives you an shpat_ token)
//   BH_HOOK_SECRET         the secret in supabase-shopify.sql
//   SHOPIFY_API_VERSION    optional, default 2026-04
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

const env = (k: string) => Deno.env.get(k) || "";
const SHOP = env("SHOPIFY_SHOP").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
const VER = env("SHOPIFY_API_VERSION") || "2026-04";
const SB = env("SUPABASE_URL"), SRK = env("SUPABASE_SERVICE_ROLE_KEY");

const LABEL: Record<string, string> = {
  new: "New", pending_payment: "Awaiting payment", pending_fulfillment: "Pending fulfillment",
  out_of_stock: "Out of stock", for_admin: "For admin", for_refund: "For refund",
  fulfilled: "Fulfilled", cancelled: "Cancelled",
};
const ALL_TAGS = Object.values(LABEL);

let tok = "", tokExp = 0;
async function token(): Promise<string> {
  if (env("SHOPIFY_ADMIN_TOKEN")) return env("SHOPIFY_ADMIN_TOKEN");
  if (tok && Date.now() < tokExp) return tok;
  const r = await fetch(`https://${SHOP}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env("SHOPIFY_CLIENT_ID"), client_secret: env("SHOPIFY_CLIENT_SECRET") }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("Shopify sign-in failed: " + JSON.stringify(j).slice(0, 300));
  tok = j.access_token; tokExp = Date.now() + ((j.expires_in || 3600) - 300) * 1000;
  return tok;
}
async function gql(query: string, variables: unknown) {
  const r = await fetch(`https://${SHOP}/admin/api/${VER}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await token() },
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

let shopCur = "";
async function shopCurrency() {
  if (!shopCur) shopCur = (await gql(`{ shop { currencyCode } }`, {}))?.shop?.currencyCode || "USD";
  return shopCur;
}
async function usdTo(cur: string) {
  if (cur === "USD") return 1;
  const j = await fetch("https://open.er-api.com/v6/latest/USD").then(r => r.json()).catch(() => ({}));
  const x = j?.rates?.[cur]; if (!x) throw new Error("No exchange rate for " + cur);
  return x;
}
async function create(o: any) {
  const pc = /^[A-Z]{3}$/.test(o.currency || "") ? o.currency : "USD";
  if (pc === "USD") return createIn(o, "USD", 1);
  try { return await createIn(o, pc, Number(o.fx) || 1); }
  catch (_) { return await createIn(o, "USD", 1); } // store not set up for that currency: fall back to USD
}
async function createIn(o: any, pc: string, pf: number) {
  const sc = await shopCurrency(), k = await usdTo(sc);
  const money = (n: number) => ({ shopMoney: { amount: (Number(n || 0) * k).toFixed(2), currencyCode: sc }, presentmentMoney: { amount: (Number(n || 0) * pf).toFixed(2), currencyCode: pc } });
  const found = await gql(`query($q: String!) { customers(first: 1, query: $q) { nodes { id } } }`, { q: `email:${o.email}` }).catch(() => null);
  const cid = found?.customers?.nodes?.[0]?.id;
  const order: any = {
    currency: sc,
    presentmentCurrency: pc,
    customer: cid ? { toAssociate: { id: cid } } : { toUpsert: { email: o.email } },
    note: `Bloxhype order ${o.ref}\nRoblox username: ${o.username}\nCharged in USD: $${Number(o.total || 0).toFixed(2)}` + (pc !== "USD" ? `\nShopper currency: ${pc} (rate ${pf})` : "") + (o.discord ? `\nDiscord: ${o.discord}` : ""),
    tags: ["Bloxhype", LABEL[o.status] || "New", `Roblox: ${o.username}`],
    financialStatus: "PENDING",
    customAttributes: [{ key: "Bloxhype order", value: o.ref }, { key: "Roblox username", value: o.username }, ...(o.discord ? [{ key: "Discord", value: o.discord }] : [])],
    lineItems: (o.items || []).map((i: any) => ({ title: String(i.n).slice(0, 255), quantity: Math.max(1, i.qty | 0), priceSet: money(i.price), requiresShipping: false, taxable: false })),
  };
  if (Number(o.discount) > 0) order.discountCode = { itemFixedDiscountCode: { code: o.code || "DISCOUNT", amountSet: money(o.discount) } };
  const d = await gql(`mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) { order { id name } userErrors { field message } } }`,
    { order, options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: "BYPASS" } });
  const res = d?.orderCreate;
  if (!res?.order) throw new Error("Shopify rejected the order: " + JSON.stringify(res?.userErrors || d).slice(0, 400));
  return res.order as { id: string; name: string };
}
async function setTag(id: string, status: string) {
  const want = LABEL[status] || "New";
  await gql(`mutation($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }`, { id, tags: ALL_TAGS.filter(t => t !== want) });
  const d = await gql(`mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id, tags: [want] });
  const e = d?.tagsAdd?.userErrors; if (e?.length) throw new Error("Shopify tag error: " + e.map((x: any) => x.message).join("; "));
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (!env("BH_HOOK_SECRET") || req.headers.get("x-bh-secret") !== env("BH_HOOK_SECRET")) return new Response("forbidden", { status: 403 });
  const { ref } = await req.json().catch(() => ({}));
  if (!ref) return new Response("missing ref", { status: 400 });
  try {
    let o = await getOrder(ref);
    if (!o) return new Response("no order", { status: 404 });
    if (!o.shopify_id || o.shopify_id === "error") {
      // claim the right to create it, so two calls never make two Shopify orders
      const claimed = await patch(ref, { shopify_id: "creating" }, "&or=(shopify_id.is.null,shopify_id.eq.error)");
      if (!Array.isArray(claimed) || !claimed.length) return new Response("busy");
      try {
        const s = await create(o);
        await patch(ref, { shopify_id: s.id, shopify_name: s.name, shopify_error: null });
        const now = await getOrder(ref);
        if (now.status !== o.status) await setTag(s.id, now.status);
      } catch (e) { await patch(ref, { shopify_id: "error", shopify_error: String((e as Error).message).slice(0, 500) }); throw e; }
    } else if (o.shopify_id === "creating") {
      await new Promise(r => setTimeout(r, 4000)); o = await getOrder(ref);
      if (o.shopify_id?.startsWith("gid://")) await setTag(o.shopify_id, o.status);
    } else {
      await setTag(o.shopify_id, o.status);
      if (o.shopify_error) await patch(ref, { shopify_error: null });
    }
    return new Response("synced");
  } catch (e) {
    await patch(ref, { shopify_error: String((e as Error).message).slice(0, 500) }).catch(() => {});
    return new Response(String((e as Error).message), { status: 500 });
  }
});
