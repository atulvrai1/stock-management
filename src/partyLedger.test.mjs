import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPartyLedger,
  buildPartyOutstandingSummary,
  getMovementDueAmount,
  getPartyNames,
} from "./partyLedger.ts";

const products = [{ id: "p1", name: "Oil" }];

test("builds a buyer ledger with sale debits and dated payment credits", () => {
  const movements = [{
    id: "sale-1",
    type: "out",
    date: "2026-12-01",
    reference: "INV-1",
    party: "Customer A",
    total: 118,
    amountPaid: 50,
    lines: [{ productId: "p1" }],
    paymentHistory: [
      { id: "pay-1", date: "2026-12-01", amount: 30, paymentMode: "cash" },
      { id: "pay-2", date: "2026-12-03", amount: 20, paymentMode: "upi" },
    ],
  }];

  const ledger = buildPartyLedger(movements, products, "buyer", "Customer A");
  assert.ok(ledger.rows.every(({ movementId }) => movementId === "sale-1"));
  assert.deepEqual(ledger.rows.map(({ date, debit, credit, balance }) => ({ date, debit, credit, balance })), [
    { date: "2026-12-03", debit: 0, credit: 20, balance: 68 },
    { date: "2026-12-01", debit: 0, credit: 30, balance: 88 },
    { date: "2026-12-01", debit: 118, credit: 0, balance: 118 },
  ]);
  assert.equal(ledger.totalTransactions, 118);
  assert.equal(ledger.totalPayments, 50);
  assert.equal(ledger.balance, 68);
});

test("builds supplier balances and preserves old payments without inventing their dates", () => {
  const movements = [{
    id: "purchase-1",
    type: "in",
    date: "2026-11-20",
    reference: "BILL-1",
    party: "Supplier A",
    total: 200,
    amountPaid: 40,
    lines: [{ productId: "p1" }],
  }];

  const ledger = buildPartyLedger(movements, products, "supplier", "Supplier A");
  assert.equal(ledger.rows[0].date, "2026-11-20");
  assert.equal(ledger.rows[0].credit, 200);
  assert.equal(ledger.rows[1].date, "");
  assert.match(ledger.rows[1].description, /date not saved/);
  assert.equal(ledger.rows[1].debit, 40);
  assert.equal(ledger.totalTransactions, 200);
  assert.equal(ledger.totalPayments, 40);
  assert.equal(ledger.balance, 160);
});

test("applies dated balance adjustments without counting them as payments", () => {
  const movements = [
    {
      id: "buyer-sale",
      type: "out",
      date: "2026-12-01",
      reference: "INV-1",
      party: "Customer A",
      total: 100,
      amountPaid: 40,
      lines: [{ productId: "p1" }],
      paymentHistory: [
        { id: "buyer-payment", date: "2026-12-01", amount: 40, paymentMode: "cash" },
        { id: "buyer-adjustment", date: "2026-12-02", amount: 12, paymentMode: "", entryType: "balance_adjustment", note: "Opening balance correction" },
      ],
    },
    {
      id: "supplier-purchase",
      type: "in",
      date: "2026-12-01",
      reference: "BILL-1",
      party: "Supplier A",
      total: 100,
      amountPaid: 40,
      lines: [{ productId: "p1" }],
      paymentHistory: [
        { id: "supplier-payment", date: "2026-12-01", amount: 40, paymentMode: "cash" },
        { id: "supplier-adjustment", date: "2026-12-02", amount: 12, paymentMode: "", entryType: "balance_adjustment" },
      ],
    },
  ];

  const buyerLedger = buildPartyLedger(movements, products, "buyer", "Customer A");
  assert.equal(buyerLedger.balance, 72);
  assert.equal(buyerLedger.totalPayments, 40);
  assert.equal(buyerLedger.totalBalanceAdjustments, 12);
  assert.match(buyerLedger.rows.find((row) => row.date === "2026-12-02").description, /Opening balance correction/);

  const supplierLedger = buildPartyLedger(movements, products, "supplier", "Supplier A");
  assert.equal(supplierLedger.balance, 72);
  assert.equal(supplierLedger.totalPayments, 40);
  assert.equal(supplierLedger.totalBalanceAdjustments, 12);
});

test("shows balance reductions separately from payments when they clear a due", () => {
  const movement = {
    id: "buyer-sale",
    type: "out",
    date: "2026-12-01",
    reference: "INV-1",
    party: "Customer A",
    total: 10962.31,
    amountPaid: 10959,
    lines: [{ productId: "p1" }],
    paymentHistory: [
      { id: "payment-1", date: "2026-12-01", amount: 10959, paymentMode: "cash" },
      { id: "adjustment-1", date: "2026-12-02", amount: -3.31, paymentMode: "", entryType: "balance_adjustment" },
    ],
  };

  const ledger = buildPartyLedger([movement], products, "buyer", "Customer A");
  assert.equal(ledger.totalTransactions, 10962.31);
  assert.equal(ledger.totalPayments, 10959);
  assert.equal(ledger.totalBalanceAdjustments, -3.31);
  assert.equal(ledger.balance, 0);
});

test("records account payments for both buyers and suppliers and reduces the balance", () => {
  const movements = [
    {
      id: "buyer-sale",
      type: "out",
      date: "2026-12-01",
      reference: "INV-1",
      party: "Customer A",
      total: 100,
      amountPaid: 20,
      lines: [{ productId: "p1" }],
      paymentHistory: [
        { id: "buyer-invoice-payment", date: "2026-12-01", amount: 20, paymentMode: "cash" },
        { id: "buyer-account-payment", date: "2026-12-03", amount: 50, paymentMode: "", entryType: "account_payment", note: "Bank transfer" },
      ],
    },
    {
      id: "supplier-purchase",
      type: "in",
      date: "2026-12-01",
      reference: "BILL-1",
      party: "Supplier A",
      total: 100,
      amountPaid: 20,
      lines: [{ productId: "p1" }],
      paymentHistory: [
        { id: "supplier-invoice-payment", date: "2026-12-01", amount: 20, paymentMode: "cash" },
        { id: "supplier-account-payment", date: "2026-12-03", amount: 50, paymentMode: "", entryType: "account_payment" },
      ],
    },
  ];

  const buyerLedger = buildPartyLedger(movements, products, "buyer", "Customer A");
  assert.equal(buyerLedger.balance, 30);
  assert.equal(buyerLedger.totalPayments, 70);
  assert.match(buyerLedger.rows.find((row) => row.id === "buyer-sale-payment-buyer-account-payment").description, /Payment received · Bank transfer/);
  assert.equal(getMovementDueAmount(movements[0]), 30);

  const supplierLedger = buildPartyLedger(movements, products, "supplier", "Supplier A");
  assert.equal(supplierLedger.balance, 30);
  assert.equal(supplierLedger.totalPayments, 70);
  assert.match(supplierLedger.rows.find((row) => row.id === "supplier-purchase-payment-supplier-account-payment").description, /Payment to supplier/);
  assert.equal(getMovementDueAmount(movements[1]), 30);
});

test("nets oversized account adjustments against other bills in Overview balances", () => {
  const movements = [
    {
      id: "buyer-first-sale",
      type: "out",
      date: "2026-12-01",
      reference: "INV-1",
      party: "Customer A",
      total: 100,
      amountPaid: 0,
      lines: [{ productId: "p1" }],
    },
    {
      id: "buyer-adjusted-sale",
      type: "out",
      date: "2026-12-02",
      reference: "INV-2",
      party: "Customer A",
      total: 100,
      amountPaid: 80,
      lines: [{ productId: "p1" }],
      paymentHistory: [{
        id: "buyer-credit",
        date: "2026-12-03",
        amount: -50,
        paymentMode: "",
        entryType: "balance_adjustment",
      }],
    },
    {
      id: "other-buyer-sale",
      type: "out",
      date: "2026-12-04",
      reference: "INV-3",
      party: "Customer B",
      total: 60,
      amountPaid: 0,
      lines: [{ productId: "p1" }],
    },
    {
      id: "supplier-purchase",
      type: "in",
      date: "2026-12-05",
      reference: "BILL-1",
      party: "Supplier A",
      total: 80,
      amountPaid: 0,
      lines: [{ productId: "p1" }],
    },
  ];

  assert.equal(getMovementDueAmount(movements[1]), -30);
  assert.deepEqual(buildPartyOutstandingSummary(movements), {
    dueFromBuyers: 130,
    dueToSuppliers: 80,
    movementIds: new Set(["buyer-first-sale", "buyer-adjusted-sale", "other-buyer-sale", "supplier-purchase"]),
  });
});

test("lists buyers and suppliers separately while excluding opening stock", () => {
  const movements = [
    { type: "out", party: "Buyer", reference: "", lines: [] },
    { type: "in", party: "Supplier", reference: "", lines: [] },
    { type: "in", party: "Opening balance", reference: "OPENING STOCK", lines: [] },
  ];

  assert.deepEqual(getPartyNames(movements, "buyer"), ["Buyer"]);
  assert.deepEqual(getPartyNames(movements, "supplier"), ["Supplier"]);
});
