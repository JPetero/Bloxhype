-- Save the shopper's currency and exchange rate with each order.
alter table orders add column if not exists currency text not null default 'USD';
alter table orders add column if not exists fx numeric not null default 1;

create or replace function place_order(p jsonb) returns text language plpgsql security definer set search_path = public as $$
declare r text; cur text; rate numeric;
begin
  if coalesce(p->>'username','') !~ '^[A-Za-z0-9_]{3,20}$' then raise exception 'Invalid Roblox username'; end if;
  if coalesce(p->>'email','') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Invalid email'; end if;
  if jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') = 0 then raise exception 'Empty order'; end if;
  cur := upper(coalesce(p->>'currency','USD'));
  if cur !~ '^[A-Z]{3}$' then cur := 'USD'; end if;
  rate := coalesce(nullif(p->>'fx','')::numeric, 1);
  if rate <= 0 or rate > 100000 then rate := 1; end if;
  if cur = 'USD' then rate := 1; end if;
  r := 'BH-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
  insert into orders(ref, username, email, discord, items, subtotal, discount, code, total, currency, fx)
  values (r, p->>'username', lower(p->>'email'), left(coalesce(p->>'discord',''),40), p->'items',
          (p->>'subtotal')::numeric, (p->>'discount')::numeric, left(coalesce(p->>'code',''),20), (p->>'total')::numeric, cur, rate);
  insert into messages(ref, sender, body) values (r, 'system', 'Order placed. A staff member will reply here soon.');
  return r;
end $$;

create or replace function claim_orders(p_user text, p_key text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref',ref,'username',username,'email',email,'items',items,'subtotal',subtotal,
    'discount',discount,'code',code,'total',total,'currency',currency,'fx',fx,'status',status,'created_at',created_at,'updated_at',updated_at) order by created_at desc), '[]')
  from orders
  where lower(username) = lower(trim(p_user))
    and (upper(ref) = upper(trim(p_key)) or email = lower(trim(p_key)));
$$;

select 'Currency setup done' as result;
