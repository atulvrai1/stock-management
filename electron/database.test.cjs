const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  addProduct,
  getData,
  importLegacyData,
  listOutbox,
  markOutbox,
  openDatabase,
  recordMovement,
  replaceFromCloud,
  updateMovement,
} = require("./database.cjs");

function createTestDatabase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-management-test-"));
  const db = openDatabase(directory);
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return db;
}

test("persists products and stock movements across database reopen", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Engine oil",
    hsn: "27101980",
    unit: "can",
    minStock: 2,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];

  recordMovement(db, "in", {
    date: "2026-12-12",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 10, rate: 100, discount: 0 }],
  });
  recordMovement(db, "out", {
    date: "2026-12-12",
    reference: "OUT-1",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 4, rate: 150, discount: 0 }],
  });
  const databasePath = db.name;
  db.close();

  const reopened = openDatabase(path.dirname(databasePath));
  t.after(() => { if (reopened.open) reopened.close(); });
  const result = getData(reopened);
  assert.equal(result.products[0].stock, 6);
  assert.equal(result.products[0].purchaseRate, 100);
  assert.equal(result.products[0].saleRate, 150);
  assert.equal(result.movements.length, 2);
});

test("persists GST rates and party state and stores GST-inclusive movement totals", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Taxable item",
    hsn: "123456",
    unit: "pcs",
    gstRate: 12,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  const result = recordMovement(db, "in", {
    date: "2026-12-12",
    reference: "BILL-12",
    party: "Supplier",
    partyState: "Maharashtra",
    lines: [{ productId: product.id, quantity: 2, rate: 100, discount: 10, gstRate: 12 }],
  });

  assert.equal(result.movements[0].partyState, "Maharashtra");
  assert.equal(result.movements[0].lines[0].gstRate, 12);
  assert.ok(Math.abs(result.movements[0].total - 201.6) < 1e-8);
  assert.equal(result.products[0].gstRate, 12);
  assert.equal(listOutbox(db).find((item) => item.operation === "movement").payload.partyState, "Maharashtra");
});

test("stores box-entered movements in pieces without treating opening stock as a purchase rate", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Spark plug",
    hsn: "",
    unit: "pcs",
    piecesPerBox: 12,
    minStock: 0,
    purchaseRate: 5,
    saleRate: 0,
  }).products[0];

  const opening = recordMovement(db, "in", {
    date: "2026-12-01",
    reference: "OPENING STOCK",
    party: "Opening balance",
    lines: [{
      productId: product.id,
      quantity: 24,
      rate: 0,
      discount: 0,
      entryQuantity: 2,
      entryUnit: "box",
      entryRate: 0,
    }],
  });
  assert.equal(opening.products[0].stock, 24);
  assert.equal(opening.products[0].purchaseRate, 5);
  assert.deepEqual(
    {
      quantity: opening.movements[0].lines[0].quantity,
      entryQuantity: opening.movements[0].lines[0].entryQuantity,
      entryUnit: opening.movements[0].lines[0].entryUnit,
    },
    { quantity: 24, entryQuantity: 2, entryUnit: "box" },
  );

  const sale = recordMovement(db, "out", {
    date: "2026-12-02",
    reference: "SALE-1",
    party: "Customer",
    lines: [{
      productId: product.id,
      quantity: 12,
      rate: 10,
      discount: 0,
      entryQuantity: 1,
      entryUnit: "box",
      entryRate: 120,
    }],
  });
  assert.equal(sale.products[0].stock, 12);
  assert.equal(sale.products[0].saleRate, 10);
  assert.equal(sale.movements[0].total, 120);
});

test("requires a whole-piece product unit for box conversion", (t) => {
  const db = createTestDatabase(t);
  assert.throws(() => addProduct(db, {
    name: "Oil",
    hsn: "",
    unit: "litre",
    piecesPerBox: 6,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }), /Set the stock unit to pieces/);
  assert.throws(() => addProduct(db, {
    name: "Filter",
    hsn: "",
    unit: "pcs",
    piecesPerBox: 2.5,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }), /whole number/);
});

test("migrates existing SQLite tables with no packaging or entered-unit columns", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-management-migration-"));
  const legacyDb = new Database(path.join(directory, "stock-management.sqlite"));
  legacyDb.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, hsn TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL, stock REAL NOT NULL DEFAULT 0, min_stock REAL NOT NULL DEFAULT 0,
      purchase_rate REAL NOT NULL DEFAULT 0, sale_rate REAL NOT NULL DEFAULT 0,
      sync_status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE movements (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, date TEXT NOT NULL,
      reference TEXT NOT NULL DEFAULT '', party TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL, sync_status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE movement_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity REAL NOT NULL, rate REAL NOT NULL, discount REAL NOT NULL DEFAULT 0
    );
    INSERT INTO products(id, name, unit, stock) VALUES ('p1', 'Legacy part', 'pcs', 3);
    INSERT INTO movements(id, type, date, total) VALUES ('m1', 'in', '2026-12-01', 15);
    INSERT INTO movement_lines(movement_id, product_id, quantity, rate)
      VALUES ('m1', 'p1', 3, 5);
  `);
  legacyDb.close();

  const db = openDatabase(directory);
  t.after(() => {
    if (db.open) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const result = getData(db);
  assert.equal(result.products[0].piecesPerBox, null);
  assert.deepEqual(result.movements[0].lines[0], {
    productId: "p1",
    quantity: 3,
    rate: 5,
    discount: 0,
    gstRate: 0,
  });
  assert.equal(result.movements[0].partyState, "");
});

test("rejects an oversell without recording a partial movement", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Filter",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  recordMovement(db, "in", {
    date: "2026-12-12",
    reference: "",
    party: "",
    lines: [{ productId: product.id, quantity: 2, rate: 15, discount: 0 }],
  });

  const movementCount = getData(db).movements.length;
  assert.throws(() => recordMovement(db, "out", {
    date: "2026-12-12",
    reference: "",
    party: "",
    lines: [{ productId: product.id, quantity: 3, rate: 20, discount: 0 }],
  }), /Not enough Filter in stock/);
  assert.equal(getData(db).products[0].stock, 2);
  assert.equal(getData(db).movements.length, movementCount);
});

test("editing a movement updates its record, stock, and queued sync payload", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Oil",
    hsn: "",
    unit: "can",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  const purchase = {
    date: "2026-12-10",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 10, rate: 10, discount: 0 }],
  };
  recordMovement(db, "in", purchase);
  const sale = recordMovement(db, "out", {
    date: "2026-12-11",
    reference: "OUT-1",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 4, rate: 15, discount: 0 }],
  }).movements[0];

  const edited = updateMovement(db, sale.id, {
    date: "2026-12-12",
    reference: "OUT-1-CORRECTED",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 5, rate: 16, discount: 0 }],
  });
  const updatedSale = edited.movements.find((movement) => movement.id === sale.id);
  assert.equal(edited.products[0].stock, 5);
  assert.equal(updatedSale.date, "2026-12-12");
  assert.equal(updatedSale.reference, "OUT-1-CORRECTED");
  assert.equal(updatedSale.total, 80);
  const saleQueueItem = listOutbox(db).find((item) => item.entityId === sale.id);
  assert.equal(saleQueueItem.payload.replaceExisting, true);
  assert.equal(saleQueueItem.payload.lines[0].quantity, 5);
});

test("rejects an edit that would make stock negative without changing the saved movement", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Filter",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  const movement = recordMovement(db, "in", {
    date: "2026-12-12",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 5, rate: 10, discount: 0 }],
  }).movements[0];
  recordMovement(db, "out", {
    date: "2026-12-12",
    reference: "OUT-1",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 4, rate: 15, discount: 0 }],
  });

  assert.throws(() => updateMovement(db, movement.id, {
    date: "2026-12-12",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 3, rate: 10, discount: 0 }],
  }), /Not enough Filter in stock/);
  assert.equal(getData(db).products[0].stock, 1);
  assert.equal(getData(db).movements.find((entry) => entry.id === movement.id).lines[0].quantity, 5);
});

test("reapplies queued edits over the previous cloud movement snapshot", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Oil",
    hsn: "",
    unit: "can",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  markOutbox(db, listOutbox(db)[0].id, "synced");
  const original = recordMovement(db, "in", {
    date: "2026-12-10",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 10, rate: 10, discount: 0 }],
  }).movements[0];
  markOutbox(db, listOutbox(db)[0].id, "synced");
  updateMovement(db, original.id, {
    date: "2026-12-11",
    reference: "IN-CORRECTED",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 8, rate: 10, discount: 0 }],
  });

  const merged = replaceFromCloud(db, {
    products: [{ ...product, stock: 10, purchaseRate: 10, syncStatus: "synced" }],
    movements: [{ ...original, syncStatus: "synced" }],
  });
  assert.equal(merged.products[0].stock, 8);
  assert.equal(merged.movements[0].reference, "IN-CORRECTED");
  assert.equal(merged.movements[0].syncStatus, "pending");
  assert.equal(listOutbox(db)[0].status, "pending");
});

test("marks offline sales as conflicts when cloud stock is no longer sufficient", (t) => {
  const db = createTestDatabase(t);
  const product = addProduct(db, {
    name: "Oil",
    hsn: "",
    unit: "can",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }).products[0];
  const productOutbox = listOutbox(db)[0];
  markOutbox(db, productOutbox.id, "synced");
  recordMovement(db, "in", {
    date: "2026-12-12",
    reference: "IN",
    party: "",
    lines: [{ productId: product.id, quantity: 10, rate: 10, discount: 0 }],
  });
  const inboundOutbox = listOutbox(db)[0];
  markOutbox(db, inboundOutbox.id, "synced");
  recordMovement(db, "out", {
    date: "2026-12-12",
    reference: "OFFLINE-OUT",
    party: "",
    lines: [{ productId: product.id, quantity: 4, rate: 15, discount: 0 }],
  });

  const merged = replaceFromCloud(db, {
    products: [{
      ...product,
      stock: 3,
      purchaseRate: 10,
      saleRate: 12,
      syncStatus: "synced",
    }],
    movements: [],
  });

  assert.equal(merged.products[0].stock, 3);
  assert.equal(merged.movements[0].syncStatus, "conflict");
  assert.match(listOutbox(db, true)[0].error, /Only 3 can of Oil are available/);

  const recovered = replaceFromCloud(db, {
    products: [{
      ...product,
      stock: 10,
      purchaseRate: 10,
      saleRate: 12,
      syncStatus: "synced",
    }],
    movements: [],
  });
  assert.equal(recovered.products[0].stock, 6);
  assert.equal(recovered.movements[0].syncStatus, "pending");
  assert.equal(listOutbox(db)[0].status, "pending");
});

test("migrates existing local records to new SQLite identifiers", (t) => {
  const db = createTestDatabase(t);
  const result = importLegacyData(db, {
    products: [{
      id: "old-product-id",
      name: "Legacy item",
      hsn: "",
      unit: "pcs",
      stock: 2,
      minStock: 0,
      purchaseRate: 5,
      saleRate: 6,
    }],
    movements: [
      {
        id: "old-in-id",
        type: "in",
        date: "2026-12-11",
        reference: "IN",
        party: "",
        total: 25,
        lines: [{ productId: "old-product-id", quantity: 5, rate: 5, discount: 0 }],
      },
      {
        id: "old-out-id",
        type: "out",
        date: "2026-12-12",
        reference: "OUT",
        party: "",
        total: 18,
        lines: [{ productId: "old-product-id", quantity: 3, rate: 6, discount: 0 }],
      },
    ],
  });

  assert.notEqual(result.products[0].id, "old-product-id");
  assert.equal(result.products[0].stock, 2);
  assert.equal(result.movements.length, 2);
  assert.equal(listOutbox(db).length, 3);
});
