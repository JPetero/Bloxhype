-- Receipts: the buyer's order lookup also returns when it was paid and the PayPal transaction id.
create or replace function claim_orders(p_user text, p_key text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref',ref,'username',username,'email',email,'items',items,'subtotal',subtotal,
    'discount',discount,'code',code,'total',total,'currency',currency,'fx',fx,'status',status,'created_at',created_at,'updated_at',updated_at,
    'shopify_name',shopify_name,'shopify_conf',shopify_conf,'paid_at',paid_at,'pay_country',pay_country) order by created_at desc), '[]')
  from orders
  where lower(username) = lower(trim(p_user))
    and (upper(ref) = upper(trim(p_key)) or email = lower(trim(p_key)) or upper(shopify_conf) = upper(trim(ltrim(trim(p_key), '#'))));
$$;

-- staff "Mark paid": no Shopify wording, works without Shopify
create or replace function staff_mark_paid(p_ref text) returns void language plpgsql security definer set search_path = public as $$
declare n text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  if exists(select 1 from orders where ref = p_ref and paid_at is not null) then raise exception 'Already paid'; end if;
  update orders set paid_at = now(), status = case when status in ('new','pending_payment') then 'pending_fulfillment' else status end, updated_at = now() where ref = p_ref;
  insert into messages(ref, sender, body, internal) values (p_ref, 'system', n || ' marked this order paid (payment checked by hand).', true);
end $$;
select 'Receipts ready' as result;
