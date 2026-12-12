import assert from "node:assert/strict";
import { test } from "node:test";
import "fake-indexeddb/auto";

import { createWebStockApi } from "./webDatabase.ts";

test("persists browser inventory and rejects stock-out beyond available quantity", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Test item",
    hsn: "",
    unit: "pcs",
    minStock: 2,
    purchaseRate: 10,
    saleRate: 15,
  })).products.find((item) => item.name === "Test item");

  await api.recordMovement("in", {
    date: "2025-01-01",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 12, rate: 10, discount: 0 }],
  });

  const afterStockOut = await api.recordMovement("out", {
    date: "2025-01-02",
    reference: "OUT-1",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 3, rate: 15, discount: 0 }],
  });

  assert.equal(afterStockOut.products[0].stock, 9);
  assert.equal(afterStockOut.movements.length, 2);
  assert.equal((await api.listOutbox()).length, 3);

  const purchase = afterStockOut.movements.find((movement) => movement.type === "in");
  const edited = await api.updateMovement(purchase.id, {
    date: "2025-01-03",
    reference: "IN-CORRECTED",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 11, rate: 10, discount: 0 }],
  });
  assert.equal(edited.products[0].stock, 8);
  assert.equal(edited.movements.find((movement) => movement.id === purchase.id).date, "2025-01-03");
  const editedQueueItem = (await api.listOutbox()).find((item) => item.entityId === purchase.id);
  assert.equal(editedQueueItem.payload.replaceExisting, true);

  await assert.rejects(api.recordMovement("out", {
    date: "2025-01-03",
    reference: "OUT-2",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 10, rate: 15, discount: 0 }],
  }), /Not enough Test item in stock/);

  const reloadedState = await (await createWebStockApi()).getInitialState();
  assert.equal(reloadedState.data.products[0].stock, 8);
  assert.equal(reloadedState.data.movements.length, 2);
  assert.equal((await api.listOutbox()).length, 3);
});

test("persists browser GST rates and party state with GST-inclusive totals", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Taxable item",
    hsn: "123456",
    unit: "pcs",
    gstRate: 12,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products[0];
  const result = await api.recordMovement("in", {
    date: "2025-01-03",
    reference: "BILL-12",
    party: "Supplier",
    partyState: "Maharashtra",
    lines: [{ productId: product.id, quantity: 2, rate: 100, discount: 10, gstRate: 12 }],
  });
  const movement = result.movements[0];

  assert.equal(movement.partyState, "Maharashtra");
  assert.equal(movement.lines[0].gstRate, 12);
  assert.ok(Math.abs(movement.total - 201.6) < 1e-8);
  assert.equal(result.products[0].gstRate, 12);
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.partyState, "Maharashtra");
});

test("stores box-entered browser movements in piece quantities and retains opening history", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Brake pad",
    hsn: "",
    unit: "pcs",
    piecesPerBox: 10,
    minStock: 0,
    purchaseRate: 4,
    saleRate: 0,
  })).products.find((item) => item.name === "Brake pad");

  const opening = (await api.recordMovement("in", {
    date: "2025-02-01",
    reference: "OPENING STOCK",
    party: "Opening balance",
    lines: [{
      productId: product.id,
      quantity: 20,
      rate: 0,
      discount: 0,
      entryQuantity: 2,
      entryUnit: "box",
      entryRate: 0,
    }],
  }));
  assert.equal(opening.products[0].stock, 20);
  assert.equal(opening.products[0].purchaseRate, 4);
  assert.equal(opening.movements[0].lines[0].entryQuantity, 2);

  const sale = await api.recordMovement("out", {
    date: "2025-02-02",
    reference: "OUT-1",
    party: "Customer",
    lines: [{
      productId: product.id,
      quantity: 10,
      rate: 8,
      discount: 0,
      entryQuantity: 1,
      entryUnit: "box",
      entryRate: 80,
    }],
  });
  assert.equal(sale.products[0].stock, 10);
  assert.equal(sale.movements[0].total, 80);

  await assert.rejects(api.addProduct({
    name: "Oil",
    hsn: "",
    unit: "litre",
    piecesPerBox: 6,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  }), /Set the stock unit to pieces/);
});

test("reapplies a queued browser edit over the previous cloud movement", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Cloud item",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Cloud item");
  const productOutbox = (await api.listOutbox()).find((item) => item.entityId === product.id);
  await api.markOutbox(productOutbox.id, "synced");
  const original = (await api.recordMovement("in", {
    date: "2026-12-10",
    reference: "IN-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 10, rate: 5, discount: 0 }],
  })).movements[0];
  const movementOutbox = (await api.listOutbox()).find((item) => item.entityId === original.id);
  await api.markOutbox(movementOutbox.id, "synced");
  await api.updateMovement(original.id, {
    date: "2026-12-11",
    reference: "IN-CORRECTED",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 8, rate: 5, discount: 0 }],
  });

  const merged = await api.replaceFromCloud({
    products: [{ ...product, stock: 10, purchaseRate: 5, syncStatus: "synced" }],
    movements: [{ ...original, syncStatus: "synced" }],
  });
  assert.equal(merged.products.find((item) => item.name === "Cloud item").stock, 8);
  const mergedMovement = merged.movements.find((movement) => movement.id === original.id);
  assert.equal(mergedMovement.reference, "IN-CORRECTED");
  assert.equal(mergedMovement.syncStatus, "pending");
});
