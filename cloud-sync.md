# Enable shared cloud sync

The desktop app stores inventory in SQLite on each computer. When Supabase is
configured and a user signs in, it queues local changes while offline, syncs
them when the internet returns, and refreshes shared inventory changes while
the app is open.

## This project's configuration

- Supabase dashboard: [Open the Stock Management project](https://supabase.com/dashboard/project/hhbqbprwkxilvvqdafss)
- Project URL: [https://hhbqbprwkxilvvqdafss.supabase.co](https://hhbqbprwkxilvvqdafss.supabase.co)
- Organization ID: `e43b5f3c-89d2-40a6-8c69-d949114a9b7c`

Use this Project URL and Organization ID in the Sync settings on each computer.
Get the publishable key from **Project Settings → API Keys**; do not save
secret keys or passwords in this file.
To apply schema fixes, run the complete [`supabase/schema.sql`](./supabase/schema.sql)
file again in this project's SQL Editor. It replaces the function definitions
and policies without deleting inventory data. Apply the updated schema before
using box conversions, GST bills, payment tracking, or editing records that
have already synced. The updated schema adds Buyer and Consignee, paid amounts,
payment modes, credit note/e-Way bill numbers, and sales invoice
reference/dispatch details to the movement RPC. It also grants the required
product table permissions while keeping stock changes restricted to the
movement RPC. Existing movements are treated as fully paid during the
migration; new movements start unpaid unless an amount paid is entered. The
schema stores product and line GST rates plus each party's state so movements
keep their tax details when synced. Seller name, address, GSTIN, and state are
configured separately in each device's invoice settings and are not shared
through Supabase.

If Sync reports **permission denied for table products**, apply the complete
updated schema above, then select **Sync now**. Changes waiting locally remain
queued until they sync successfully.

Products → **Stock availability** shows all products and their remaining
quantities, including out-of-stock items. Sales invoices can be printed or
saved as PDF from **All records**; purchase records retain the supplier's bill
reference but do not generate a purchase invoice.

## Add users to this workspace

The Supabase project, schema, and business organization are already set up.
Do not create another organization for this inventory.

1. In **Authentication → Users**, create an account for each person who will
   use the inventory, then copy that user's UUID.
2. Add each account to the existing organization in the SQL Editor. Replace
   `PASTE_USER_UUID_HERE` with the user's Auth UUID (without angle brackets):

   ```sql
   insert into public.organization_members (organization_id, user_id, role)
   values (
     'e43b5f3c-89d2-40a6-8c69-d949114a9b7c',
     'PASTE_USER_UUID_HERE',
     'member'
   )
   on conflict (organization_id, user_id) do nothing;
   ```

   Set the role to `owner` for the business owner; use `member` for other
   users.

## Connect each desktop app

On every computer:

1. Open **Stock Management** and select **Sync** in the top bar.
2. Enter the Supabase **Project URL**, **anon/publishable key**, and
   **Organization ID**. Find the URL and key under **Project Settings → API**.
3. Select **Save cloud settings**, then sign in with that user's email and
   password.
4. Keep the app open and connected to the internet for automatic syncing.
   Select **Sync now** to request an immediate sync.

If one computer already has inventory from an earlier app version, connect that
computer first and wait until all queued changes have synced. Configure other
computers before entering inventory on them so they download the shared
catalogue rather than creating duplicate products. Do not upload separate
existing catalogues from several computers into the same organization without
reconciling them first.

The project URL, anon/publishable key, and organization UUID must match on every
computer. The anon/publishable key is intended for client apps; **never put a
service-role or secret key in the desktop app**.

## Offline changes and conflicts

Changes made without internet are saved to local SQLite and queued for sync.
The app retries when connectivity returns. A stock-out is validated against
shared stock when it reaches Supabase. If another computer has already sold the
same stock, the conflicting movement remains saved locally and is shown under
**Sync → Changes needing review**; it is not applied to shared stock. Resolve
the stock discrepancy with your team, then retry the queued changes.

Use the same organization on all computers. Supabase authentication and row
policies restrict shared records to users added to that organization.