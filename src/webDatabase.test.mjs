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
  })).products[0];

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

  await assert.rejects(api.recordMovement("out", {
    date: "2025-01-03",
    reference: "OUT-2",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 10, rate: 15, discount: 0 }],
  }), /Not enough Test item in stock/);

  const reloadedState = await (await createWebStockApi()).getInitialState();
  assert.equal(reloadedState.data.products[0].stock, 9);
  assert.equal(reloadedState.data.movements.length, 2);
  assert.equal((await api.listOutbox()).length, 3);
});
