# Sending Bloxhype orders to Shopify

Once this is set up:
- Every order (from the website **and** from "+ Order" in the staff desk) appears in Shopify automatically.
- Each Shopify order is tagged **Bloxhype**, **Roblox: <username>**, and its current status, for example **Cancelled** or **For admin**.
- When staff change a status in the staff desk, the tag in Shopify changes to match within a few seconds.
- The staff desk shows the Shopify order number with a link, and a **Retry** button if sending fails.
- Customers get no emails from Shopify (receipts are switched off).

In Shopify, filter **Orders** by tag (for example `Cancelled` or `For admin`) to see each pile.

---

## Part 1 — Shopify store
1. Create your store at https://www.shopify.com (a trial is fine to start).
2. Note your store's **myshopify address**: Shopify admin → **Settings** → **Domains**. It looks like `bloxhype-2.myshopify.com`.
3. Note your **store handle**: the part after `/store/` in your admin address `https://admin.shopify.com/store/<handle>/...`.

## Part 2 — Shopify app (gives Supabase permission to create orders)
1. Go to https://dev.shopify.com (Shopify Dev Dashboard) and sign in with the same account.
2. **Create app** → **Start from Dev Dashboard** → name it `Bloxhype Sync`.
3. In the new version: **Access scopes** → add `write_orders`, `read_orders`, `write_customers`, `read_customers`. Leave the app URL as is. **Release** the version.
4. **Home → Install app** → pick your store → **Install**.
5. **Settings**: copy the **Client ID** and **Client secret**. Keep the secret private (do not paste it in chat).

(If your Shopify admin instead offers **Settings → Apps → Develop apps** and gives you an Admin API token starting `shpat_`, you can use that token instead of the Client ID/secret.)

## Part 3 — Supabase function
1. Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly `shopify-sync`.
3. Delete the sample code and paste all of `supabase/functions/shopify-sync/index.ts`. Click **Deploy**.
4. Open the function's **Details / Settings** and turn **OFF** "Verify JWT" (the database calls it with its own secret instead). Save.
5. **Edge Functions → Secrets** → add:
   | Name | Value |
   |---|---|
   | `SHOPIFY_SHOP` | your myshopify address, e.g. `bloxhype-2.myshopify.com` |
   | `SHOPIFY_CLIENT_ID` | from Part 2 |
   | `SHOPIFY_CLIENT_SECRET` | from Part 2 |
      (Using an `shpat_` token instead? Add `SHOPIFY_ADMIN_TOKEN` and skip the two client values.)
   You will add one more secret, `BH_HOOK_SECRET`, in Part 4.

## Part 4 — Connect the database
1. Supabase → **SQL Editor → New query**, paste all of `supabase-shopify.sql`, **Run**.
   The result shows one value, `bh_hook_secret`. Copy it into **Edge Functions → Secrets** as `BH_HOOK_SECRET`.
2. To send orders that already exist, run:
   `select shopify_push(ref) from orders where shopify_id is null or shopify_id = 'error';`

## Part 5 — Link from the staff desk
Send Claude your store handle (Part 1, step 3) so the staff desk can link straight to each Shopify order.

## If something fails
Open the order in the staff desk: the Shopify section shows the error message. Fix the cause, then click **Retry**. Supabase → Edge Functions → shopify-sync → **Logs** also shows each attempt.
