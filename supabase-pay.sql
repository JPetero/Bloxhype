-- Shopify checkout: each order gets a Shopify pay link; Shopify tells us when it is paid.
alter table orders add column if not exists pay_url text;
alter table orders add column if not exists paid_at timestamptz;
alter table orders add column if not exists pay_country text;

-- the buyer's page asks for its pay link (appears a few seconds after the order is placed)
create or replace function order_pay(p_ref text, p_user text) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare o record;
begin
  select pay_url, status, paid_at, shopify_error, shopify_id into o from orders where ref = p_ref and lower(username) = lower(trim(p_user));
  if not found then raise exception 'Order not found'; end if;
  return jsonb_build_object('pay_url', case when o.paid_at is null and o.status in ('new','pending_payment') and coalesce(o.shopify_id,'') not like '%/Order/%' then o.pay_url end,
    'status', o.status, 'paid', o.paid_at is not null, 'error', o.shopify_error is not null);
end $$;
grant execute on function order_pay(text, text) to anon, authenticated;

-- admin/staff: mark an order paid on Shopify (for payments verified by hand, e.g. GCash screenshots)
create or replace function staff_mark_paid(p_ref text) returns void language plpgsql security definer set search_path = public as $$
declare n text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  if exists(select 1 from orders where ref = p_ref and paid_at is not null) then raise exception 'Already paid'; end if;
  perform net.http_post(url := 'https://dlsqhkenhbzkttfkxbcp.supabase.co/functions/v1/shopify-sync',
    headers := jsonb_build_object('Content-Type','application/json','x-bh-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'bh_hook_secret')),
    body := jsonb_build_object('action','markPaid','ref',p_ref));
  insert into messages(ref, sender, body, internal) values (p_ref, 'system', n || ' marked this order paid on Shopify (payment checked by hand).', true);
end $$;
revoke all on function staff_mark_paid(text) from anon;
grant execute on function staff_mark_paid(text) to authenticated;

-- one time: register the Shopify "order paid" webhook
select net.http_post(url := 'https://dlsqhkenhbzkttfkxbcp.supabase.co/functions/v1/shopify-sync',
  headers := jsonb_build_object('Content-Type','application/json','x-bh-secret',
    (select decrypted_secret from vault.decrypted_secrets where name = 'bh_hook_secret')),
  body := '{"action":"setup"}'::jsonb) as setup_request;

-- Shopify checkout confirmation number (e.g. WVPNMYDFE): shown to the buyer and usable to find the order
alter table orders add column if not exists shopify_conf text;
create or replace function claim_orders(p_user text, p_key text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref',ref,'username',username,'email',email,'items',items,'subtotal',subtotal,
    'discount',discount,'code',code,'total',total,'currency',currency,'fx',fx,'status',status,'created_at',created_at,'updated_at',updated_at,
    'shopify_name',shopify_name,'shopify_conf',shopify_conf) order by created_at desc), '[]')
  from orders
  where lower(username) = lower(trim(p_user))
    and (upper(ref) = upper(trim(p_key)) or email = lower(trim(p_key)) or upper(shopify_conf) = upper(trim(ltrim(trim(p_key), '#'))));
$$;
