-- Stock tracker: real counts, a log of every change (who, when, why), and delivery records for disputes.
alter table catalog add column if not exists qty int;
alter table catalog add column if not exists low_at int not null default 5;
alter table catalog add column if not exists name text;
alter table orders add column if not exists delivered_by text;
alter table orders add column if not exists delivered_at timestamptz;

create table if not exists stock_moves (
  id bigserial primary key,
  item_id int not null,
  item_name text,
  delta int not null,
  qty_after int,
  reason text not null check (reason in ('restock','delivery','missing','damaged','correction','return','count')),
  ref text,
  customer text,
  note text,
  staff_id uuid,
  staff_name text,
  created_at timestamptz not null default now()
);
create index if not exists stock_moves_item on stock_moves(item_id, id desc);
create index if not exists stock_moves_ref on stock_moves(ref);
alter table stock_moves enable row level security;
drop policy if exists stock_moves_read on stock_moves;
create policy stock_moves_read on stock_moves for select using (is_staff());
grant select on stock_moves to authenticated;

-- Shoppers only see a status and, when low, the real number left. Never the full count.
create or replace view catalog_public as
  select id, price, was, hidden,
    case when qty is null then stock when qty <= 0 then 'out' when qty <= low_at then 'low' else 'in' end as stock,
    case when qty is not null and qty > 0 and qty <= low_at then qty end as left_qty
  from catalog;
revoke select on catalog from anon;
grant select on catalog_public to anon, authenticated;
drop policy if exists catalog_read on catalog;
create policy catalog_read on catalog for select using (is_staff());

-- Any staff member can log stock in or out. Every change is recorded with their name.
-- p_reason 'count' means p_amount is the new total (a physical recount); otherwise p_amount is added (negative to remove).
create or replace function staff_stock(p_item int, p_name text, p_amount int, p_reason text, p_note text) returns int
language plpgsql security definer set search_path = public as $$
declare n text; old int; newq int; d int;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  if p_reason not in ('restock','missing','damaged','correction','return','count') then raise exception 'Unknown reason'; end if;
  insert into catalog(id, name, qty) values (p_item, p_name, 0) on conflict (id) do nothing;
  select coalesce(qty, 0) into old from catalog where id = p_item for update;
  if p_reason = 'count' then newq := greatest(p_amount, 0); else newq := old + p_amount; end if;
  d := newq - old;
  update catalog set qty = newq, name = coalesce(p_name, name), updated_at = now(), updated_by = n where id = p_item;
  insert into stock_moves(item_id, item_name, delta, qty_after, reason, note, staff_id, staff_name)
  values (p_item, p_name, d, newq, p_reason, left(coalesce(p_note,''), 500), auth.uid(), n);
  return newq;
end $$;

create or replace function staff_set_low(p_item int, p_name text, p_low int) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_staff() then raise exception 'Staff only'; end if;
  insert into catalog(id, name, low_at) values (p_item, p_name, greatest(p_low,0)) on conflict (id) do update set low_at = greatest(p_low,0), name = coalesce(p_name, catalog.name);
end $$;

-- Record a delivery: takes the items out of stock, marks the order fulfilled, and logs who delivered what to whom.
create or replace function staff_deliver(p_ref text, p_items jsonb, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare n text; o record; it jsonb; old int; q int; lines text := '';
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select * into o from orders where ref = p_ref for update;
  if o is null then raise exception 'Order not found'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    q := greatest((it->>'qty')::int, 1);
    insert into catalog(id, name, qty) values ((it->>'id')::int, it->>'n', null) on conflict (id) do nothing;
    select qty into old from catalog where id = (it->>'id')::int for update;
    if old is not null then update catalog set qty = old - q, updated_at = now(), updated_by = n where id = (it->>'id')::int; end if;
    insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name)
    values ((it->>'id')::int, it->>'n', -q, case when old is null then null else old - q end, 'delivery', p_ref, o.username, left(coalesce(p_note,''),500), auth.uid(), n);
    lines := lines || E'\n• ' || (it->>'n') || ' ×' || q;
  end loop;
  update orders set delivered_by = n, delivered_at = now(), status = 'fulfilled', updated_at = now() where ref = p_ref;
  insert into messages(ref, sender, body, internal)
  values (p_ref, 'system', 'Delivered by ' || n || ' to Roblox user ' || o.username || ' on ' || to_char(now() at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM') || ' (PH time):' || lines || case when coalesce(p_note,'') <> '' then E'\nNote: ' || p_note else '' end, true);
  insert into messages(ref, sender, body, internal) values (p_ref, 'system', 'Your order has been delivered. Enjoy, and thanks for shopping with Bloxhype!', false);
end $$;

grant execute on function staff_stock, staff_set_low, staff_deliver to authenticated;
revoke execute on function staff_stock, staff_set_low, staff_deliver from anon;
select 'Stock tracker ready' as result;
