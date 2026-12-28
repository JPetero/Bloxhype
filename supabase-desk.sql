-- Staff desk upgrade: pictures in the chat, and delivery counted per item (so partial deliveries add up correctly).

-- 1) chat pictures: public bucket with unguessable file names; only staff can upload
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('chat', 'chat', true, 8388608, array['image/png','image/jpeg','image/webp','image/gif'])
on conflict (id) do update set public = true;
drop policy if exists chat_up on storage.objects;
create policy chat_up on storage.objects for insert to authenticated with check (bucket_id = 'chat' and public.is_staff());

-- 2) how many of each order line were given so far, e.g. {"0": 1, "1": 2}
alter table orders add column if not exists given jsonb not null default '{}'::jsonb;

-- p_items: [{k: line index, id, n, qty, give: how many given in THIS trade}]
create or replace function staff_deliver(p_ref text, p_items jsonb, p_note text) returns text language plpgsql security definer set search_path = public as $$
declare n text; o orders; it jsonb; k text; q int; prev int; g int; tot int; cur int; short boolean := false; gv jsonb; lines text := ''; st text;
begin
  select name into n from staff where id = auth.uid();
  if n is null then raise exception 'Staff only'; end if;
  select * into o from orders where ref = p_ref for update;
  if o is null then raise exception 'Order not found'; end if;
  gv := coalesce(o.given, '{}'::jsonb);
  for it in select * from jsonb_array_elements(p_items) loop
    k := coalesce(it->>'k', '0');
    q := greatest(coalesce((it->>'qty')::int, 1), 0);
    prev := least(coalesce((gv->>k)::int, 0), q);
    g := least(greatest(coalesce((it->>'give')::int, coalesce((it->>'given')::int, q) - prev), 0), q - prev);
    tot := prev + g;
    gv := jsonb_set(gv, array[k], to_jsonb(tot));
    if tot < q then short := true; end if;
    cur := null;
    if (it->>'id') ~ '^\d+$' then
      select qty into cur from catalog where id = (it->>'id')::int for update;
      if cur is not null then
        if o.stock_taken then
          if q - tot > 0 then update catalog set qty = qty + (q - tot), updated_at = now(), updated_by = n where id = (it->>'id')::int returning qty into cur; end if;
        elsif g > 0 then
          update catalog set qty = qty - g, updated_at = now(), updated_by = n where id = (it->>'id')::int returning qty into cur;
        end if;
      end if;
      if g > 0 then
        insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name, ordered)
        values ((it->>'id')::int, it->>'n', case when o.stock_taken then 0 else -g end, cur, 'delivery', p_ref, o.username,
                'Gave ' || g || ' (' || tot || ' of ' || q || ' so far)' || case when coalesce(p_note,'') <> '' then '. ' || left(p_note,480) else '' end, auth.uid(), n, q);
      end if;
      if q - tot > 0 and o.stock_taken then
        insert into stock_moves(item_id, item_name, delta, qty_after, reason, ref, customer, note, staff_id, staff_name, ordered)
        values ((it->>'id')::int, it->>'n', q - tot, cur, 'undelivered', p_ref, o.username, 'Not given yet, back in stock', auth.uid(), n, q);
      end if;
    end if;
    lines := lines || E'\n• ' || (it->>'n') || ': gave ' || g || ' now, ' || tot || ' of ' || q || ' in total'
             || case when tot < q then ' (' || (q - tot) || ' STILL OWED)' else ' ✓' end;
  end loop;
  st := case when short then 'pending_fulfillment' else 'fulfilled' end;
  -- customer message BEFORE the status change, so the automatic status notice doesn't double up
  insert into messages(ref, sender, body, internal) values (p_ref, 'system',
    case when short then 'Part of your order has been delivered. We''ll send the rest soon. You can reply here about it.'
         else 'Your order is complete and delivered. This chat is now closed. Thanks for shopping with Bloxhype!' end, false);
  update orders set given = gv, delivered_by = n, delivered_at = case when short then delivered_at else now() end, status = st,
         stock_taken = not short, updated_at = now() where ref = p_ref;
  insert into messages(ref, sender, body, internal)
  values (p_ref, 'system', case when short then 'PARTIAL delivery by ' else 'Delivered by ' end || n || ' to Roblox user ' || o.username || ' on '
          || to_char(now() at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM') || ' (PH time):' || lines
          || case when coalesce(p_note,'') <> '' then E'\nNote: ' || p_note else '' end, true);
  return st;
end $$;
grant execute on function staff_deliver(text, jsonb, text) to authenticated;
revoke execute on function staff_deliver(text, jsonb, text) from anon;
select 'Desk upgrade ready' as result;
