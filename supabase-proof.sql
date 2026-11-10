-- Delivery checklist (given / not given per item) and screenshot proof for logs.
alter table stock_moves drop constraint if exists stock_moves_reason_check;
alter table stock_moves add constraint stock_moves_reason_check check (reason in ('restock','delivery','missing','damaged','correction','return','count','order','cancel','undelivered'));
alter table stock_moves add column if not exists ordered int;

create table if not exists proofs (
  id bigserial primary key,
  ref text,
  path text not null,
  caption text,
  staff_id uuid,
  staff_name text,
  created_at timestamptz not null default now()
);
create index if not exists proofs_ref on proofs(ref, id desc);
alter table proofs enable row level security;
drop policy if exists proofs_read on proofs;
create policy proofs_read on proofs for select using (is_staff());
drop policy if exists proofs_add on proofs;
create policy proofs_add on proofs for insert with check (is_staff() and staff_id = auth.uid());
grant select, insert on proofs to authenticated;
grant usage on sequence proofs_id_seq to authenticated;

-- private bucket, staff only
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('proofs', 'proofs', false, 8388608, array['image/png','image/jpeg','image/webp','image/gif'])
on conflict (id) do nothing;
drop policy if exists proofs_up on storage.objects;
create policy proofs_up on storage.objects for insert to authenticated with check (bucket_id = 'proofs' and public.is_staff());
drop policy if exists proofs_get on storage.objects;
create policy proofs_get on storage.objects for select to authenticated using (bucket_id = 'proofs' and public.is_staff());

-- p_items: [{id, n, qty (ordered), given}]. Anything not given goes back into stock.
-- All given -> Fulfilled. Some missing -> stays Pending fulfillment with a note.
drop function if exists staff_deliver(text, jsonb, text);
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
  update orders set delivered_by = n, delivered_at = case when short then delivered_at else now() end, status = st, stock_taken = not short, updated_at = now() where ref = p_ref;
  insert into messages(ref, sender, body, internal)
  values (p_ref, 'system', case when short then 'PARTIAL delivery by ' else 'Delivered by ' end || n || ' to Roblox user ' || o.username || ' on '
          || to_char(now() at time zone 'Asia/Manila', 'Mon DD, YYYY HH12:MI AM') || ' (PH time):' || lines
          || case when coalesce(p_note,'') <> '' then E'\nNote: ' || p_note else '' end, true);
  insert into messages(ref, sender, body, internal) values (p_ref, 'system',
    case when short then 'Part of your order has been delivered. We will send the rest soon, or reach out here about it.'
         else 'Your order has been delivered. Enjoy, and thanks for shopping with Bloxhype!' end, false);
  return st;
end $$;
grant execute on function staff_deliver(text, jsonb, text) to authenticated;
revoke execute on function staff_deliver(text, jsonb, text) from anon;
select 'Proof ready' as result;
