import {
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPObjectStore,
} from "idb";

type StoredOutboxItem = Omit<LocalOutboxItem, "id" | "status"> & {
  status: LocalSyncStatus;
};

interface InventoryDatabase extends DBSchema {
  products: {
    key: string;
    value: LocalProduct;
  };
  movements: {
    key: string;
    value: LocalMovement;
  };
  outbox: {
    key: number;
    value: StoredOutboxItem;
  };
  settings: {
    key: string;
    value: { key: string; value: string };
  };
}

const databaseName = "stock-management-mobile";
const databaseVersion = 1;
const cloudSettingKeys = {
  supabaseUrl: "cloud.url",
  supabaseAnonKey: "cloud.anonKey",
  organizationId: "cloud.organizationId",
} as const;

let databasePromise: Promise<IDBPDatabase<InventoryDatabase>> | undefined;

function openInventoryDatabase() {
  databasePromise ??= openDB<InventoryDatabase>(databaseName, databaseVersion, {
    upgrade(db) {
      db.createObjectStore("products", { keyPath: "id" });
      db.createObjectStore("movements", { keyPath: "id" });
      db.createObjectStore("outbox", { autoIncrement: true });
      db.createObjectStore("settings", { keyPath: "key" });
    },
  });
  return databasePromise;
}

function finiteNumber(value: unknown, label: string, minimum = 0): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum) {
    throw new Error(`${label} must be ${minimum === 0 ? "zero or more" : "greater than zero"}.`);
  }
  return number;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function validatePiecesPerBox(value: unknown, unit: string): number | null {
  if (value == null || value === "") return null;
  const count = finiteNumber(value, "Pieces per box", 1);
  if (!Number.isInteger(count)) throw new Error("Pieces per box must be a whole number.");
  if (!["pc", "pcs", "piece", "pieces"].includes(unit.trim().toLowerCase())) {
    throw new Error("Set the stock unit to pieces to use box conversion.");
  }
  return count;
}

function isOpeningStockMovement(movement: Pick<LocalMovement, "reference" | "party">): boolean {
  return movement.reference === "OPENING STOCK" && movement.party === "Opening balance";
}

function normalizeLines(value: unknown): LocalMovementLine[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Add at least one product line.");
  }
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("A movement line is invalid.");
    const line = entry as Record<string, unknown>;
    const normalized: LocalMovementLine = {
      productId: requiredText(line.productId, "Product"),
      quantity: finiteNumber(line.quantity, "Quantity", Number.MIN_VALUE),
      rate: finiteNumber(line.rate, "Rate"),
      discount: finiteNumber(line.discount ?? 0, "Discount"),
      gstRate: finiteNumber(line.gstRate ?? 0, "GST rate"),
      ...(line.entryQuantity == null ? {} : { entryQuantity: finiteNumber(line.entryQuantity, "Entered quantity", Number.MIN_VALUE) }),
      ...(line.entryUnit == null ? {} : { entryUnit: requiredText(line.entryUnit, "Entered unit") }),
      ...(line.entryRate == null ? {} : { entryRate: finiteNumber(line.entryRate, "Entered rate") }),
    };
    if (normalized.discount > 100) throw new Error("Discount must not exceed 100 percent.");
    if ((normalized.gstRate ?? 0) > 100) throw new Error("GST rate must not exceed 100 percent.");
    return normalized;
  });
}

function movementTotal(lines: LocalMovementLine[]): number {
  return lines.reduce(
    (sum, line) => sum + line.quantity * line.rate * (1 - line.discount / 100) * (1 + (line.gstRate ?? 0) / 100),
    0,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function getData(db?: IDBPDatabase<InventoryDatabase>): Promise<LocalInventoryData> {
  const database = db ?? await openInventoryDatabase();
  const tx = database.transaction(["products", "movements"], "readonly");
  const [products, movements] = await Promise.all([
    tx.objectStore("products").getAll(),
    tx.objectStore("movements").getAll(),
  ]);
  await tx.done;
  return {
    products: products.sort((a, b) => a.name.localeCompare(b.name)),
    movements: movements.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)),
  };
}

async function getOutboxRows(
  store: IDBPObjectStore<InventoryDatabase, ["outbox"], "outbox", "readonly">,
): Promise<LocalOutboxItem[]> {
  const [rows, keys] = await Promise.all([store.getAll(), store.getAllKeys()]);
  return rows.map((row, index) => {
    const id = keys[index];
    if (typeof id !== "number") throw new Error("The browser sync queue has an invalid ID.");
    return { ...row, id };
  }).filter((item): item is LocalOutboxItem =>
    item.status === "pending" || item.status === "conflict");
}

async function runWriteTransaction<T>(
  tx: { done: Promise<void>; abort: () => void },
  operation: () => Promise<T>,
): Promise<T> {
  try {
    const result = await operation();
    await tx.done;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // The transaction may already have aborted.
    }
    await tx.done.catch(() => undefined);
    throw error;
  }
}

async function getConfig(db?: IDBPDatabase<InventoryDatabase>): Promise<CloudConfig> {
  const database = db ?? await openInventoryDatabase();
  const tx = database.transaction("settings", "readonly");
  const settings = tx.objectStore("settings");
  const [url, anonKey, organizationId] = await Promise.all([
    settings.get(cloudSettingKeys.supabaseUrl),
    settings.get(cloudSettingKeys.supabaseAnonKey),
    settings.get(cloudSettingKeys.organizationId),
  ]);
  await tx.done;
  return {
    supabaseUrl: url?.value ?? "",
    supabaseAnonKey: anonKey?.value ?? "",
    organizationId: organizationId?.value ?? "",
  };
}

function normalizeConfig(config: CloudConfig): CloudConfig {
  if (!config || typeof config !== "object") throw new Error("Cloud settings are invalid.");
  const normalized = {
    supabaseUrl: typeof config.supabaseUrl === "string" ? config.supabaseUrl.trim() : "",
    supabaseAnonKey: typeof config.supabaseAnonKey === "string" ? config.supabaseAnonKey.trim() : "",
    organizationId: typeof config.organizationId === "string" ? config.organizationId.trim() : "",
  };
  const hasAnyValue = Object.values(normalized).some(Boolean);
  if (hasAnyValue && Object.values(normalized).some((value) => !value)) {
    throw new Error("Enter the project URL, anon/public key, and organization ID, or clear all three.");
  }
  if (!hasAnyValue) return normalized;

  let url: URL;
  try {
    url = new URL(normalized.supabaseUrl);
  } catch {
    throw new Error("Enter a valid Supabase project URL, such as https://your-project.supabase.co.");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("Use an HTTPS Supabase URL, except for a local development server.");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(normalized.organizationId)) {
    throw new Error("Organization ID must be a UUID.");
  }
  if (normalized.supabaseAnonKey.startsWith("sb_secret_")) {
    throw new Error("A secret key cannot be used in the desktop app. Use the anon or publishable key.");
  }
  const tokenParts = normalized.supabaseAnonKey.split(".");
  if (tokenParts.length === 3) {
    let payload: { role?: string };
    try {
      const encodedPayload = tokenParts[1].replace(/-/g, "+").replace(/_/g, "/");
      const paddedPayload = encodedPayload.padEnd(Math.ceil(encodedPayload.length / 4) * 4, "=");
      payload = JSON.parse(atob(paddedPayload)) as { role?: string };
    } catch {
      throw new Error("The Supabase key is not a valid anon/public key.");
    }
    if (payload.role === "service_role") {
      throw new Error("A service-role key cannot be used in the desktop app. Use the anon or publishable key.");
    }
  }
  return normalized;
}

async function listOutbox(): Promise<LocalOutboxItem[]> {
  const db = await openInventoryDatabase();
  const tx = db.transaction("outbox", "readonly");
  const items = await getOutboxRows(tx.objectStore("outbox"));
  await tx.done;
  return items;
}

async function addProduct(input: LocalProductInput): Promise<LocalInventoryData> {
  const unit = requiredText(input.unit, "Unit");
  const product: LocalProduct = {
    id: crypto.randomUUID(),
    name: requiredText(input.name, "Product name"),
    hsn: typeof input.hsn === "string" ? input.hsn.trim() : "",
    unit,
    piecesPerBox: validatePiecesPerBox(input.piecesPerBox, unit),
    gstRate: finiteNumber(input.gstRate ?? 0, "GST rate"),
    stock: 0,
    minStock: finiteNumber(input.minStock, "Reorder level"),
    purchaseRate: finiteNumber(input.purchaseRate ?? 0, "Purchase rate"),
    saleRate: finiteNumber(input.saleRate ?? 0, "Sale rate"),
    syncStatus: "pending",
  };
  if ((product.gstRate ?? 0) > 100) throw new Error("GST rate must not exceed 100 percent.");
  const db = await openInventoryDatabase();
  const tx = db.transaction(["products", "outbox"], "readwrite");
  await runWriteTransaction(tx, async () => {
    await tx.objectStore("products").add(product);
    await tx.objectStore("outbox").add({
      operation: "product",
      entityId: product.id,
      payload: {
        id: product.id,
        name: product.name,
        hsn: product.hsn,
        unit: product.unit,
        piecesPerBox: product.piecesPerBox,
        gstRate: product.gstRate,
        minStock: product.minStock,
        purchaseRate: product.purchaseRate,
        saleRate: product.saleRate,
      },
      status: "pending",
      error: null,
      createdAt: new Date().toISOString(),
    });
  });
  return getData(db);
}

async function recordMovement(
  type: StockMovementType,
  input: LocalMovementInput,
): Promise<LocalInventoryData> {
  if (type !== "in" && type !== "out") throw new Error("Movement type must be stock in or stock out.");
  const date = requiredText(input.date, "Date");
  const lines = normalizeLines(input.lines);
  const movement: LocalMovement = {
    id: crypto.randomUUID(),
    type,
    date,
    reference: typeof input.reference === "string" ? input.reference.trim() : "",
    party: typeof input.party === "string" ? input.party.trim() : "",
    partyState: typeof input.partyState === "string" ? input.partyState.trim() : "",
    lines,
    total: movementTotal(lines),
    syncStatus: "pending",
  };
  const requested = new Map<string, number>();
  for (const line of lines) {
    requested.set(line.productId, (requested.get(line.productId) ?? 0) + line.quantity);
  }

  const db = await openInventoryDatabase();
  const tx = db.transaction(["products", "movements", "outbox"], "readwrite");
  const products = tx.objectStore("products");
  await runWriteTransaction(tx, async () => {
    const selectedProducts = new Map<string, LocalProduct>();
    for (const productId of requested.keys()) {
      const product = await products.get(productId);
      if (!product) throw new Error("A selected product no longer exists.");
      selectedProducts.set(productId, product);
    }
    if (type === "out") {
      for (const [productId, quantity] of requested) {
        const product = selectedProducts.get(productId);
        if (product && quantity > product.stock) {
          throw new Error(`Not enough ${product.name} in stock. Available: ${product.stock} ${product.unit}.`);
        }
      }
    }

    await tx.objectStore("movements").add(movement);
    for (const [productId, quantity] of requested) {
      const product = selectedProducts.get(productId);
      if (!product) throw new Error("A selected product no longer exists.");
      const latestLine = [...lines].reverse().find((line) => line.productId === productId);
      if (!latestLine) throw new Error("A movement line is missing.");
      await products.put({
        ...product,
        stock: product.stock + (type === "in" ? quantity : -quantity),
        ...(type === "in"
          ? isOpeningStockMovement(movement) ? {} : { purchaseRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }
          : { saleRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }),
      });
    }
    await tx.objectStore("outbox").add({
      operation: "movement",
      entityId: movement.id,
      payload: {
        id: movement.id,
        type: movement.type,
        date: movement.date,
        reference: movement.reference,
        party: movement.party,
        partyState: movement.partyState,
        total: movement.total,
        lines: movement.lines,
      },
      status: "pending",
      error: null,
      createdAt: new Date().toISOString(),
    });
  });
  return getData(db);
}

async function updateMovement(
  id: string,
  input: LocalMovementInput,
): Promise<LocalInventoryData> {
  const movementId = requiredText(id, "Movement ID");
  const date = requiredText(input.date, "Date");
  const lines = normalizeLines(input.lines);
  const db = await openInventoryDatabase();
  const tx = db.transaction(["products", "movements", "outbox"], "readwrite");
  const products = tx.objectStore("products");
  const movements = tx.objectStore("movements");
  await runWriteTransaction(tx, async () => {
    const previous = await movements.get(movementId);
    if (!previous) throw new Error("The movement to edit was not found.");
    const affected = new Map<string, number>();
    for (const line of previous.lines) {
      affected.set(line.productId, (affected.get(line.productId) ?? 0)
        - (previous.type === "in" ? line.quantity : -line.quantity));
    }
    for (const line of lines) {
      affected.set(line.productId, (affected.get(line.productId) ?? 0)
        + (previous.type === "in" ? line.quantity : -line.quantity));
    }

    const nextProducts = new Map<string, LocalProduct>();
    for (const [productId, adjustment] of affected) {
      const product = await products.get(productId);
      if (!product) throw new Error("A product in this movement no longer exists.");
      const stock = product.stock + adjustment;
      if (stock < -1e-8) {
        throw new Error(`Not enough ${product.name} in stock. Available after this correction: ${Math.max(0, stock)} ${product.unit}.`);
      }
      nextProducts.set(productId, { ...product, stock: Math.max(0, stock) });
    }

    const reference = typeof input.reference === "string" ? input.reference.trim() : "";
    const party = typeof input.party === "string" ? input.party.trim() : "";
    const partyState = typeof input.partyState === "string" ? input.partyState.trim() : "";
    const movement: LocalMovement = {
      ...previous,
      date,
      reference,
      party,
      partyState,
      lines,
      total: movementTotal(lines),
      syncStatus: "pending",
    };
    await movements.put(movement);
    if (!(previous.type === "in" && isOpeningStockMovement(movement))) {
      for (const productId of new Set(lines.map((line) => line.productId))) {
        const product = nextProducts.get(productId);
        const latestLine = [...lines].reverse().find((line) => line.productId === productId);
        if (!product || !latestLine) throw new Error("A movement product could not be updated.");
        await products.put({
          ...product,
          ...(previous.type === "in"
            ? { purchaseRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }
            : { saleRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }),
        });
      }
    }
    for (const [productId, product] of nextProducts) {
      if (!lines.some((line) => line.productId === productId)) await products.put(product);
    }

    const [outboxRows, outboxKeys] = await Promise.all([
      tx.objectStore("outbox").getAll(),
      tx.objectStore("outbox").getAllKeys(),
    ]);
    const existingIndex = outboxRows.findIndex((item) =>
      item.operation === "movement" && item.entityId === movementId);
    const payload = {
      id: movement.id,
      type: movement.type,
      date: movement.date,
      reference: movement.reference,
      party: movement.party,
      partyState: movement.partyState,
      total: movement.total,
      lines: movement.lines,
      replaceExisting: true,
    };
    if (existingIndex >= 0) {
      const key = outboxKeys[existingIndex];
      if (typeof key !== "number") throw new Error("The browser sync queue has an invalid ID.");
      await tx.objectStore("outbox").put({
        ...outboxRows[existingIndex],
        payload,
        status: "pending",
        error: null,
        createdAt: new Date().toISOString(),
      }, key);
    } else {
      await tx.objectStore("outbox").add({
        operation: "movement",
        entityId: movementId,
        payload,
        status: "pending",
        error: null,
        createdAt: new Date().toISOString(),
      });
    }
  });
  return getData(db);
}

async function saveCloudConfig(config: CloudConfig): Promise<CloudConfig> {
  const normalized = normalizeConfig(config);
  const db = await openInventoryDatabase();
  const tx = db.transaction("settings", "readwrite");
  const settings = tx.objectStore("settings");
  await runWriteTransaction(tx, async () => {
    await Promise.all(Object.entries(cloudSettingKeys).map(([field, key]) =>
      settings.put({ key, value: normalized[field as keyof CloudConfig] })));
  });
  return normalized;
}

async function markOutbox(
  id: number,
  status: LocalSyncStatus,
  error: string | null = null,
): Promise<LocalInventoryData> {
  if (!["pending", "synced", "conflict"].includes(status)) throw new Error("Invalid sync status.");
  const db = await openInventoryDatabase();
  const tx = db.transaction(["outbox", "products", "movements"], "readwrite");
  await runWriteTransaction(tx, async () => {
    const outbox = tx.objectStore("outbox");
    const item = await outbox.get(id);
    if (!item) throw new Error("Sync queue entry was not found.");
    await outbox.put({ ...item, status, error }, id);

    if (item.operation === "product") {
      const product = await tx.objectStore("products").get(item.entityId);
      if (!product) throw new Error("The queued product was not found.");
      await tx.objectStore("products").put({ ...product, syncStatus: status });
    } else {
      const movement = await tx.objectStore("movements").get(item.entityId);
      if (!movement) throw new Error("The queued movement was not found.");
      await tx.objectStore("movements").put({ ...movement, syncStatus: status });
    }
  });
  return getData(db);
}

function productFromPayload(payload: Record<string, unknown>, id: string, status: LocalSyncStatus): LocalProduct {
  const product: LocalProduct = {
    id,
    name: requiredText(payload.name, "Product name"),
    hsn: typeof payload.hsn === "string" ? payload.hsn : "",
    unit: requiredText(payload.unit, "Unit"),
    piecesPerBox: validatePiecesPerBox(payload.piecesPerBox, requiredText(payload.unit, "Unit")),
    gstRate: finiteNumber(payload.gstRate ?? 0, "GST rate"),
    stock: 0,
    minStock: finiteNumber(payload.minStock, "Reorder level"),
    purchaseRate: finiteNumber(payload.purchaseRate ?? 0, "Purchase rate"),
    saleRate: finiteNumber(payload.saleRate ?? 0, "Sale rate"),
    syncStatus: status,
  };
  if ((product.gstRate ?? 0) > 100) throw new Error("GST rate must not exceed 100 percent.");
  return product;
}

function movementFromPayload(
  payload: Record<string, unknown>,
  id: string,
  status: LocalSyncStatus,
): LocalMovement {
  const type = payload.type;
  if (type !== "in" && type !== "out") throw new Error("A queued movement has an invalid type.");
  const lines = normalizeLines(payload.lines);
  return {
    id,
    type,
    date: requiredText(payload.date, "Movement date"),
    reference: typeof payload.reference === "string" ? payload.reference : "",
    party: typeof payload.party === "string" ? payload.party : "",
    partyState: typeof payload.partyState === "string" ? payload.partyState : "",
    lines,
    total: movementTotal(lines),
    syncStatus: status,
  };
}

async function replaceFromCloud(snapshot: CloudSnapshot): Promise<LocalInventoryData> {
  if (!snapshot || !Array.isArray(snapshot.products) || !Array.isArray(snapshot.movements)) {
    throw new Error("The cloud inventory response has an invalid format.");
  }
  const db = await openInventoryDatabase();
  const tx = db.transaction(["products", "movements", "outbox"], "readwrite");
  const products = tx.objectStore("products");
  const movements = tx.objectStore("movements");
  const outbox = tx.objectStore("outbox");
  await runWriteTransaction(tx, async () => {
    const [rows, keys] = await Promise.all([outbox.getAll(), outbox.getAllKeys()]);
    const queued = rows.map((row, index) => {
      const id = keys[index];
      if (typeof id !== "number") throw new Error("The browser sync queue has an invalid ID.");
      return { ...row, id };
    }).filter((item) => item.status === "pending" || item.status === "conflict");

    await Promise.all([products.clear(), movements.clear()]);
    for (const product of snapshot.products) await products.put({ ...product, syncStatus: "synced" });
    const cloudMovementIds = new Set(snapshot.movements.map((movement) => movement.id));
    for (const movement of snapshot.movements) await movements.put({ ...movement, syncStatus: "synced" });

    for (const item of queued) {
      if (item.operation === "product") {
        const existing = await products.get(item.entityId);
        if (existing) {
          await outbox.put({ ...item, status: "synced", error: null }, item.id);
          continue;
        }
        if (!isRecord(item.payload)) throw new Error("A queued product has invalid data.");
        await products.add(productFromPayload(item.payload, item.entityId, item.status));
        continue;
      }

      const movement = movementFromPayload(item.payload, item.entityId, item.status);
      if (cloudMovementIds.has(item.entityId)) {
        if (item.payload.replaceExisting !== true) {
          await outbox.put({ ...item, status: "synced", error: null }, item.id);
          continue;
        }
        const cloudMovement = snapshot.movements.find((entry) => entry.id === item.entityId);
        if (!cloudMovement) throw new Error("The cloud movement to update was not found.");
        const adjustments = new Map<string, number>();
        for (const line of cloudMovement.lines) {
          adjustments.set(line.productId, (adjustments.get(line.productId) ?? 0)
            + (cloudMovement.type === "in" ? -line.quantity : line.quantity));
        }
        for (const line of movement.lines) {
          adjustments.set(line.productId, (adjustments.get(line.productId) ?? 0)
            + (movement.type === "in" ? line.quantity : -line.quantity));
        }
        let conflict = "";
        for (const [productId, adjustment] of adjustments) {
          const product = await products.get(productId);
          if (!product) {
            conflict = "A product in the edited movement is not available in the cloud workspace.";
            break;
          }
          const stock = product.stock + adjustment;
          if (stock < -1e-8) {
            conflict = `The correction would leave ${product.name} stock below zero.`;
            break;
          }
        }
        if (conflict) {
          await movements.put({ ...movement, syncStatus: "conflict" });
          await outbox.put({ ...item, status: "conflict", error: conflict }, item.id);
          continue;
        }
        await movements.put({ ...movement, syncStatus: "pending" });
        for (const [productId, adjustment] of adjustments) {
          const product = await products.get(productId);
          if (!product) throw new Error("A product in the edited movement is not available.");
          await products.put({ ...product, stock: Math.max(0, product.stock + adjustment) });
        }
        continue;
      }

      const required = new Map<string, number>();
      for (const line of movement.lines) {
        required.set(line.productId, (required.get(line.productId) ?? 0) + line.quantity);
      }
      let conflict = "";
      for (const [productId, quantity] of required) {
        const product = await products.get(productId);
        if (!product) {
          conflict = "A product in this offline movement is not available in the cloud workspace.";
          break;
        }
        if (movement.type === "out" && quantity > product.stock) {
          conflict = `Only ${product.stock} ${product.unit} of ${product.name} are available in the cloud.`;
          break;
        }
      }

      const nextStatus: LocalSyncStatus = conflict
        ? "conflict"
        : item.status === "conflict"
          ? "pending"
          : item.status;
      await movements.add({ ...movement, syncStatus: nextStatus });
      if (conflict) {
        await outbox.put({ ...item, status: "conflict", error: conflict }, item.id);
        continue;
      }
      if (item.status === "conflict") {
        await outbox.put({ ...item, status: "pending", error: null }, item.id);
      }

      for (const [productId, quantity] of required) {
        const product = await products.get(productId);
        if (!product) throw new Error("A product in the offline movement is not available.");
        const latestLine = [...movement.lines].reverse().find((line) => line.productId === productId);
        if (!latestLine) throw new Error("A movement line is missing.");
        await products.put({
          ...product,
          stock: product.stock + (movement.type === "in" ? quantity : -quantity),
          ...(movement.type === "in"
            ? isOpeningStockMovement(movement) ? {} : { purchaseRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }
            : { saleRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }),
        });
      }
    }
  });
  return getData(db);
}

async function importLegacyData(value: unknown): Promise<LocalInventoryData> {
  if (!isRecord(value) || !Array.isArray(value.products) || !Array.isArray(value.movements)) {
    throw new Error("The previous inventory data has an invalid format and was not changed.");
  }
  const productIds = new Map<string, string>();
  const legacyProducts = value.products.map((entry) => {
    if (!isRecord(entry)) throw new Error("A previous product has invalid data.");
    const oldId = requiredText(entry.id, "Product ID");
    const product: LocalProduct = {
      id: crypto.randomUUID(),
      name: requiredText(entry.name, "Product name"),
      hsn: typeof entry.hsn === "string" ? entry.hsn : "",
      unit: requiredText(entry.unit, "Unit"),
      piecesPerBox: validatePiecesPerBox(entry.piecesPerBox, requiredText(entry.unit, "Unit")),
      gstRate: finiteNumber(entry.gstRate ?? 0, "GST rate"),
      stock: finiteNumber(entry.stock, "Stock"),
      minStock: finiteNumber(entry.minStock, "Reorder level"),
      purchaseRate: finiteNumber(entry.purchaseRate, "Purchase rate"),
      saleRate: finiteNumber(entry.saleRate, "Sale rate"),
      syncStatus: "pending",
    };
    if ((product.gstRate ?? 0) > 100) throw new Error("GST rate must not exceed 100 percent.");
    productIds.set(oldId, product.id);
    return product;
  });
  const legacyMovements: LocalMovement[] = value.movements.map((entry): LocalMovement => {
    if (!isRecord(entry) || (entry.type !== "in" && entry.type !== "out")) {
      throw new Error("A previous movement has an invalid type.");
    }
    const type: StockMovementType = entry.type;
    const lines = normalizeLines(entry.lines).map((line) => {
      const productId = productIds.get(line.productId);
      if (!productId) throw new Error("A previous movement refers to a product that does not exist.");
      return { ...line, productId };
    });
    return {
      id: crypto.randomUUID(),
      type,
      date: requiredText(entry.date, "Movement date"),
      reference: typeof entry.reference === "string" ? entry.reference : "",
      party: typeof entry.party === "string" ? entry.party : "",
      partyState: typeof entry.partyState === "string" ? entry.partyState : "",
      lines,
      total: movementTotal(lines),
      syncStatus: "pending" as const,
    };
  });

  const db = await openInventoryDatabase();
  const tx = db.transaction(["products", "movements", "outbox"], "readwrite");
  const products = tx.objectStore("products");
  await runWriteTransaction(tx, async () => {
    if ((await products.count()) > 0) {
      throw new Error("Local inventory already exists; previous browser data was not imported.");
    }
    for (const product of legacyProducts) {
      await products.add({ ...product, stock: 0 });
      await tx.objectStore("outbox").add({
        operation: "product",
        entityId: product.id,
        payload: {
          id: product.id,
          name: product.name,
          hsn: product.hsn,
          unit: product.unit,
          piecesPerBox: product.piecesPerBox,
          gstRate: product.gstRate,
          minStock: product.minStock,
          purchaseRate: product.purchaseRate,
          saleRate: product.saleRate,
        },
        status: "pending",
        error: null,
        createdAt: new Date().toISOString(),
      });
    }
    for (const movement of legacyMovements) {
      const required = new Map<string, number>();
      for (const line of movement.lines) {
        required.set(line.productId, (required.get(line.productId) ?? 0) + line.quantity);
      }
      if (movement.type === "out") {
        for (const [productId, quantity] of required) {
          const product = await products.get(productId);
          if (!product) throw new Error("A previous movement refers to a missing product.");
          if (quantity > product.stock) {
            throw new Error(`Previous movement history would make ${product.name} stock negative; data was not imported.`);
          }
        }
      }
      await tx.objectStore("movements").add(movement);
      for (const [productId, quantity] of required) {
        const product = await products.get(productId);
        const latestLine = [...movement.lines].reverse().find((line) => line.productId === productId);
        if (!product || !latestLine) throw new Error("A previous movement refers to a missing product.");
        await products.put({
          ...product,
          stock: product.stock + (movement.type === "in" ? quantity : -quantity),
          ...(movement.type === "in"
            ? isOpeningStockMovement(movement) ? {} : { purchaseRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }
            : { saleRate: latestLine.rate, gstRate: latestLine.gstRate ?? 0 }),
        });
      }
      await tx.objectStore("outbox").add({
        operation: "movement",
        entityId: movement.id,
        payload: {
          id: movement.id,
          type: movement.type,
          date: movement.date,
          reference: movement.reference,
          party: movement.party,
          partyState: movement.partyState,
          total: movement.total,
          lines: movement.lines,
        },
        status: "pending",
        error: null,
        createdAt: new Date().toISOString(),
      });
    }
    const finalProducts = await products.getAll();
    for (const product of legacyProducts) {
      const imported = finalProducts.find((item) => item.id === product.id);
      if (!imported || Math.abs(imported.stock - product.stock) > 1e-8) {
        throw new Error(`Previous stock history for ${product.name} does not match its saved quantity; data was not imported.`);
      }
    }
  });
  return getData(db);
}

export async function createWebStockApi(): Promise<StockApi> {
  await openInventoryDatabase();
  return {
    getInitialState: async () => ({
      data: await getData(),
      config: await getConfig(),
    }),
    addProduct,
    recordMovement,
    updateMovement,
    saveCloudConfig,
    listOutbox,
    markOutbox,
    replaceFromCloud,
    importLegacyData,
  };
}
