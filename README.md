# Stock Management

A stock-management app for desktop and mobile. The desktop app saves data in
SQLite; the mobile app and browser PWA save data in IndexedDB. Optional
Supabase sync shares inventory between devices and queues offline changes
locally.

For Ubuntu installation steps, see [install.md](./install.md).
For multi-computer cloud sync setup, see [cloud-sync.md](./cloud-sync.md).
For Android and iPhone installation, see [mobile-install.md](./mobile-install.md).

## Run in development

```sh
npm install
npm run dev
```

## Build

```sh
npm run build
npm run desktop:package
```

The web/PWA build is written to `dist/`; publish its contents to an HTTPS
static host for browser-based phone installation. For a native Android
installer, run `npm run mobile:android:debug`; it produces
`release/Stock Management-Android-debug.apk` and requires the Android SDK. The
native iOS project is in `ios/` and must be signed and built on macOS with
Xcode. Android and iPhone require separate packages. The desktop package is
written to `release/`; build on each target operating system to produce that
platform's installer.

## Workflow

1. Add products with a name, optional HSN/SAC, unit, and low-stock alert level.
2. Record a **Purchase** from a supplier. Enter the bill number, products,
   quantities, and price per unit; the purchase total is calculated and stock
   is added.
3. Record a **Sale** to a customer. Enter the products, quantities, and price;
   the sale total is calculated and stock is deducted. The app prevents selling
   more than is available.
4. Check today's purchase and sales totals on the dashboard. Use **All records**
   to search past entries by bill number, supplier, customer, or product.

Rates and optional line discounts are entered manually. The app does not extract
data from invoice images or PDFs and does not generate GST invoices.
