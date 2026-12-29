/* Bloxhype order backend: Supabase when configured, otherwise a browser-only demo. */
(function(){
const C = window.BH_CONFIG || {};
const LIVE = !!(C.supabaseUrl && C.supabaseKey);

const STATUS = {
  new:                 {l:'New',                 c:'#4fd2ff', cust:'Received — a staff member will reply soon'},
  pending_payment:     {l:'Awaiting verification', c:'#ffb020', cust:'Verifying your payment'},
  pending_fulfillment: {l:'Pending fulfillment', c:'#a78bfa', cust:'Paid — waiting for your trade'},
  out_of_stock:        {l:'Out of stock',        c:'#ff7a45', cust:'Waiting for stock'},
  for_admin:           {l:'For admin',           c:'#f472b6', cust:'Being reviewed'},
  for_refund:          {l:'For refund',          c:'#facc15', cust:'Refund in progress'},
  fulfilled:           {l:'Fulfilled',           c:'#3ddc84', cust:'Delivered · chat closed'},
  cancelled:           {l:'Cancelled',           c:'#8a8f98', cust:'Cancelled · chat closed'}
};
const USER_RE = /^[A-Za-z0-9_]{3,20}$/;
const newRef = () => 'BH-' + Array.from(crypto.getRandomValues(new Uint8Array(4))).map(b=>'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b%32]).join('') + Date.now().toString(36).toUpperCase().slice(-2);
const clean = s => String(s||'').trim();

/* ---------------- demo (localStorage) ---------------- */
const DK = 'bh-demo-db', SK = 'bh-demo-staff';
const seed = () => ({orders:[], messages:[], staff:[
  {id:'s1', email:'admin@bloxhype.test', pw:'demo1234', name:'Admin', role:'admin'},
  {id:'s2', email:'agent@bloxhype.test', pw:'demo1234', name:'Agent Kai', role:'agent'}]});
const load = () => { try { return JSON.parse(localStorage.getItem(DK)) || seed(); } catch(e) { return seed(); } };
const save = d => localStorage.setItem(DK, JSON.stringify(d));
const pub = s => s && ({id:s.id, email:s.email, name:s.name, role:s.role});
const match = (o, user, key) => o.username.toLowerCase() === clean(user).toLowerCase() &&
  (o.ref.toUpperCase() === clean(key).toUpperCase() || o.email.toLowerCase() === clean(key).toLowerCase());

const demo = {
  async checkCode(c){ return ({HYPE10:{type:'pct',v:10,label:'10% off everything'},BLOX20:{type:'pct',v:20,min:25,label:'20% off orders over $25'}})[String(c).toUpperCase()] || null; },
  async placeOrder(o){
    if(!USER_RE.test(o.username)) throw new Error('Invalid Roblox username');
    const d = load(), ref = newRef(), now = new Date().toISOString();
    d.orders.push({ref, username:o.username, email:o.email, discord:o.discord||'', items:o.items, subtotal:o.subtotal, discount:o.discount, code:o.code||'', total:o.total, status:'new', assigned:null, created_at:now, updated_at:now, unread:true});
    d.messages.push({id:Date.now(), ref, sender:'system', body:'Order placed. A staff member will reply here soon.', internal:false, created_at:now});
    save(d); return ref;
  },
  async claim(user, key){
    return load().orders.filter(o => match(o, user, key)).map(({assigned, unread, ...o}) => o)
      .sort((a,b) => b.created_at.localeCompare(a.created_at));
  },
  async thread(ref, user){
    const d = load(), o = d.orders.find(o => o.ref === ref && o.username.toLowerCase() === clean(user).toLowerCase());
    if(!o) throw new Error('Order not found');
    return d.messages.filter(m => m.ref === ref && !m.internal).map(({staff_id, ...m}) => m);
  },
  async customerSend(ref, user, body){
    body = clean(body).slice(0, 2000); if(!body) return;
    const d = load(), o = d.orders.find(o => o.ref === ref && o.username.toLowerCase() === clean(user).toLowerCase());
    if(!o) throw new Error('Order not found');
    d.messages.push({id:Date.now(), ref, sender:'customer', body, internal:false, created_at:new Date().toISOString()});
    o.updated_at = new Date().toISOString(); o.unread = true; save(d);
  },
  async login(email, pw){
    const s = load().staff.find(s => s.email.toLowerCase() === clean(email).toLowerCase() && s.pw === pw);
    if(!s) throw new Error('Wrong email or password');
    sessionStorage.setItem(SK, s.id); return pub(s);
  },
  async logout(){ sessionStorage.removeItem(SK); },
  async me(){ const id = sessionStorage.getItem(SK); return pub(load().staff.find(s => s.id === id)); },
  async orders(){ return load().orders.slice().sort((a,b) => b.updated_at.localeCompare(a.updated_at)); },
  async staffThread(ref){ const d = load(); const o = d.orders.find(o => o.ref === ref); if(o && o.unread){ o.unread = false; save(d); } return d.messages.filter(m => m.ref === ref); },
  async staffSend(ref, body, internal){
    const me = await demo.me(); if(!me) throw new Error('Signed out');
    body = clean(body).slice(0, 4000); if(!body) return;
    const d = load(), o = d.orders.find(o => o.ref === ref);
    d.messages.push({id:Date.now(), ref, sender:'staff', staff_id:me.id, staff_name:me.name, body, internal:!!internal, created_at:new Date().toISOString()});
    o.updated_at = new Date().toISOString(); save(d);
  },
  async update(ref, patch){
    const me = await demo.me(); if(!me) throw new Error('Signed out');
    const d = load(), o = d.orders.find(o => o.ref === ref);
    if('status' in patch && patch.status !== o.status){
      d.messages.push({id:Date.now(), ref, sender:'system', body:`${me.name} moved this to “${STATUS[patch.status].l}”`, internal:true, created_at:new Date().toISOString()});
      o.status = patch.status;
    }
    if('assigned' in patch) o.assigned = patch.assigned;
    o.updated_at = new Date().toISOString(); save(d);
  },
  async team(){ return load().staff.map(pub); },
  async ping(){}, async offline(){},
  async stats(){ return null; }, async myReview(){ return null; }, async review(){ throw new Error('Reviews need the live database.'); },
  async online(){ const me = await demo.me(); return load().staff.map(s => ({...pub(s), online: !!me && s.id === me.id, taking:0})); },
  async live(){ const d = load(), me = await demo.me(); return {now:new Date().toISOString(), staff:d.staff.map(s => ({...pub(s), last_seen: me && s.id === me.id ? new Date().toISOString() : null, viewing:null})), feed:d.messages.slice(-80).reverse()}; },
  async peek(ref){ return load().messages.filter(m => m.ref === ref); },
  async catalog(){ try { return JSON.parse(localStorage.getItem('bh-demo-cat')) || []; } catch(e) { return []; } },
  async saveCatalog(rows){
    const me = await demo.me(); if(!me || me.role !== 'admin') throw new Error('Admins only');
    const m = new Map((await demo.catalog()).map(r => [r.id, r]));
    rows.forEach(r => m.set(r.id, {...r, updated_by: me.name}));
    localStorage.setItem('bh-demo-cat', JSON.stringify([...m.values()]));
  },
  async shopifyRetry(){ throw new Error('Shopify sync only works once the live database is connected.'); },
  async pay(){ return {pay_url:null, status:'new', paid:false}; },
  async roblox(){ return {found:false}; },
  async chatImage(){ throw new Error('Pictures need the live database.'); },
  async paypal(b){ if(b.action === 'ppConfig') return {clientId:null}; throw new Error('PayPal only works once the live database is connected.'); },
  async markPaid(){ throw new Error('Shopify only works once the live database is connected.'); },
  async spin(){ throw new Error('The prize wheel needs the live database.'); },
  async staffCatalog(){ return demo.catalog(); },
  async stockMoves(){ return []; },
  async proofs(){ return []; },
  async uploadProof(){ throw new Error('Screenshots need the live database.'); },
  async stockMove(){ throw new Error('The stock tracker needs the live database.'); },
  async setLow(){ throw new Error('The stock tracker needs the live database.'); },
  async deliver(){ throw new Error('Delivery logging needs the live database.'); },
  async addStaff(s){
    const me = await demo.me(); if(!me || me.role !== 'admin') throw new Error('Admins only');
    const d = load(); if(d.staff.some(x => x.email.toLowerCase() === s.email.toLowerCase())) throw new Error('That email already has an account');
    d.staff.push({id:'s'+Date.now(), email:s.email, pw:s.pw, name:s.name, role:s.role}); save(d);
  }
};

/* ---------------- live (Supabase) ---------------- */
let sb = null;
const client = async () => {
  if(sb) return sb;
  if(!window.supabase) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js'; s.onload = ok; s.onerror = () => no(new Error('Could not load Supabase')); document.head.appendChild(s); });
  sb = window.supabase.createClient(C.supabaseUrl, C.supabaseKey); return sb;
};
const q = async p => { const {data, error} = await p; if(error) throw new Error(error.message); return data; };
const live = {
  async placeOrder(o){ return q((await client()).rpc('place_order', {p:o})); },
  async claim(user, key){ return (await q((await client()).rpc('claim_orders', {p_user:user, p_key:key}))) || []; },
  async thread(ref, user){ return (await q((await client()).rpc('customer_thread', {p_ref:ref, p_user:user}))) || []; },
  async customerSend(ref, user, body){ return q((await client()).rpc('customer_send', {p_ref:ref, p_user:user, p_body:body})); },
  async login(email, pw){ const c = await client(); await q(c.auth.signInWithPassword({email, password:pw})); const m = await live.me(); if(!m){ await c.auth.signOut(); throw new Error('This account is not on the staff list'); } return m; },
  async logout(){ await (await client()).auth.signOut(); },
  async forgot(email){ return q((await client()).auth.resetPasswordForEmail(email, {redirectTo: location.origin + '/staff.html'})); },
  async setPassword(pw){ const c = await client(); await c.auth.getSession(); return q(c.auth.updateUser({password:pw})); },
  async me(){ const c = await client(); const {data:{user}} = await c.auth.getUser(); if(!user) return null; const r = await q(c.from('staff').select('id,name,role').eq('id', user.id).maybeSingle()); return r && {...r, email:user.email}; },
  async orders(){ return q((await client()).from('orders').select('*').order('updated_at', {ascending:false}).limit(500)); },
  async staffThread(ref){ const c = await client(); c.from('orders').update({unread:false}).eq('ref', ref).then(()=>{}); return q(c.from('messages').select('*').eq('ref', ref).order('id')); },
  async staffSend(ref, body, internal){ return q((await client()).rpc('staff_send', {p_ref:ref, p_body:body, p_internal:!!internal})); },
  async update(ref, patch){ return q((await client()).rpc('staff_update', {p_ref:ref, p_status:patch.status ?? null, p_assigned:'assigned' in patch ? (patch.assigned || '') : null, p_note:patch.note || null})); },
  async team(){ return q((await client()).from('staff').select('id,name,role')); },
  async ping(viewing){ return q((await client()).rpc('staff_ping', {p_viewing:viewing || ''})); },
  async offline(){ return q((await client()).rpc('staff_offline')); },
  async live(){ return q((await client()).rpc('staff_live')); },
  async online(){ return q((await client()).rpc('staff_online')); },
  async stats(){ // plain fetch: the shop doesn't load the Supabase library for this
    const r = await fetch(`${C.supabaseUrl}/rest/v1/rpc/shop_stats`, {method:'POST', headers:{apikey:C.supabaseKey, Authorization:'Bearer ' + C.supabaseKey, 'Content-Type':'application/json'}, body:'{}'});
    if(!r.ok) throw new Error('Could not load stats'); return r.json(); },
  async myReview(ref, user){ return q((await client()).rpc('my_review', {p_ref:ref, p_user:user})); },
  async review(ref, user, rating, body){ return q((await client()).rpc('customer_review', {p_ref:ref, p_user:user, p_rating:rating, p_body:body || ''})); },
  async peek(ref){ return q((await client()).from('messages').select('*').eq('ref', ref).order('id')); }, // read-only: doesn't clear unread
  async catalog(){
    // plain fetch so the shop doesn't need to load the Supabase library just to read prices
    const r = await fetch(`${C.supabaseUrl}/rest/v1/catalog_public?select=id,price,was,stock,hidden,left_qty`, {headers:{apikey:C.supabaseKey}});
    if(!r.ok) throw new Error('Could not load catalog'); return r.json();
  },
  async staffCatalog(){ return q((await client()).from('catalog').select('*')); },
  async proofs(f={}){
    const c = await client(); let x = c.from('proofs').select('*').order('id', {ascending:false}).limit(300); if(f.ref) x = x.eq('ref', f.ref);
    const rows = await q(x); if(!rows.length) return rows;
    const {data} = await c.storage.from('proofs').createSignedUrls(rows.map(r => r.path), 3600);
    const m = new Map((data || []).map(d => [d.path, d.signedUrl])); return rows.map(r => ({...r, url: m.get(r.path)}));
  },
  async uploadProof(ref, file, caption){
    const c = await client(), me = await live.me(); if(!me) throw new Error('Signed out');
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg'), path = `${(ref || 'general').replace(/[^\w-]/g, '')}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const up = await c.storage.from('proofs').upload(path, file, {contentType: file.type}); if(up.error) throw new Error(up.error.message);
    return q(c.from('proofs').insert({ref: ref || null, path, caption: caption || null, staff_id: me.id, staff_name: me.name}));
  },
  async stockMoves(f={}){ let x = (await client()).from('stock_moves').select('*').order('id', {ascending:false}).limit(1000); if(f.item) x = x.eq('item_id', f.item); if(f.ref) x = x.eq('ref', f.ref); return q(x); },
  async stockMove(item, name, amount, reason, note){ return q((await client()).rpc('staff_stock', {p_item:item, p_name:name, p_amount:amount, p_reason:reason, p_note:note || ''})); },
  async setLow(item, name, low){ return q((await client()).rpc('staff_set_low', {p_item:item, p_name:name, p_low:low})); },
  async deliver(ref, items, note){ return q((await client()).rpc('staff_deliver', {p_ref:ref, p_items:items, p_note:note || ''})); },
  async saveCatalog(rows){ const me = await live.me(); return q((await client()).from('catalog').upsert(rows.map(r => ({...r, updated_at:new Date().toISOString(), updated_by:me && me.name})))); },
  async shopifyRetry(ref){ return q((await client()).rpc('staff_shopify_retry', {p_ref:ref})); },
  async pay(ref, user){ return q((await client()).rpc('order_pay', {p_ref:ref, p_user:user})); },
  async markPaid(ref){ return q((await client()).rpc('staff_mark_paid', {p_ref:ref})); },
  async checkCode(c){ return q((await client()).rpc('check_code', {p_code:c})); },
  async spin(user, code){ return q((await client()).rpc('wheel_spin', {p_user:user, p_code:code || ''})); },
  async codes(){ return (await q((await client()).rpc('staff_codes'))) || []; },
  async codeSave(c){ return q((await client()).rpc('staff_code_save', {p_code:c.code, p_type:c.type, p_value:c.value, p_min:c.min || 0, p_label:c.label || ''})); },
  async codeDelete(c){ return q((await client()).rpc('staff_code_delete', {p_code:c})); },
  async teamCall(body){ const c = await client(), t = (await c.auth.getSession()).data.session?.access_token;
    const r = await fetch(C.supabaseUrl + '/functions/v1/shopify-sync', {method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + t, apikey:C.supabaseKey}, body:JSON.stringify(body)});
    const j = await r.json().catch(() => ({})); if(!r.ok || j.error) throw new Error(j.error || 'Request failed'); return j; },
  async paypal(body){ // PayPal checkout: ppConfig / ppCreate / ppCapture (prices are checked on the server)
    const r = await fetch(C.supabaseUrl + '/functions/v1/shopify-sync', {method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + C.supabaseKey, apikey:C.supabaseKey}, body:JSON.stringify(body)});
    const j = await r.json().catch(() => ({})); if(!r.ok || j.error) throw new Error(j.error || 'Payment request failed'); return j; },
  async roblox(user){ return live.paypal({action:'rbxUser', user}); },
  async chatImage(ref, file, internal){ // picture into the order chat (customers see it unless it's a staff note); a copy is kept with the delivery screenshots
    const c = await client(), me = await live.me(); if(!me) throw new Error('Signed out');
    if(file.size > 8e6) throw new Error('Picture is over 8 MB');
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg'), path = `${ref.replace(/[^\w-]/g, '')}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
    const up = await c.storage.from('chat').upload(path, file, {contentType: file.type}); if(up.error) throw new Error(up.error.message);
    await live.uploadProof(ref, file, internal ? 'Staff note picture' : 'Sent in chat').catch(() => {});
    return live.staffSend(ref, '[img]' + c.storage.from('chat').getPublicUrl(path).data.publicUrl, internal);
  },
  async addStaff(s){ return live.teamCall({action:'teamAdd', name:s.name, email:s.email, password:s.pw, role:s.role}); },
  async removeStaff(id){ return live.teamCall({action:'teamRemove', id}); },
  async setRole(id, role){ return live.teamCall({action:'teamRole', id, role}); },
};

// chat message body -> HTML: pictures sent by staff show inline, everything else is plain text
const IMG_PRE = C.supabaseUrl + '/storage/v1/object/public/chat/';
function msgHTML(b, esc){ const m = /^\[img\](\S+)$/.exec(String(b || '')); return m && m[1].startsWith(IMG_PRE) ? `<a href="${esc(m[1])}" target="_blank" rel="noopener"><img class="mimg" src="${esc(m[1])}" alt="Picture" loading="lazy"></a>` : esc(b); }
window.BH = {LIVE, STATUS, USER_RE, msgHTML, api: LIVE ? live : demo};
})();
