export type PartyLedgerKind = "buyer" | "supplier";

export type PartyLedgerRow = {
  id: string;
  movementId: string;
  date: string;
  description: string;
  reference: string;
  debit: number;
  credit: number;
  balance: number;
};

export type PartyLedgerResult = {
  rows: PartyLedgerRow[];
  totalDebit: number;
  totalCredit: number;
  totalTransactions: number;
  totalPayments: number;
  totalBalanceAdjustments: number;
  balance: number;
};

type PendingLedgerRow = Omit<PartyLedgerRow, "balance"> & {
  order: number;
};

function isOpeningStockMovement(movement: LocalMovement): boolean {
  return movement.reference === "OPENING STOCK" && movement.party === "Opening balance";
}

function roundAmount(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

export function getMovementDueAmount(movement: LocalMovement): number {
  const amountPaid = movement.amountPaid ?? Math.round(movement.total);
  const invoiceDue = Math.max(0, Math.round((Math.round(movement.total) - amountPaid) * 100) / 100);
  const balanceAdjustments = (movement.paymentHistory ?? [])
    .filter((entry) => entry.entryType === "balance_adjustment")
    .reduce((sum, entry) => sum + entry.amount, 0);
  const accountPayments = (movement.paymentHistory ?? [])
    .filter((entry) => entry.entryType === "account_payment")
    .reduce((sum, entry) => sum + entry.amount, 0);
  return roundAmount(invoiceDue + balanceAdjustments - accountPayments);
}

export function buildPartyOutstandingSummary(movements: LocalMovement[]): {
  dueFromBuyers: number;
  dueToSuppliers: number;
  movementIds: Set<string>;
} {
  const accountBalances = new Map<string, {
    type: LocalMovement["type"];
    balanceCents: number;
    movementIds: string[];
  }>();

  for (const movement of movements) {
    if (isOpeningStockMovement(movement)) continue;
    const dueCents = Math.round(getMovementDueAmount(movement) * 100);
    if (!dueCents) continue;

    const partyKey = movement.party.trim().toLocaleLowerCase() || movement.id;
    const accountKey = `${movement.type}:${partyKey}`;
    const account = accountBalances.get(accountKey) ?? {
      type: movement.type,
      balanceCents: 0,
      movementIds: [],
    };
    account.balanceCents += dueCents;
    account.movementIds.push(movement.id);
    accountBalances.set(accountKey, account);
  }

  let dueFromBuyersCents = 0;
  let dueToSuppliersCents = 0;
  const movementIds = new Set<string>();
  for (const account of accountBalances.values()) {
    if (account.balanceCents <= 0) continue;
    if (account.type === "out") dueFromBuyersCents += account.balanceCents;
    else dueToSuppliersCents += account.balanceCents;
    for (const id of account.movementIds) movementIds.add(id);
  }

  return {
    dueFromBuyers: dueFromBuyersCents / 100,
    dueToSuppliers: dueToSuppliersCents / 100,
    movementIds,
  };
}

function movementReference(movement: LocalMovement): string {
  return movement.reference.trim();
}

export function getPartyNames(movements: LocalMovement[], kind: PartyLedgerKind): string[] {
  const movementType = kind === "buyer" ? "out" : "in";
  const parties = new Map<string, string>();
  for (const movement of movements) {
    const party = movement.party.trim();
    if (movement.type !== movementType || isOpeningStockMovement(movement) || !party) continue;
    const key = party.toLocaleLowerCase();
    if (!parties.has(key)) parties.set(key, party);
  }
  return [...parties.values()].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}

export function buildPartyLedger(
  movements: LocalMovement[],
  products: LocalProduct[],
  kind: PartyLedgerKind,
  party: string,
): PartyLedgerResult {
  const movementType = kind === "buyer" ? "out" : "in";
  const selectedParty = party.trim().toLocaleLowerCase();
  const productNames = new Map(products.map((product) => [product.id, product.name]));
  const pendingRows: PendingLedgerRow[] = [];
  let totalTransactions = 0;
  let totalPayments = 0;
  let totalBalanceAdjustments = 0;

  for (const movement of movements) {
    if (
      movement.type !== movementType
      || isOpeningStockMovement(movement)
      || movement.party.trim().toLocaleLowerCase() !== selectedParty
    ) continue;

    const reference = movementReference(movement);
    const itemNames = [...new Set(movement.lines.map((line) => productNames.get(line.productId) ?? "Deleted product"))];
    const transactionValue = roundAmount(movement.total);
    totalTransactions += transactionValue;
    pendingRows.push({
      id: `${movement.id}-transaction`,
      movementId: movement.id,
      date: movement.date,
      description: `${kind === "buyer" ? "Sale" : "Purchase"}${itemNames.length ? ` · ${itemNames.join(", ")}` : ""}`,
      reference,
      debit: kind === "buyer" ? transactionValue : 0,
      credit: kind === "supplier" ? transactionValue : 0,
      order: 0,
    });

    const payments = movement.paymentHistory ?? [];
    for (const payment of payments) {
      const amount = roundAmount(payment.amount);
      if (!amount) continue;
      if (payment.entryType === "balance_adjustment") {
        totalBalanceAdjustments += amount;
        const increasesDue = amount > 0;
        const isBuyerBalanceIncrease = kind === "buyer" && increasesDue;
        const isSupplierBalanceIncrease = kind === "supplier" && increasesDue;
        pendingRows.push({
          id: `${movement.id}-adjustment-${payment.id}`,
          movementId: movement.id,
          date: payment.date,
          description: `Balance adjustment · ${increasesDue ? "increased" : "reduced"} amount owed${payment.note ? ` · ${payment.note}` : ""}`,
          reference,
          debit: isBuyerBalanceIncrease || (kind === "supplier" && !increasesDue) ? Math.abs(amount) : 0,
          credit: isSupplierBalanceIncrease || (kind === "buyer" && !increasesDue) ? Math.abs(amount) : 0,
          order: 2,
        });
        continue;
      }
      const reducesBalance = amount > 0;
      if (reducesBalance) totalPayments += Math.abs(amount);
      const mode = payment.paymentMode === "other"
        ? payment.otherPaymentMethod || "Other"
        : payment.paymentMode.toUpperCase();
      const description = reducesBalance
        ? kind === "buyer" ? "Payment received" : "Payment to supplier"
        : "Payment adjustment";
      const details = [
        mode,
        payment.entryType === "account_payment" ? payment.note : "",
      ].filter(Boolean);
      pendingRows.push({
        id: `${movement.id}-payment-${payment.id}`,
        movementId: movement.id,
        date: payment.date,
        description: details.length ? `${description} · ${details.join(" · ")}` : description,
        reference,
        debit: (kind === "supplier" ? reducesBalance : !reducesBalance) ? Math.abs(amount) : 0,
        credit: (kind === "buyer" ? reducesBalance : !reducesBalance) ? Math.abs(amount) : 0,
        order: 1,
      });
    }

    const recordedPayments = payments
      .filter((payment) => payment.entryType == null)
      .reduce((sum, payment) => sum + payment.amount, 0);
    const legacyAmount = roundAmount((movement.amountPaid ?? Math.round(movement.total)) - recordedPayments);
    if (legacyAmount !== 0) {
      const isReceived = kind === "buyer" ? legacyAmount > 0 : legacyAmount < 0;
      if (legacyAmount > 0) totalPayments += legacyAmount;
      pendingRows.push({
        id: `${movement.id}-unrecorded-payment`,
        movementId: movement.id,
        date: "",
        description: legacyAmount > 0
          ? "Previously recorded payment · date not saved"
          : "Payment adjustment · date not saved",
        reference,
        debit: isReceived ? 0 : Math.abs(legacyAmount),
        credit: isReceived ? Math.abs(legacyAmount) : 0,
        order: -1,
      });
    }
  }

  pendingRows.sort((a, b) =>
    a.date.localeCompare(b.date)
    || a.order - b.order
    || a.reference.localeCompare(b.reference)
    || a.id.localeCompare(b.id),
  );

  let balance = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  const rows = pendingRows.map(({ order: _order, ...row }) => {
    totalDebit += row.debit;
    totalCredit += row.credit;
    balance += kind === "buyer" ? row.debit - row.credit : row.credit - row.debit;
    return { ...row, balance: roundAmount(balance) };
  }).reverse();

  return {
    rows,
    totalDebit: roundAmount(totalDebit),
    totalCredit: roundAmount(totalCredit),
    totalTransactions: roundAmount(totalTransactions),
    totalPayments: roundAmount(totalPayments),
    totalBalanceAdjustments: roundAmount(totalBalanceAdjustments),
    balance: roundAmount(balance),
  };
}
