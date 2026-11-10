-- Chat v2: role labels, automatic customer updates on every queue change, chats close after
-- fulfilled/cancelled, and handing an order to another staff member with a logged note.

create or replace function bh_status_label(s text) returns text language sql immutable as $$
  select case s when 'new' then 'New' when 'pending_payment' then 'Awaiting verification'
    when 'pending_fulfillment' then 'Pending fulfillment' when 'out_of_stock' then 'Out of stock'
    when 'for_admin' then 'For admin' when 'for_refund' then 'For refund' when 'fulfilled' then 'Fulfilled'
    when 'cancelled' then 'Cancelled' else s end
$$;

create or replace function customer_thread(p_ref text, p_user text) returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from orders where ref = p_ref and lower(username) = lower(trim(p_user))) then raise exception 'Order not found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'sender',m.sender,'staff_name',m.staff_name,
            'role', s.role, 'body',m.body,'created_at',m.created_at) order by m.id), '[]')
          from messages m left join staff s on s.id = m.staff_id where m.ref = p_ref and not m.internal);
end $$;

create or replace function customer_send(p_ref text, p_user text, p_body text) returns void language plpgsql security definer set search_path = public as $$
declare st text;
begin
  select status into st from orders where ref = p_ref and lower(username) = lower(trim(p_user));
  if st is null then raise exception 'Order not found'; end if;
  if st in ('fulfilled','cancelled') then raise exception 'This conversation is closed. Need more help? Place a new order or contact us.'; end if;
  if length(trim(p_body)) = 0 then return; end if;
  insert into messages(ref, sender, body) values (p_ref, 'customer', left(trim(p_body), 2000));
  update orders set updated_at = now(), unread = true where ref = p_ref;
end $$;

-- automatic customer-facing message whenever an order changes queue
create or replace function bh_status_notice() returns trigger language plpgsql security definer set search_path = public as $$
declare t text;
begin
  -- a function that already wrote its own customer message in this same transaction wins
  if exists(select 1 from messages where ref = new.ref and sender = 'system' and not internal and created_at = now()) then return new; end if;
  t := case new.status
    when 'pending_payment' then 'We''re verifying your payment. We''ll update you here shortly.'
    when 'pending_fulfillment' then 'Your payment is confirmed. A staff member will message you here to set up your trade.'
    when 'out_of_stock' then 'Sorry, an item in your order is out of stock right now. A staff member will message you about waiting, swapping, or a refund.'
    when 'for_admin' then 'Your order is being reviewed by our team. We''ll update you here soon.'
    when 'for_refund' then 'Your refund is being processed. We''ll confirm here once it has been sent.'
    when 'fulfilled' then 'Your order is complete and delivered. This chat is now closed. Thanks for shopping with Bloxhype!'
    when 'cancelled' then 'This order has been cancelled and this chat is now closed. If this was a mistake, please place a new order.'
    when 'new' then 'Your order has been reopened. A staff member will reply here soon.'
  end;
  if t is not null then insert into messages(ref, sender, body) values (new.ref, 'system', t); end if;
  return new;
end $$;
drop trigger if exists orders_status_notice on orders;
create trigger orders_status_notice after update of status on orders for each row
  when (new.status is distinct from old.status) execute function bh_status_notice();

-- status/assignment changes with an optional note, all logged as staff-only notes
drop function if exists staff_update(text, text, text);
create or replace function staff_update(p_ref text, p_status text, p_assigned text, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
declare n text; old text; olda uuid; who text; note text := nullif(trim(coalesce(p_note,'')), '');
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select status, assigned into old, olda from orders where ref = p_ref;
  if old is null then raise exception 'Order not found'; end if;
  if p_status is not null and p_status <> old then
    update orders set status = p_status where ref = p_ref;
    insert into messages(ref, sender, body, internal) values (p_ref, 'system',
      n || ' moved this from "' || bh_status_label(old) || '" to "' || bh_status_label(p_status) || '"' || coalesce(E'\nNote: ' || note, ''), true);
  end if;
  if p_assigned is not null and nullif(p_assigned,'')::uuid is distinct from olda then
    update orders set assigned = nullif(p_assigned,'')::uuid where ref = p_ref;
    select name into who from staff where id = nullif(p_assigned,'')::uuid;
    insert into messages(ref, sender, body, internal) values (p_ref, 'system',
      case when who is null then n || ' unassigned this order'
           when nullif(p_assigned,'')::uuid = auth.uid() then n || ' took this order'
           else n || ' assigned this order to ' || who end || coalesce(E'\nReason: ' || note, ''), true);
  end if;
  update orders set updated_at = now() where ref = p_ref;
end $$;
revoke all on function staff_update(text, text, text, text) from anon;
grant execute on function staff_update(text, text, text, text) to authenticated;

-- delivery writes its customer message BEFORE changing status, so the automatic notice doesn't double up
create or replace function staff_deliver(p_ref text, p_items jsonb, p_note text) returns text
language plpgsql security definer set search_path = public as $$
declare n text; o record; it jsonb; q int; g int; cur int; lines text := ''; short boolean := false; st text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select * into o from orders where ref = p_ref for update;
  if o is null then raise exception 'Order not found'; end if;
  for it in select * from jsonb_array_elements(p_items) loop
    q := greatest(coalesce((it->>'qty')::int, 1), 0);
    g := least(greatest(coalesce((it->>'given')::int, q), 0), q);
    if g < q then short := true; end if;
    if (it->>'id') ~ '^\d+$' then
      select qty into cur from catalog where id = (it->>'id')::int for update;
      if cur is not null then
        if o.stock_taken then
          if q - g > 0 then update catalog set qty = qty + (q - g), updated_at = now(), updated_by = n where id = (it->>'id')::int returning qty into cur; end if;
        else
          update catalog set qty = qty - g, updated_at = now(), updated_by = n where id = (it->>'id')::int returning qty into cur;
        end if;
      end if;
      insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name, ordered)
      values ((it->>'id')::int, it->>'n', case when o.stock_taken then 0 else -g end, cur, 'delivery', p_ref, o.username,
              'Gave ' || g || ' of ' || q || case when coalesce(p_note,'') <> '' then '. ' || left(p_note,480) else '' end, auth.uid(), n, q);
      if q - g > 0 and o.stock_taken then
        insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name, ordered)
        values ((it->>'id')::int, it->>'n', q - g, cur, 'undelivered', p_ref, o.username, 'Not given, back in stock', auth.uid(), n, q);
      end if;
    end if;
    lines := lines || E'\n• ' || (it->>'n') || ': gave ' || g || ' of ' || q || case when g < q then ' (NOT GIVEN: ' || (q - g) || ')' else ' ✓' end;
  end loop;
  st := case when short then 'pending_fulfillment' else 'fulfilled' end;
  insert into messages(ref, sender, body, internal)
  values (p_ref, 'system', case when short then 'PARTIAL delivery by ' else 'Delivered by ' end || n || ' to Roblox user ' || o.username || ' on '
          || to_char(now() at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM') || ' (PH time):' || lines
          || case when coalesce(p_note,'') <> '' then E'\nNote: ' || p_note else '' end, true);
  insert into messages(ref, sender, body, internal) values (p_ref, 'system',
    case when short then 'Part of your order has been delivered. We''ll send the rest soon. You can reply here about it.'
         else 'Your order is complete and delivered. This chat is now closed. Thanks for shopping with Bloxhype!' end, false);
  update orders set delivered_by = n, delivered_at = case when short then delivered_at else now() end, status = st, stock_taken = not short, updated_at = now() where ref = p_ref;
  return st;
end $$;
select 'Chat v2 ready' as result;
