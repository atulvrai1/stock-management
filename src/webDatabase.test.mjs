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
  })).products.find((item) => item.name === "Taxable item");
  const result = await api.recordMovement("in", {
    date: "2025-01-03",
    reference: "BILL-12",
    party: "Supplier",
    partyState: "Maharashtra",
    consignee: "Ship-to recipient",
    paymentMode: "upi",
    amountPaid: 50,
    creditNoteNo: "CN-31",
    eWayBillNo: "EW-42",
    originalInvoiceNo: "ORIG-12",
    originalInvoiceDate: "2025-01-02",
    buyerOrderNo: "PO-12",
    termsOfDelivery: "Deliver promptly",
    lines: [{ productId: product.id, quantity: 2, rate: 100, discount: 10, gstRate: 12 }],
  });
  const movement = result.movements.find((item) => item.reference === "BILL-12");

  assert.equal(movement.partyState, "Maharashtra");
  assert.equal(movement.consignee, "Ship-to recipient");
  assert.equal(movement.paymentMode, "upi");
  assert.equal(movement.amountPaid, 50);
  assert.equal(movement.creditNoteNo, "CN-31");
  assert.equal(movement.eWayBillNo, "EW-42");
  assert.equal(movement.originalInvoiceNo, "ORIG-12");
  assert.equal(movement.buyerOrderNo, "PO-12");
  assert.equal(movement.termsOfDelivery, "Deliver promptly");
  assert.equal(movement.lines[0].gstRate, 12);
  assert.ok(Math.abs(movement.total - 201.6) < 1e-8);
  assert.equal(result.products.find((item) => item.id === product.id).gstRate, 12);
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.partyState, "Maharashtra");
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.consignee, "Ship-to recipient");
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.amountPaid, 50);
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.creditNoteNo, "CN-31");
  assert.equal((await api.listOutbox()).find((item) => item.entityId === movement.id).payload.eWayBillNo, "EW-42");
  await assert.rejects(api.recordMovement("in", {
    date: "2025-01-04",
    party: "Supplier",
    paymentMode: "upi",
    amountPaid: 300,
    lines: [{ productId: product.id, quantity: 2, rate: 100, discount: 10, gstRate: 12 }],
  }), /cannot exceed the rounded invoice total/);
});

test("keeps dated browser payment entries when a buyer makes another payment", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Payment history item",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Payment history item");
  await api.recordMovement("in", {
    date: "2025-01-09",
    party: "Supplier A",
    lines: [{ productId: product.id, quantity: 1, rate: 50, discount: 0 }],
  });
  const sale = (await api.recordMovement("out", {
    date: "2025-01-10",
    paymentDate: "2025-01-10",
    reference: "INV-PAY",
    party: "Customer A",
    paymentMode: "cash",
    amountPaid: 20,
    lines: [{ productId: product.id, quantity: 1, rate: 100, discount: 0 }],
  })).movements.find((movement) => movement.reference === "INV-PAY");

  const updated = (await api.updateMovement(sale.id, {
    date: sale.date,
    paymentDate: "2025-01-12",
    reference: sale.reference,
    party: sale.party,
    paymentMode: "upi",
    amountPaid: 60,
    lines: [{ productId: product.id, quantity: 1, rate: 100, discount: 0 }],
  })).movements.find((movement) => movement.id === sale.id);

  assert.deepEqual(updated.paymentHistory.map(({ date, amount, paymentMode }) => ({ date, amount, paymentMode })), [
    { date: "2025-01-10", amount: 20, paymentMode: "cash" },
    { date: "2025-01-12", amount: 40, paymentMode: "upi" },
  ]);
  assert.deepEqual((await api.listOutbox()).find((item) => item.entityId === sale.id).payload.paymentHistory, updated.paymentHistory);
});

test("persists dated balance adjustments separately from buyer payments", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Balance adjustment item",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Balance adjustment item");
  await api.recordMovement("in", {
    date: "2025-02-01",
    party: "Supplier A",
    lines: [{ productId: product.id, quantity: 1, rate: 10, discount: 0 }],
  });
  const sale = (await api.recordMovement("out", {
    date: "2025-02-02",
    paymentDate: "2025-02-02",
    reference: "INV-ADJUST",
    party: "Customer A",
    paymentMode: "cash",
    amountPaid: 20,
    lines: [{ productId: product.id, quantity: 1, rate: 100, discount: 0 }],
  })).movements.find((movement) => movement.reference === "INV-ADJUST");

  const updated = (await api.updateMovement(sale.id, {
    date: sale.date,
    paymentDate: "2025-02-03",
    reference: sale.reference,
    party: sale.party,
    paymentMode: sale.paymentMode,
    amountPaid: sale.amountPaid,
    balanceAdjustment: { amount: 15, date: "2025-02-03", note: "Opening amount correction" },
    lines: sale.lines,
  })).movements.find((movement) => movement.id === sale.id);

  assert.equal(updated.amountPaid, sale.amountPaid);
  assert.deepEqual(updated.paymentHistory[1], {
    id: updated.paymentHistory[1].id,
    date: "2025-02-03",
    amount: 15,
    paymentMode: "",
    otherPaymentMethod: "",
    entryType: "balance_adjustment",
    note: "Opening amount correction",
  });
  assert.deepEqual((await api.listOutbox()).find((item) => item.entityId === sale.id).payload.paymentHistory, updated.paymentHistory);
});

test("persists account-level payments without changing invoice payment totals", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Account payment item",
    hsn: "",
    unit: "pcs",
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Account payment item");
  const sale = (await api.recordMovement("in", {
    date: "2025-02-02",
    reference: "INV-ACCOUNT-PAYMENT",
    party: "Supplier A",
    amountPaid: 20,
    lines: [{ productId: product.id, quantity: 1, rate: 100, discount: 0 }],
  })).movements.find((movement) => movement.reference === "INV-ACCOUNT-PAYMENT");

  const updated = (await api.updateMovement(sale.id, {
    date: sale.date,
    paymentDate: "2025-02-03",
    reference: sale.reference,
    party: sale.party,
    amountPaid: sale.amountPaid,
    accountPayment: { amount: 30, date: "2025-02-03", note: "Cash received" },
    lines: sale.lines,
  })).movements.find((movement) => movement.id === sale.id);

  assert.equal(updated.amountPaid, sale.amountPaid);
  assert.equal(updated.paymentHistory[1].entryType, "account_payment");
  assert.equal(updated.paymentHistory[1].amount, 30);
  assert.equal(updated.paymentHistory[1].note, "Cash received");
  assert.deepEqual((await api.listOutbox()).find((item) => item.entityId === sale.id).payload.paymentHistory, updated.paymentHistory);
});

test("rounds both 9% sales tax components equally before totaling", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Rounding item",
    hsn: "",
    unit: "pcs",
    gstRate: 5,
    minStock: 0,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Rounding item");
  await api.recordMovement("in", {
    date: "2025-01-05",
    reference: "PUR-ROUND",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 1, rate: 0, discount: 0 }],
  });

  const sale = (await api.recordMovement("out", {
    date: "2025-01-06",
    reference: "SALE-ROUND",
    party: "Customer",
    lines: [{ productId: product.id, quantity: 1, rate: 34722.5, discount: 0 }],
  })).movements.find((movement) => movement.reference === "SALE-ROUND");

  assert.equal(sale.lines[0].gstRate, 18);
  assert.equal(sale.total, 40972.56);
});

test("edits product details without changing stock or its movement history", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Original item",
    hsn: "1000",
    unit: "pcs",
    minStock: 1,
    purchaseRate: 0,
    saleRate: 0,
  })).products.find((item) => item.name === "Original item");
  const withStock = await api.recordMovement("in", {
    date: "2024-03-01",
    reference: "PUR-1",
    party: "Supplier",
    lines: [{ productId: product.id, quantity: 12, rate: 5, discount: 0 }],
  });

  const updated = await api.updateProduct(product.id, {
    name: "Updated item",
    hsn: "2000",
    unit: "pcs",
    piecesPerBox: 6,
    gstRate: 18,
    minStock: 3,
    purchaseRate: 6,
    saleRate: 8,
  });

  assert.deepEqual(
    {
      name: updated.products.find((item) => item.id === product.id).name,
      hsn: updated.products.find((item) => item.id === product.id).hsn,
      piecesPerBox: updated.products.find((item) => item.id === product.id).piecesPerBox,
      gstRate: updated.products.find((item) => item.id === product.id).gstRate,
      minStock: updated.products.find((item) => item.id === product.id).minStock,
      stock: updated.products.find((item) => item.id === product.id).stock,
      purchaseRate: updated.products.find((item) => item.id === product.id).purchaseRate,
      saleRate: updated.products.find((item) => item.id === product.id).saleRate,
    },
    {
      name: "Updated item",
      hsn: "2000",
      piecesPerBox: 6,
      gstRate: 18,
      minStock: 3,
      stock: 12,
      purchaseRate: 6,
      saleRate: 8,
    },
  );
  assert.equal(updated.movements.find((movement) => movement.reference === "PUR-1").lines[0].quantity, 12);
  await assert.rejects(api.updateProduct(product.id, {
    name: "Updated item",
    hsn: "2000",
    unit: "boxes",
    piecesPerBox: null,
    gstRate: 18,
    minStock: 3,
    purchaseRate: 6,
    saleRate: 8,
  }), /stock unit cannot be changed/);

  const edit = (await api.listOutbox()).find((item) => item.entityId === product.id && item.payload.replaceExisting);
  assert.equal(edit.status, "pending");
  assert.equal(edit.payload.name, "Updated item");

  const merged = await api.replaceFromCloud({
    products: [{ ...withStock.products.find((item) => item.id === product.id), syncStatus: "synced" }],
    movements: withStock.movements.map((movement) => ({ ...movement, syncStatus: "synced" })),
  });
  const mergedProduct = merged.products.find((item) => item.id === product.id);
  assert.equal(mergedProduct.name, "Updated item");
  assert.equal(mergedProduct.stock, 12);
  assert.equal(mergedProduct.saleRate, 8);
  assert.equal(mergedProduct.syncStatus, "pending");
});

test("stores box-entered browser movements in piece quantities and retains opening history", async () => {
  const api = await createWebStockApi();
  const product = (await api.addProduct({
    name: "Brake pad",
    hsn: "",
    unit: "pcs",
    gstRate: 12,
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
  const openedProduct = opening.products.find((item) => item.id === product.id);
  const openingMovement = opening.movements.find((movement) => movement.reference === "OPENING STOCK");
  assert.equal(openedProduct.stock, 20);
  assert.equal(openedProduct.purchaseRate, 4);
  assert.equal(openingMovement.lines[0].entryQuantity, 2);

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
  assert.equal(sale.products.find((item) => item.id === product.id).stock, 10);
  const saleMovement = sale.movements.find((movement) => movement.reference === "OUT-1");
  assert.equal(saleMovement.total, 94.4);
  assert.equal(saleMovement.lines[0].gstRate, 18);
  assert.equal(sale.products.find((item) => item.id === product.id).gstRate, 12);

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
    consignee: "Original recipient",
    lines: [{ productId: product.id, quantity: 10, rate: 5, discount: 0 }],
  })).movements[0];
  const movementOutbox = (await api.listOutbox()).find((item) => item.entityId === original.id);
  await api.markOutbox(movementOutbox.id, "synced");
  await api.updateMovement(original.id, {
    date: "2026-12-11",
    reference: "IN-CORRECTED",
    party: "Supplier",
    consignee: "Corrected recipient",
    lines: [{ productId: product.id, quantity: 8, rate: 5, discount: 0 }],
  });

  const merged = await api.replaceFromCloud({
    products: [{ ...product, stock: 10, purchaseRate: 5, syncStatus: "synced" }],
    movements: [{ ...original, syncStatus: "synced" }],
  });
  assert.equal(merged.products.find((item) => item.name === "Cloud item").stock, 8);
  const mergedMovement = merged.movements.find((movement) => movement.id === original.id);
  assert.equal(mergedMovement.reference, "IN-CORRECTED");
  assert.equal(mergedMovement.consignee, "Corrected recipient");
  assert.equal(mergedMovement.syncStatus, "pending");
});
