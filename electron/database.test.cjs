const assert = require("node:assert/strict");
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
