-- Bloxhype → Shopify sync. Run this in Supabase SQL Editor AFTER deploying the shopify-sync function.
-- Every new order, and every status change made in the staff desk, is sent to Shopify automatically.

create extension if not exists pg_net with schema extensions;

alter table orders add column if not exists shopify_id text;
alter table orders add column if not exists shopify_name text;
alter table orders add column if not exists shopify_error text;

-- A private key shared with the shopify-sync function, generated here and kept in Supabase Vault.
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'bh_hook_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'bh_hook_secret');
  end if;
end $$;

create or replace function shopify_push(p_ref text) returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  perform net.http_post(
    url := 'https://dlsqhkenhbzkttfkxbcp.supabase.co/functions/v1/shopify-sync',
    body := jsonb_build_object('ref', p_ref),
    headers := jsonb_build_object('Content-Type','application/json','x-bh-secret',(select decrypted_secret from vault.decrypted_secrets where name = 'bh_hook_secret')),
    timeout_milliseconds := 20000
  );
end $$;
revoke all on function shopify_push from public, anon, authenticated;

create or replace function orders_to_shopify() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform shopify_push(new.ref);
  return new;
end $$;

drop trigger if exists orders_shopify on orders;
create trigger orders_shopify after insert or update of status on orders
  for each row execute function orders_to_shopify();

-- "Retry Shopify sync" button in the staff desk
create or replace function staff_shopify_retry(p_ref text) returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_staff() then raise exception 'Staff only'; end if;
  update orders set shopify_error = null where ref = p_ref;
  perform shopify_push(p_ref);
end $$;
grant execute on function staff_shopify_retry to authenticated;

-- Send every order that is not in Shopify yet (run once after setup, or any time)
-- select shopify_push(ref) from orders where shopify_id is null or shopify_id = 'error';

-- LAST STEP: this shows the key to copy into Edge Functions → Secrets as BH_HOOK_SECRET.
select decrypted_secret as bh_hook_secret from vault.decrypted_secrets where name = 'bh_hook_secret';
