-- Admin tools: discount codes managed from the staff page, order numbers only after checkout, no delivery before payment.

-- discount codes
create table if not exists discount_codes (
  code text primary key check (code ~ '^[A-Z0-9_-]{2,30}$'),
  type text not null check (type in ('pct','amt')),
  value numeric not null check (value > 0),
  min_total numeric,
  label text not null default '',
  active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now()
);
alter table discount_codes enable row level security; -- no direct access; only the functions below
insert into discount_codes(code,type,value,min_total,label) values
  ('HYPE10','pct',10,null,'10% off everything'),
  ('BLOX20','pct',20,25,'20% off orders over $25'),
  ('GODLY5','amt',5,15,'$5 off orders over $15'),
  ('WELCOME','pct',15,null,'15% off your first order')
on conflict do nothing;

-- shoppers: check one code (codes can't be listed)
create or replace function check_code(p_code text) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('type',type,'v',value,'min',min_total,'label',label) from discount_codes where code = upper(trim(p_code)) and active;
$$;
grant execute on function check_code(text) to anon, authenticated;

create or replace function staff_codes() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from staff where id = auth.uid() and role = 'admin') then raise exception 'Admins only'; end if;
  return coalesce((select jsonb_agg(to_jsonb(d) order by d.created_at desc) from discount_codes d), '[]');
end $$;
create or replace function staff_code_save(p_code text, p_type text, p_value numeric, p_min numeric, p_label text) returns void language plpgsql security definer set search_path = public as $$
declare n text; c text := upper(trim(p_code));
begin
  select name into n from staff where id = auth.uid() and role = 'admin';
  if n is null then raise exception 'Admins only'; end if;
  if c !~ '^[A-Z0-9_-]{2,30}$' then raise exception 'Codes are 2-30 letters, numbers, - or _'; end if;
  if p_type not in ('pct','amt') or p_value is null or p_value <= 0 or (p_type = 'pct' and p_value > 100) then raise exception 'Check the discount amount'; end if;
  insert into discount_codes(code,type,value,min_total,label,created_by) values (c,p_type,p_value,nullif(p_min,0),coalesce(nullif(trim(p_label),''),
      case when p_type='pct' then trim(to_char(p_value,'FM999.##'))||'% off' else '$'||trim(to_char(p_value,'FM999990.00'))||' off' end ||
      case when coalesce(p_min,0) > 0 then ' orders over $'||trim(to_char(p_min,'FM999990.##')) else ' everything' end), n)
  on conflict (code) do update set type=excluded.type, value=excluded.value, min_total=excluded.min_total, label=excluded.label, active=true;
end $$;
create or replace function staff_code_delete(p_code text) returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists(select 1 from staff where id = auth.uid() and role = 'admin') then raise exception 'Admins only'; end if;
  delete from discount_codes where code = upper(trim(p_code));
end $$;
revoke all on function staff_codes(), staff_code_save(text,text,numeric,numeric,text), staff_code_delete(text) from anon;
grant execute on function staff_codes(), staff_code_save(text,text,numeric,numeric,text), staff_code_delete(text) to authenticated;

-- order lookup: orders that never reached checkout stay hidden (the order number is only shown after paying)
create or replace function claim_orders(p_user text, p_key text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref',ref,'username',username,'email',email,'items',items,'subtotal',subtotal,
    'discount',discount,'code',code,'total',total,'currency',currency,'fx',fx,'status',status,'created_at',created_at,'updated_at',updated_at,
    'shopify_name',shopify_name,'shopify_conf',shopify_conf) order by created_at desc), '[]')
  from orders
  where lower(username) = lower(trim(p_user))
    and (upper(ref) = upper(trim(p_key)) or email = lower(trim(p_key)) or upper(shopify_conf) = upper(trim(ltrim(trim(p_key), '#'))))
    and not (paid_at is null and status in ('new','cancelled'));
$$;

-- no delivery before payment (admins can still override, e.g. for older orders)
do $$ declare d text; begin
  select pg_get_functiondef('staff_deliver(text,jsonb,text)'::regprocedure) into d;
  if position('not paid yet' in d) = 0 then
    d := replace(d, 'if o is null then raise exception ''Order not found''; end if;',
      'if o is null then raise exception ''Order not found''; end if;
  if o.paid_at is null and not exists(select 1 from staff where id = auth.uid() and role = ''admin'') then
    raise exception ''This order is not paid yet. An admin must confirm payment (Mark paid) before it can be delivered.''; end if;');
    execute d;
  end if;
end $$;

select 'Admin tools ready' as result;
