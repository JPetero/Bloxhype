-- Stock v2: orders take stock automatically, cancelling gives it back, and the shop shows 1 for every 5 real units.
alter table stock_moves drop constraint if exists stock_moves_reason_check;
alter table stock_moves add constraint stock_moves_reason_check check (reason in ('restock','delivery','missing','damaged','correction','return','count','order','cancel'));
alter table orders add column if not exists stock_taken boolean not null default false;

-- Shop number = real count / 5, rounded up (3 real -> 1, 6 real -> 2). Out only when the real count hits 0.
create or replace view catalog_public as
  select id, price, was, hidden,
    case when qty is null then stock when qty <= 0 then 'out' when qty <= low_at then 'low' else 'in' end as stock,
    case when qty is not null and qty > 0 then ceil(qty / 5.0)::int end as left_qty
  from catalog;
grant select on catalog_public to anon, authenticated;

create or replace function bh_take_stock() returns trigger
language plpgsql security definer set search_path = public as $$
declare it jsonb; q int; newq int;
begin
  for it in select * from jsonb_array_elements(new.items) loop
    if (it->>'id') ~ '^\d+$' then
      q := greatest(coalesce((it->>'qty')::int, 1), 1);
      update catalog set qty = qty - q, updated_at = now() where id = (it->>'id')::int and qty is not null returning qty into newq;
      if found then
        insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, staff_name)
        values ((it->>'id')::int, it->>'n', -q, newq, 'order', new.ref, new.username, 'Automatic (order placed)');
      end if;
    end if;
  end loop;
  new.stock_taken := true;
  return new;
end $$;
drop trigger if exists orders_take_stock on orders;
create trigger orders_take_stock before insert on orders for each row execute function bh_take_stock();

create or replace function bh_return_stock() returns trigger
language plpgsql security definer set search_path = public as $$
declare it jsonb; q int; newq int; back int := case when new.status = 'cancelled' then 1 else -1 end;
begin
  if new.stock_taken is not true then return new; end if;
  for it in select * from jsonb_array_elements(new.items) loop
    if (it->>'id') ~ '^\d+$' then
      q := greatest(coalesce((it->>'qty')::int, 1), 1) * back;
      update catalog set qty = qty + q, updated_at = now() where id = (it->>'id')::int and qty is not null returning qty into newq;
      if found then
        insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, staff_name)
        values ((it->>'id')::int, it->>'n', q, newq, case when back = 1 then 'cancel' else 'order' end, new.ref, new.username,
                case when back = 1 then 'Automatic (order cancelled)' else 'Automatic (order reopened)' end);
      end if;
    end if;
  end loop;
  return new;
end $$;
drop trigger if exists orders_return_stock on orders;
create trigger orders_return_stock after update of status on orders for each row
  when ((new.status = 'cancelled') <> (old.status = 'cancelled')) execute function bh_return_stock();

-- Delivery now only records who delivered what (the stock already came off when the order was placed).
create or replace function staff_deliver(p_ref text, p_items jsonb, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare n text; o record; it jsonb; q int; cur int; lines text := '';
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select * into o from orders where ref = p_ref for update;
  if o is null then raise exception 'Order not found'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    q := greatest((it->>'qty')::int, 1);
    select qty into cur from catalog where id = (it->>'id')::int;
    if o.stock_taken is not true and cur is not null then
      update catalog set qty = qty - q, updated_at = now(), updated_by = n where id = (it->>'id')::int returning qty into cur;
    end if;
    insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name)
    values ((it->>'id')::int, it->>'n', case when o.stock_taken then 0 else -q end, cur, 'delivery', p_ref, o.username, left(coalesce(p_note,''),500), auth.uid(), n);
    lines := lines || E'\n• ' || (it->>'n') || ' ×' || q;
  end loop;
  update orders set delivered_by = n, delivered_at = now(), status = 'fulfilled', stock_taken = true, updated_at = now() where ref = p_ref;
  insert into messages(ref, sender, body, internal)
  values (p_ref, 'system', 'Delivered by ' || n || ' to Roblox user ' || o.username || ' on ' || to_char(now() at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM') || ' (PH time):' || lines || case when coalesce(p_note,'') <> '' then E'\nNote: ' || p_note else '' end, true);
  insert into messages(ref, sender, body, internal) values (p_ref, 'system', 'Your order has been delivered. Enjoy, and thanks for shopping with Bloxhype!', false);
end $$;
select 'Stock v2 ready' as result;
