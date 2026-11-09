-- Bloxhype order system. Paste all of this into Supabase > SQL Editor > New query, then Run.

create table if not exists staff (
  id uuid primary key references auth.users on delete cascade,
  name text not null,
  role text not null default 'agent' check (role in ('agent','admin'))
);

create table if not exists orders (
  ref text primary key,
  username text not null,
  email text not null,
  discord text default '',
  items jsonb not null,
  subtotal numeric, discount numeric, code text default '', total numeric,
  status text not null default 'new' check (status in
    ('new','pending_payment','pending_fulfillment','out_of_stock','for_admin','for_refund','fulfilled','cancelled')),
  assigned uuid references staff(id) on delete set null,
  unread boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists messages (
  id bigserial primary key,
  ref text not null references orders(ref) on delete cascade,
  sender text not null check (sender in ('customer','staff','system')),
  staff_id uuid references staff(id) on delete set null,
  staff_name text,
  body text not null,
  internal boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists messages_ref on messages(ref, id);
create index if not exists orders_user on orders(lower(username));

alter table staff enable row level security;
alter table orders enable row level security;
alter table messages enable row level security;

create or replace function is_staff() returns boolean language sql stable security definer set search_path = public
as $$ select exists(select 1 from staff where id = auth.uid()) $$;

drop policy if exists staff_read on staff;
create policy staff_read on staff for select using (is_staff());
drop policy if exists staff_orders on orders;
create policy staff_orders on orders for all using (is_staff()) with check (is_staff());
drop policy if exists staff_messages on messages;
create policy staff_messages on messages for select using (is_staff());

-- Customers never touch the tables directly; they go through these functions.
create or replace function place_order(p jsonb) returns text language plpgsql security definer set search_path = public as $$
declare r text;
begin
  if coalesce(p->>'username','') !~ '^[A-Za-z0-9_]{3,20}$' then raise exception 'Invalid Roblox username'; end if;
  if coalesce(p->>'email','') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Invalid email'; end if;
  if jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') = 0 then raise exception 'Empty order'; end if;
  r := 'BH-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
  insert into orders(ref, username, email, discord, items, subtotal, discount, code, total)
  values (r, p->>'username', lower(p->>'email'), left(coalesce(p->>'discord',''),40), p->'items',
          (p->>'subtotal')::numeric, (p->>'discount')::numeric, left(coalesce(p->>'code',''),20), (p->>'total')::numeric);
  insert into messages(ref, sender, body) values (r, 'system', 'Order placed. A staff member will reply here soon.');
  return r;
end $$;

create or replace function claim_orders(p_user text, p_key text) returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref',ref,'username',username,'email',email,'items',items,'subtotal',subtotal,
    'discount',discount,'code',code,'total',total,'status',status,'created_at',created_at,'updated_at',updated_at) order by created_at desc), '[]')
  from orders
  where lower(username) = lower(trim(p_user))
    and (upper(ref) = upper(trim(p_key)) or email = lower(trim(p_key)));
$$;

create or replace function customer_thread(p_ref text, p_user text) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from orders where ref = p_ref and lower(username) = lower(trim(p_user))) then raise exception 'Order not found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',id,'sender',sender,'staff_name',staff_name,'body',body,'created_at',created_at) order by id), '[]')
          from messages where ref = p_ref and not internal);
end $$;

create or replace function customer_send(p_ref text, p_user text, p_body text) returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists(select 1 from orders where ref = p_ref and lower(username) = lower(trim(p_user))) then raise exception 'Order not found'; end if;
  if length(trim(p_body)) = 0 then return; end if;
  insert into messages(ref, sender, body) values (p_ref, 'customer', left(trim(p_body), 2000));
  update orders set updated_at = now(), unread = true where ref = p_ref;
end $$;

create or replace function staff_send(p_ref text, p_body text, p_internal boolean) returns void language plpgsql security definer set search_path = public as $$
declare n text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  insert into messages(ref, sender, staff_id, staff_name, body, internal) values (p_ref, 'staff', auth.uid(), n, left(trim(p_body), 4000), p_internal);
  update orders set updated_at = now() where ref = p_ref;
end $$;

-- p_status null = keep; p_assigned null = keep, '' = unassign
create or replace function staff_update(p_ref text, p_status text, p_assigned text) returns void language plpgsql security definer set search_path = public as $$
declare n text; old text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select status into old from orders where ref = p_ref;
  if p_status is not null and p_status <> old then
    update orders set status = p_status where ref = p_ref;
    insert into messages(ref, sender, body, internal) values (p_ref, 'system', n || ' moved this to "' || p_status || '"', true);
  end if;
  if p_assigned is not null then
    update orders set assigned = nullif(p_assigned,'')::uuid where ref = p_ref;
  end if;
  update orders set updated_at = now() where ref = p_ref;
end $$;

revoke all on function staff_send, staff_update from anon;
grant execute on function place_order, claim_orders, customer_thread, customer_send to anon, authenticated;
grant execute on function staff_send, staff_update to authenticated;
