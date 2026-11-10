-- Location-locked currency. The shopper's country comes from their connection (Cloudflare cf-ipcountry),
-- which the browser cannot change. Checkout is charged in that country's currency if it is on the
-- approved list; every other country pays in USD. Shoppers can still VIEW prices in any currency.
alter table orders add column if not exists ip_country text;
alter table orders add column if not exists ip_addr text;
alter table orders add column if not exists shown_currency text;
alter table orders add column if not exists geo_flag text;

create or replace function bh_country_currency(cc text) returns text language sql immutable as $$
  select case upper(coalesce(cc,''))
    when 'PH' then 'PHP' when 'GB' then 'GBP' when 'US' then 'USD' when 'CA' then 'CAD' when 'AU' then 'AUD'
    when 'NZ' then 'NZD' when 'SG' then 'SGD' when 'HK' then 'HKD' when 'JP' then 'JPY' when 'KR' then 'KRW'
    when 'MY' then 'MYR' when 'AE' then 'AED' when 'SA' then 'SAR' when 'CH' then 'CHF' when 'SE' then 'SEK'
    when 'NO' then 'NOK' when 'DK' then 'DKK' when 'PL' then 'PLN' when 'CZ' then 'CZK' when 'IL' then 'ILS'
    when 'QA' then 'QAR' when 'KW' then 'KWD'
    when 'IE' then 'EUR' when 'DE' then 'EUR' when 'FR' then 'EUR' when 'ES' then 'EUR' when 'IT' then 'EUR'
    when 'NL' then 'EUR' when 'BE' then 'EUR' when 'AT' then 'EUR' when 'PT' then 'EUR' when 'FI' then 'EUR'
    when 'GR' then 'EUR' when 'LU' then 'EUR' when 'SK' then 'EUR' when 'SI' then 'EUR' when 'EE' then 'EUR'
    when 'LV' then 'EUR' when 'LT' then 'EUR' when 'MT' then 'EUR' when 'CY' then 'EUR' when 'HR' then 'EUR'
    else 'USD' end
$$;

create or replace function bh_geo() returns jsonb language sql stable security definer set search_path = public as $$
  with h as (select upper(coalesce(current_setting('request.headers', true)::json->>'cf-ipcountry', '')) c)
  select jsonb_build_object('country', c, 'currency', bh_country_currency(c)) from h
$$;
grant execute on function bh_geo() to anon, authenticated;

create or replace function place_order(p jsonb) returns text language plpgsql security definer set search_path = public as $$
declare r text; shown text; cur text; rate numeric; h json; cc text; ip text; flag text;
begin
  if coalesce(p->>'username','') !~ '^[A-Za-z0-9_]{3,20}$' then raise exception 'Invalid Roblox username'; end if;
  if coalesce(p->>'email','') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Invalid email'; end if;
  if jsonb_typeof(p->'items') <> 'array' or jsonb_array_length(p->'items') = 0 then raise exception 'Empty order'; end if;
  h := coalesce(current_setting('request.headers', true)::json, '{}'::json);
  cc := upper(coalesce(h->>'cf-ipcountry', ''));
  ip := left(coalesce(h->>'cf-connecting-ip', split_part(h->>'x-forwarded-for', ',', 1), ''), 64);
  shown := upper(coalesce(p->>'shown', p->>'currency', 'USD')); if shown !~ '^[A-Z]{3}$' then shown := 'USD'; end if;
  -- staff-created orders (signed in) keep what staff chose; shoppers are locked to their location
  if auth.uid() is not null and exists(select 1 from staff where id = auth.uid()) then cur := upper(coalesce(p->>'currency','USD'));
  else cur := bh_country_currency(cc); end if;
  rate := case when upper(coalesce(p->>'currency','')) = cur then nullif(p->>'fx','')::numeric end;
  if cur = 'USD' then rate := 1; end if;
  if rate is null or rate <= 0 or rate > 100000 then rate := 1; cur := 'USD'; end if;
  if cc in ('T1','XX','') then flag := 'Location hidden (Tor/VPN or unknown). Check payment country.';
  elsif shown <> cur then flag := 'Shopper viewed ' || shown || ' but is located in ' || cc || ' (charged ' || cur || ').';
  end if;
  r := 'BH-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
  insert into orders(ref, username, email, discord, items, subtotal, discount, code, total, currency, fx, ip_country, ip_addr, shown_currency, geo_flag)
  values (r, p->>'username', lower(p->>'email'), left(coalesce(p->>'discord',''),40), p->'items',
          (p->>'subtotal')::numeric, (p->>'discount')::numeric, left(coalesce(p->>'code',''),20), (p->>'total')::numeric,
          cur, rate, nullif(cc,''), nullif(ip,''), shown, flag);
  insert into messages(ref, sender, body) values (r, 'system', 'Order placed. A staff member will reply here soon.');
  if flag is not null then insert into messages(ref, sender, body, internal) values (r, 'system', '⚠ ' || flag, true); end if;
  return r;
end $$;
select 'Geo currency ready' as result;
