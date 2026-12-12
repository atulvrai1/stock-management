const Database = require("better-sqlite3");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function openDatabase(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const db = new Database(path.join(directory, "stock-management.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      hsn TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL,
      stock REAL NOT NULL DEFAULT 0 CHECK(stock >= 0),
      min_stock REAL NOT NULL DEFAULT 0 CHECK(min_stock >= 0),
      purchase_rate REAL NOT NULL DEFAULT 0 CHECK(purchase_rate >= 0),
      sale_rate REAL NOT NULL DEFAULT 0 CHECK(sale_rate >= 0),
      sync_status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS movements (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('in', 'out')),
      date TEXT NOT NULL,
      reference TEXT NOT NULL DEFAULT '',
      party TEXT NOT NULL DEFAULT '',
      total REAL NOT NULL CHECK(total >= 0),
      sync_status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS movement_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity REAL NOT NULL CHECK(quantity > 0),
      rate REAL NOT NULL CHECK(rate >= 0),
      discount REAL NOT NULL DEFAULT 0 CHECK(discount >= 0 AND discount <= 100)
    );

    CREATE TABLE IF NOT EXISTS sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation TEXT NOT NULL CHECK(operation IN ('product', 'movement')),
      entity_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'synced', 'conflict')),
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS sync_outbox_status_idx ON sync_outbox(status, id);

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

function finiteNumber(value, label, minimum = 0) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum) {
    throw new Error(`${label} must be ${minimum === 0 ? "zero or more" : "greater than zero"}.`);
  }
  return number;
}

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required.`);
  }
  return value.trim();
}

function productFromRow(row) {
  return {
    id: row.id,
    name: row.name,
    hsn: row.hsn,
    unit: row.unit,
    stock: row.stock,
    minStock: row.min_stock,
    purchaseRate: row.purchase_rate,
    saleRate: row.sale_rate,
    syncStatus: row.sync_status,
  };
}

function getData(db) {
  const products = db.prepare("SELECT * FROM products ORDER BY name COLLATE NOCASE").all();
  const movementRows = db.prepare("SELECT * FROM movements ORDER BY date DESC, rowid DESC").all();
  const lineRows = db.prepare("SELECT movement_id, product_id, quantity, rate, discount FROM movement_lines").all();
  const linesByMovement = new Map();
  for (const row of lineRows) {
    const lines = linesByMovement.get(row.movement_id) ?? [];
    lines.push({
      productId: row.product_id,
      quantity: row.quantity,
      rate: row.rate,
      discount: row.discount,
    });
    linesByMovement.set(row.movement_id, lines);
  }

  return {
    products: products.map(productFromRow),
    movements: movementRows.map((row) => ({
      id: row.id,
      type: row.type,
      date: row.date,
      reference: row.reference,
      party: row.party,
      total: row.total,
      syncStatus: row.sync_status,
      lines: linesByMovement.get(row.id) ?? [],
    })),
  };
}

function getConfig(db) {
  const rows = db.prepare("SELECT key, value FROM app_settings WHERE key LIKE 'cloud.%'").all();
  const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  return {
    supabaseUrl: values["cloud.url"] ?? "",
    supabaseAnonKey: values["cloud.anonKey"] ?? "",
    organizationId: values["cloud.organizationId"] ?? "",
  };
}

function saveConfig(db, config) {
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
  if (hasAnyValue) {
    let url;
    try {
      url = new URL(normalized.supabaseUrl);
    } catch {
      throw new Error("Enter a valid Supabase project URL.");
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
      let payload;
      try {
        payload = JSON.parse(Buffer.from(tokenParts[1], "base64url").toString("utf8"));
      } catch {
        throw new Error("The Supabase key is not a valid anon/public key.");
      }
      if (payload.role === "service_role") {
        throw new Error("A service-role key cannot be used in the desktop app. Use the anon or publishable key.");
      }
    }
  }

  const upsert = db.prepare("INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const transaction = db.transaction((value) => {
    upsert.run("cloud.url", value.supabaseUrl);
    upsert.run("cloud.anonKey", value.supabaseAnonKey);
    upsert.run("cloud.organizationId", value.organizationId);
  });
  transaction(normalized);
  return getConfig(db);
}

function addOutbox(db, operation, entityId, payload) {
  db.prepare("INSERT INTO sync_outbox(operation, entity_id, payload) VALUES (?, ?, ?)")
    .run(operation, entityId, JSON.stringify(payload));
}

function addProduct(db, input) {
  const product = {
    id: randomUUID(),
    name: requiredText(input.name, "Product name"),
    hsn: typeof input.hsn === "string" ? input.hsn.trim() : "",
    unit: requiredText(input.unit, "Unit"),
    minStock: finiteNumber(input.minStock, "Reorder level"),
    purchaseRate: finiteNumber(input.purchaseRate ?? 0, "Purchase rate"),
    saleRate: finiteNumber(input.saleRate ?? 0, "Sale rate"),
  };
  const transaction = db.transaction(() => {
    db.prepare(`
      INSERT INTO products(id, name, hsn, unit, stock, min_stock, purchase_rate, sale_rate, sync_status)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'pending')
    `).run(product.id, product.name, product.hsn, product.unit, product.minStock, product.purchaseRate, product.saleRate);
    addOutbox(db, "product", product.id, product);
  });
  transaction();
  return getData(db);
}

function normalizeLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error("Add at least one product line.");
  }
  return lines.map((line) => ({
    productId: requiredText(line.productId, "Product"),
    quantity: finiteNumber(line.quantity, "Quantity", Number.MIN_VALUE),
    rate: finiteNumber(line.rate, "Rate"),
    discount: finiteNumber(line.discount ?? 0, "Discount"),
  })).map((line) => {
    if (line.discount > 100) throw new Error("Discount must not exceed 100 percent.");
    return line;
  });
}

function movementTotal(lines) {
  return lines.reduce((sum, line) => sum + line.quantity * line.rate * (1 - line.discount / 100), 0);
}

function recordMovement(db, type, input) {
  if (type !== "in" && type !== "out") throw new Error("Movement type must be stock in or stock out.");
  const date = requiredText(input.date, "Date");
  const lines = normalizeLines(input.lines);
  const movement = {
    id: randomUUID(),
    type,
    date,
    reference: typeof input.reference === "string" ? input.reference.trim() : "",
    party: typeof input.party === "string" ? input.party.trim() : "",
    lines,
    total: movementTotal(lines),
  };

  const transaction = db.transaction(() => {
    const requested = new Map();
    for (const line of lines) {
      requested.set(line.productId, (requested.get(line.productId) ?? 0) + line.quantity);
    }

    const selectedProducts = new Map();
    for (const productId of requested.keys()) {
      const product = db.prepare("SELECT id, name, unit, stock FROM products WHERE id = ?").get(productId);
      if (!product) throw new Error("A selected product no longer exists.");
      selectedProducts.set(productId, product);
    }

    if (type === "out") {
      for (const [productId, quantity] of requested) {
        const product = selectedProducts.get(productId);
        if (quantity > product.stock) {
          throw new Error(`Not enough ${product.name} in stock. Available: ${product.stock} ${product.unit}.`);
        }
      }
    }

    db.prepare(`
      INSERT INTO movements(id, type, date, reference, party, total, sync_status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `).run(movement.id, movement.type, movement.date, movement.reference, movement.party, movement.total);

    const insertLine = db.prepare(`
      INSERT INTO movement_lines(movement_id, product_id, quantity, rate, discount)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const line of lines) {
      insertLine.run(movement.id, line.productId, line.quantity, line.rate, line.discount);
    }

    for (const [productId, quantity] of requested) {
      const latestLine = [...lines].reverse().find((line) => line.productId === productId);
      if (type === "in") {
        db.prepare("UPDATE products SET stock = stock + ?, purchase_rate = ? WHERE id = ?")
          .run(quantity, latestLine.rate, productId);
      } else {
        db.prepare("UPDATE products SET stock = stock - ?, sale_rate = ? WHERE id = ?")
          .run(quantity, latestLine.rate, productId);
      }
    }

    addOutbox(db, "movement", movement.id, movement);
  });
  transaction();
  return getData(db);
}

function insertProduct(db, product, syncStatus) {
  db.prepare(`
    INSERT INTO products(id, name, hsn, unit, stock, min_stock, purchase_rate, sale_rate, sync_status)
    VALUES (@id, @name, @hsn, @unit, @stock, @minStock, @purchaseRate, @saleRate, @syncStatus)
  `).run({
    id: product.id,
    name: product.name,
    hsn: product.hsn ?? "",
    unit: product.unit,
    stock: product.stock ?? 0,
    minStock: product.minStock ?? 0,
    purchaseRate: product.purchaseRate ?? 0,
    saleRate: product.saleRate ?? 0,
    syncStatus,
  });
}

function insertMovement(db, movement, syncStatus) {
  db.prepare(`
    INSERT INTO movements(id, type, date, reference, party, total, sync_status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(movement.id, movement.type, movement.date, movement.reference ?? "", movement.party ?? "", movement.total, syncStatus);

  const insertLine = db.prepare(`
    INSERT INTO movement_lines(movement_id, product_id, quantity, rate, discount)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const line of movement.lines) {
    insertLine.run(movement.id, line.productId, line.quantity, line.rate, line.discount ?? 0);
  }
}

function listOutbox(db, includeConflicts = false) {
  const statuses = includeConflicts ? "('pending', 'conflict')" : "('pending')";
  return db.prepare(`
    SELECT id, operation, entity_id AS entityId, payload, status, error, created_at AS createdAt
    FROM sync_outbox WHERE status IN ${statuses} ORDER BY id
  `).all().map((row) => ({ ...row, payload: JSON.parse(row.payload) }));
}

function markOutbox(db, id, status, error = null) {
  if (!["pending", "synced", "conflict"].includes(status)) throw new Error("Invalid sync status.");
  const transaction = db.transaction(() => {
    const row = db.prepare("SELECT operation, entity_id FROM sync_outbox WHERE id = ?").get(id);
    if (!row) throw new Error("Sync queue entry was not found.");
    db.prepare("UPDATE sync_outbox SET status = ?, error = ? WHERE id = ?").run(status, error, id);
    const table = row.operation === "product" ? "products" : "movements";
    db.prepare(`UPDATE ${table} SET sync_status = ? WHERE id = ?`).run(status, row.entity_id);
  });
  transaction();
  return getData(db);
}

function replaceFromCloud(db, snapshot) {
  if (!snapshot || !Array.isArray(snapshot.products) || !Array.isArray(snapshot.movements)) {
    throw new Error("The cloud inventory response has an invalid format.");
  }
  const transaction = db.transaction(() => {
    const queued = db.prepare(`
      SELECT id, operation, entity_id, payload, status
      FROM sync_outbox WHERE status IN ('pending', 'conflict') ORDER BY id
    `).all().map((row) => ({ ...row, payload: JSON.parse(row.payload) }));

    db.prepare("DELETE FROM movements").run();
    db.prepare("DELETE FROM products").run();

    for (const product of snapshot.products) insertProduct(db, product, "synced");
    const cloudMovementIds = new Set(snapshot.movements.map((movement) => movement.id));
    for (const movement of snapshot.movements) insertMovement(db, movement, "synced");

    for (const item of queued) {
      if (item.operation === "product") {
        const existing = db.prepare("SELECT id FROM products WHERE id = ?").get(item.entity_id);
        if (existing) {
          db.prepare("UPDATE sync_outbox SET status = 'synced', error = NULL WHERE id = ?").run(item.id);
          continue;
        }
        const product = item.payload;
        insertProduct(db, {
          ...product,
          stock: 0,
        }, item.status);
        continue;
      }

      const movement = item.payload;
      if (cloudMovementIds.has(item.entity_id)) {
        db.prepare("UPDATE sync_outbox SET status = 'synced', error = NULL WHERE id = ?").run(item.id);
        continue;
      }

      const required = new Map();
      for (const line of movement.lines) {
        required.set(line.productId, (required.get(line.productId) ?? 0) + line.quantity);
      }
      let conflict = "";
      for (const [productId, quantity] of required) {
        const product = db.prepare("SELECT name, unit, stock FROM products WHERE id = ?").get(productId);
        if (!product) {
          conflict = "A product in this offline movement is not available in the cloud workspace.";
          break;
        }
        if (movement.type === "out" && quantity > product.stock) {
          conflict = `Only ${product.stock} ${product.unit} of ${product.name} are available in the cloud.`;
          break;
        }
      }

      const nextStatus = conflict ? "conflict" : item.status === "conflict" ? "pending" : item.status;
      insertMovement(db, movement, nextStatus);
      if (conflict) {
        db.prepare("UPDATE sync_outbox SET status = 'conflict', error = ? WHERE id = ?").run(conflict, item.id);
        continue;
      }
      if (item.status === "conflict") {
        db.prepare("UPDATE sync_outbox SET status = 'pending', error = NULL WHERE id = ?").run(item.id);
      }

      for (const [productId, quantity] of required) {
        const latestLine = [...movement.lines].reverse().find((line) => line.productId === productId);
        const direction = movement.type === "in" ? "+" : "-";
        const rateColumn = movement.type === "in" ? "purchase_rate" : "sale_rate";
        db.prepare(`UPDATE products SET stock = stock ${direction} ?, ${rateColumn} = ? WHERE id = ?`)
          .run(quantity, latestLine.rate, productId);
      }
    }
  });
  transaction();
  return getData(db);
}

function importLegacyData(db, legacy) {
  if (
    !legacy ||
    !Array.isArray(legacy.products) ||
    !Array.isArray(legacy.movements)
  ) {
    throw new Error("The previous inventory data has an invalid format and was not changed.");
  }

  const existing = db.prepare("SELECT COUNT(*) AS count FROM products").get().count;
  if (existing > 0) throw new Error("Local inventory already exists; legacy data was not imported.");

  const productIds = new Map();
  const products = legacy.products.map((product) => {
    const id = randomUUID();
    productIds.set(product.id, id);
    return {
      id,
      name: requiredText(product.name, "Product name"),
      hsn: typeof product.hsn === "string" ? product.hsn : "",
      unit: requiredText(product.unit, "Unit"),
      stock: finiteNumber(product.stock, "Stock"),
      minStock: finiteNumber(product.minStock, "Reorder level"),
      purchaseRate: finiteNumber(product.purchaseRate, "Purchase rate"),
      saleRate: finiteNumber(product.saleRate, "Sale rate"),
    };
  });

  const movements = legacy.movements.map((movement) => {
    if (movement.type !== "in" && movement.type !== "out") throw new Error("A previous movement has an invalid type.");
    const lines = normalizeLines(movement.lines).map((line) => {
      const productId = productIds.get(line.productId);
      if (!productId) throw new Error("A previous movement refers to a product that does not exist.");
      return { ...line, productId };
    });
    return {
      id: randomUUID(),
      type: movement.type,
      date: requiredText(movement.date, "Movement date"),
      reference: typeof movement.reference === "string" ? movement.reference : "",
      party: typeof movement.party === "string" ? movement.party : "",
      lines,
      total: movementTotal(lines),
    };
  });

  const transaction = db.transaction(() => {
    for (const product of products) {
      insertProduct(db, { ...product, stock: 0 }, "pending");
      addOutbox(db, "product", product.id, product);
    }

    const ordered = movements;
    for (const movement of ordered) {
      const required = new Map();
      for (const line of movement.lines) {
        required.set(line.productId, (required.get(line.productId) ?? 0) + line.quantity);
      }
      if (movement.type === "out") {
        for (const [productId, quantity] of required) {
          const product = db.prepare("SELECT name, unit, stock FROM products WHERE id = ?").get(productId);
          if (quantity > product.stock) {
            throw new Error(`Previous movement history would make ${product.name} stock negative; data was not imported.`);
          }
        }
      }
      insertMovement(db, movement, "pending");
      for (const [productId, quantity] of required) {
        const latestLine = [...movement.lines].reverse().find((line) => line.productId === productId);
        if (movement.type === "in") {
          db.prepare("UPDATE products SET stock = stock + ?, purchase_rate = ? WHERE id = ?")
            .run(quantity, latestLine.rate, productId);
        } else {
          db.prepare("UPDATE products SET stock = stock - ?, sale_rate = ? WHERE id = ?")
            .run(quantity, latestLine.rate, productId);
        }
      }
      addOutbox(db, "movement", movement.id, movement);
    }

    for (const product of products) {
      const replayed = db.prepare("SELECT stock FROM products WHERE id = ?").get(product.id);
      if (Math.abs(replayed.stock - product.stock) > 1e-8) {
        throw new Error(`Previous stock history for ${product.name} does not match its saved quantity; data was not imported.`);
      }
    }
  });
  transaction();
  return getData(db);
}

module.exports = {
  addProduct,
  getConfig,
  getData,
  importLegacyData,
  listOutbox,
  markOutbox,
  openDatabase,
  recordMovement,
  replaceFromCloud,
  saveConfig,
};
