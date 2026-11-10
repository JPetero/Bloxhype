# Bloxhype order system

## Pages
- **Shop checkout** (`index.html#/checkout`): the customer places an order and gets an order number plus an "Open my order & chat" button.
- **My order** (`orders.html`): customers type their Roblox username (required) plus their order number *or* email, see their order status, and chat with staff. Also linked as "Track my order" in the footer.
- **Staff desk** (`staff.html`): staff sign in, see queues (All open, Assigned to me, Unassigned, and one per status), reply to customers, leave private staff notes, assign orders, and move them between:
  New · Awaiting payment · Pending fulfillment · Out of stock · For admin · For refund · Fulfilled · Cancelled.
  Customers see friendlier wording (for example "For admin" shows as "Being reviewed").

## Demo mode (now)
`config.js` is blank, so everything is stored only in the browser you use. Good for trying it; **not** for real customers (you would never see their orders).

Demo staff accounts (demo only, delete once live):
- Admin: `admin@bloxhype.test` / `demo1234`
- Agent: `agent@bloxhype.test` / `demo1234`

## Going live (about 15 minutes, free)
1. Create a free account and project at https://supabase.com.
2. In the project: **SQL Editor → New query**, paste all of `supabase-setup.sql`, click **Run**.
3. **Project Settings → API**: copy the *Project URL* and the *anon public* key into `config.js`.
4. **Authentication → Sign In / Providers → Email**: turn off "Allow new users to sign up" (so only you can create staff).
5. Add each staff member:
   - **Authentication → Users → Add user** (email + password, tick auto-confirm).
   - Copy their user ID, then **Table Editor → staff → Insert row**: `id` = that ID, `name` = their display name, `role` = `admin` or `agent`.
6. Redeploy the folder to Netlify.

## Notes
- Item prices are sent from the customer's browser. Staff should check the total against the shop before taking payment.
- Anyone who knows a customer's username plus their order number or email can open that chat, so tell customers to keep their order number private.
- Chats refresh every 5 seconds.

## Prices and stock (admins)
In the staff desk, admins click the **tag icon** (Catalog) at the top. Change a price, set a crossed-out "Was" price, mark an item **In stock / Almost gone / Sold out**, or hide it, then **Save changes**. The shop picks it up on next page load. Sold-out items cannot be added to the bag.

**Sales:** in the Catalog, search or filter the items, type a % in "% off", and click **Apply sale to shown**. The shop shows the old price slashed through in red plus a "Save X%" tag. **Remove sale from shown** puts prices back.

## Stock tracker (all staff)
Click the **box icon** at the top of the staff desk (`supabase-stock.sql` must have been run once).
- **Inventory:** each item's real count, its "Low at" alert number, and status (In stock, Running low, Out, Not counted). Use **+ Restock**, **− Missing / stolen**, **− Damaged / lost**, **± Correction**, or **= Recount** (type the total you actually have). Missing and damaged need a note.
- **Activity log:** every change with who did it, when, why, and the order and customer for deliveries. Filter it, or **Export CSV**. The top tiles show what was delivered and what went missing in the last 30 days; if "missing" keeps growing, recount and check the log by staff name.
- **Shop:** shows 1 for every 5 real units, rounded up (3 real = 1, 10 real = 2). It shows Sold out only when the real count reaches 0.
- **Automatic:** a placed order takes its items off the count right away; cancelling the order puts them back. Run `supabase-stock2.sql` once for this.

## Deliveries and chargebacks
In an order, click **Log delivery**. For each item, type how many you actually **gave** (or use All given / None given), add a note, and drop in trade screenshots (click, drag, or Ctrl+V). If everything was given the order becomes Fulfilled; if anything is short it stays Pending fulfillment, the missing units go back into stock, and you log the rest later.
**Screenshots:** every order has a Screenshots section, and the Stock tracker has a Screenshots tab listing all of them. They are private to staff and appear in the Dispute record. The order is marked Fulfilled (stock already came off when it was placed), and a staff-only note records who delivered what to which Roblox user and when.
**Dispute record** opens one printable page with the order, customer details, delivery record and the full chat with timestamps. Save it as a PDF and send it with any chargeback response.
