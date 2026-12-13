import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Boxes,
  Check,
  Cloud,
  ChevronDown,
  CircleAlert,
  ClipboardList,
  IndianRupee,
  LayoutDashboard,
  LogIn,
  LogOut,
  Pencil,
  Printer,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShoppingBag,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import {
  buildPartyLedger,
  buildPartyOutstandingSummary,
  getMovementDueAmount,
  getPartyNames,
  type PartyLedgerKind,
} from "./partyLedger";

type MovementType = StockMovementType;
type Page = "overview" | "products" | "availability" | "in" | "out" | "history";
type Product = LocalProduct;
type MovementLine = LocalMovementLine;
type Movement = LocalMovement;
type SavedData = LocalInventoryData;

const emptyData: SavedData = { products: [], movements: [] };
const emptyCloudConfig: CloudConfig = { supabaseUrl: "", supabaseAnonKey: "", organizationId: "" };
type BusinessSettings = { name: string; address: string; gstin: string; state: string; stateCode: string };
const emptyBusinessSettings: BusinessSettings = {
  name: "SHREE KHATU SHYAM ENTERPRISES",
  address: "C/O.SRI ARBIND KUMAR SAH, SORA KOTHI VILLAGE,\nRUIYA MAHADEV, FATUHA PO, FATWAH, PATNA, BIHAR",
  gstin: "10NERPK7211D1ZL",
  state: "Bihar",
  stateCode: "10",
};
const businessSettingsStorageKey = "stock-management-business-settings";

function readBusinessSettings(): BusinessSettings {
  const raw = window.localStorage.getItem(businessSettingsStorageKey);
  if (!raw) return emptyBusinessSettings;
  const value: unknown = JSON.parse(raw);
  if (
    !value || typeof value !== "object"
    || !("name" in value) || typeof value.name !== "string"
    || !("address" in value) || typeof value.address !== "string"
    || !("gstin" in value) || typeof value.gstin !== "string"
    || !("state" in value) || typeof value.state !== "string"
    || ("stateCode" in value && typeof value.stateCode !== "string")
  ) {
    throw new Error("Saved seller invoice details are invalid. Re-enter them in invoice settings.");
  }
  return {
    name: value.name,
    address: value.address,
    gstin: value.gstin,
    state: value.state,
    stateCode: "stateCode" in value && typeof value.stateCode === "string" ? value.stateCode : "",
  };
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred.";
}

function createSupabaseClient(config: CloudConfig): SupabaseClient | null {
  if (!config.supabaseUrl || !config.supabaseAnonKey) return null;
  const parsedUrl = new URL(config.supabaseUrl);
  if (parsedUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsedUrl.hostname)) {
    throw new Error("Use an HTTPS Supabase URL, except for a local development server.");
  }
  if (config.supabaseAnonKey.startsWith("sb_secret_")) {
    throw new Error("A secret key cannot be used in the desktop app. Use the anon or publishable key.");
  }
  const tokenParts = config.supabaseAnonKey.split(".");
  if (tokenParts.length === 3) {
    try {
      const encodedPayload = tokenParts[1].replace(/-/g, "+").replace(/_/g, "/");
      const paddedPayload = encodedPayload.padEnd(Math.ceil(encodedPayload.length / 4) * 4, "=");
      const payload = JSON.parse(atob(paddedPayload));
      if (payload.role === "service_role") {
        throw new Error("A service-role key cannot be used in the desktop app. Use the anon or publishable key.");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("service-role")) throw error;
      throw new Error("The Supabase key is not a valid anon/public key.");
    }
  }
  return createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
}

async function fetchCloudSnapshot(client: SupabaseClient, organizationId: string): Promise<CloudSnapshot> {
  const { data: userData, error: userError } = await client.auth.getUser();
  if (userError) throw userError;
  if (!userData.user) throw new Error("Sign in to the Supabase account for this organization.");
  const { data: membership, error: membershipError } = await client
    .from("organization_members")
    .select("organization_id")
    .eq("organization_id", organizationId)
    .eq("user_id", userData.user.id)
    .maybeSingle();
  if (membershipError) throw membershipError;
  if (!membership) throw new Error("This account is not a member of the configured organization.");

  const [productsResponse, movementsResponse, linesResponse] = await Promise.all([
    client.from("products")
      .select("id, name, hsn, unit, pieces_per_box, gst_rate, stock, min_stock, purchase_rate, sale_rate")
      .eq("organization_id", organizationId),
    client.from("stock_movements")
      .select("id, type, movement_date, reference, party, party_state, consignee, payment_mode, other_payment_method, amount_paid, payment_history, credit_note_no, e_way_bill_no, original_invoice_no, original_invoice_date, other_references, buyer_order_no, buyer_order_date, dispatch_doc_no, dispatched_through, destination, terms_of_delivery, total")
      .eq("organization_id", organizationId)
      .order("movement_date", { ascending: false }),
    client.from("stock_movement_lines")
      .select("movement_id, product_id, quantity, rate, discount, gst_rate, entry_quantity, entry_unit, entry_rate")
      .eq("organization_id", organizationId),
  ]);
  if (productsResponse.error) throw productsResponse.error;
  if (movementsResponse.error) {
    if (movementsResponse.error.code === "42703" || movementsResponse.error.message.includes("payment_history")) {
      throw new Error("Run supabase/payment-history-migration.sql in Supabase SQL Editor before syncing date-wise payment history.");
    }
    throw movementsResponse.error;
  }
  if (linesResponse.error) throw linesResponse.error;

  const linesByMovement = new Map<string, LocalMovementLine[]>();
  for (const row of linesResponse.data ?? []) {
    const lines = linesByMovement.get(row.movement_id) ?? [];
    lines.push({
      productId: row.product_id,
      quantity: Number(row.quantity),
      rate: Number(row.rate),
      discount: Number(row.discount),
      gstRate: Number(row.gst_rate ?? 0),
      ...(row.entry_quantity == null ? {} : { entryQuantity: Number(row.entry_quantity) }),
      ...(row.entry_unit == null ? {} : { entryUnit: row.entry_unit }),
      ...(row.entry_rate == null ? {} : { entryRate: Number(row.entry_rate) }),
    });
    linesByMovement.set(row.movement_id, lines);
  }

  return {
    products: (productsResponse.data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      hsn: row.hsn,
      unit: row.unit,
      piecesPerBox: row.pieces_per_box == null ? null : Number(row.pieces_per_box),
      gstRate: Number(row.gst_rate ?? 0),
      stock: Number(row.stock),
      minStock: Number(row.min_stock),
      purchaseRate: Number(row.purchase_rate),
      saleRate: Number(row.sale_rate),
      syncStatus: "synced",
    })),
    movements: (movementsResponse.data ?? []).map((row) => ({
      id: row.id,
      type: row.type,
      date: row.movement_date,
      reference: row.reference,
      party: row.party,
      partyState: row.party_state ?? "",
      consignee: row.consignee ?? "",
      paymentMode: row.payment_mode ?? "",
      otherPaymentMethod: row.other_payment_method ?? "",
      amountPaid: Number(row.amount_paid ?? Math.round(Number(row.total))),
      paymentHistory: normalizeCloudPaymentHistory(row.payment_history),
      creditNoteNo: row.credit_note_no ?? "",
      eWayBillNo: row.e_way_bill_no ?? "",
      originalInvoiceNo: row.original_invoice_no ?? "",
      originalInvoiceDate: row.original_invoice_date ?? "",
      otherReferences: row.other_references ?? "",
      buyerOrderNo: row.buyer_order_no ?? "",
      buyerOrderDate: row.buyer_order_date ?? "",
      dispatchDocNo: row.dispatch_doc_no ?? "",
      dispatchedThrough: row.dispatched_through ?? "",
      destination: row.destination ?? "",
      termsOfDelivery: row.terms_of_delivery ?? "",
      total: Number(row.total),
      syncStatus: "synced",
      lines: linesByMovement.get(row.id) ?? [],
    })),
  };
}

function isPermanentSyncError(error: { code?: string; status?: number }): boolean {
  return ["P0001", "23503", "23514", "22P02"].includes(error.code ?? "")
    || error.status === 400;
}

function normalizeCloudPaymentHistory(value: unknown): LocalPaymentHistoryEntry[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("Cloud payment history is invalid.");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("A cloud payment history entry is invalid.");
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim() || typeof record.date !== "string" || !record.date.trim()) {
      throw new Error("A cloud payment history entry is missing its ID or date.");
    }
    const amount = Number(record.amount);
    if (!Number.isFinite(amount) || Math.abs(amount) < 1e-8) {
      throw new Error("A cloud payment history entry has an invalid amount.");
    }
    const paymentMode = typeof record.paymentMode === "string" ? record.paymentMode.trim().toLowerCase() : "";
    if (!["", "upi", "cash", "other"].includes(paymentMode)) {
      throw new Error("A cloud payment history entry has an invalid payment mode.");
    }
    if (record.entryType != null && !["balance_adjustment", "account_payment"].includes(String(record.entryType))) {
      throw new Error("A cloud payment history entry has an invalid entry type.");
    }
    if (record.note != null && typeof record.note !== "string") {
      throw new Error("A cloud payment history note must be text.");
    }
    return {
      id: record.id.trim(),
      date: record.date.trim(),
      amount: Math.round((amount + Number.EPSILON) * 100) / 100,
      paymentMode: paymentMode as LocalPaymentMode,
      otherPaymentMethod: typeof record.otherPaymentMethod === "string" ? record.otherPaymentMethod.trim() : "",
      ...(record.entryType === "balance_adjustment" ? { entryType: "balance_adjustment" as const } : {}),
      ...(record.entryType === "account_payment" ? { entryType: "account_payment" as const } : {}),
      ...(typeof record.note === "string" ? { note: record.note.trim() } : {}),
    };
  });
}

async function sendOutboxItem(
  client: SupabaseClient,
  organizationId: string,
  item: LocalOutboxItem,
): Promise<void> {
  if (item.operation === "product") {
    const product = item.payload as Partial<Product>;
    const productDetails = {
      name: product.name,
      hsn: product.hsn ?? "",
      unit: product.unit,
      pieces_per_box: product.piecesPerBox ?? null,
      gst_rate: product.gstRate ?? 0,
      min_stock: product.minStock,
      purchase_rate: product.purchaseRate ?? 0,
      sale_rate: product.saleRate ?? 0,
    };
    if (!product.id) throw new Error("A queued product has no ID.");
    if (item.payload.replaceExisting === true) {
      const { data, error } = await client.from("products").update(productDetails)
        .eq("id", product.id)
        .eq("organization_id", organizationId)
        .select("id")
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("The product to update was not found in the cloud workspace.");
    } else {
      const { error } = await client.from("products").upsert({
        id: product.id,
        organization_id: organizationId,
        ...productDetails,
      }, { onConflict: "id", ignoreDuplicates: true });
      if (error) throw error;
    }
    return;
  }

  const movement = item.payload as Partial<Movement>;
  if (!movement.id || !movement.type || !movement.date || !movement.lines) {
    throw new Error("A queued stock movement has invalid data.");
  }
  const replaceExisting = item.payload.replaceExisting === true;
  const { error } = await client.rpc("record_stock_movement", {
    p_organization_id: organizationId,
    p_id: movement.id,
    p_type: movement.type,
    p_date: movement.date,
    p_reference: movement.reference ?? "",
    p_party: movement.party ?? "",
    p_party_state: movement.partyState ?? "",
    p_replace_existing: replaceExisting,
    p_consignee: movement.consignee ?? "",
    p_invoice_details: {
      payment_mode: movement.paymentMode ?? "",
      other_payment_method: movement.otherPaymentMethod ?? "",
      amount_paid: movement.amountPaid ?? 0,
      credit_note_no: movement.creditNoteNo ?? "",
      e_way_bill_no: movement.eWayBillNo ?? "",
      original_invoice_no: movement.originalInvoiceNo ?? "",
      original_invoice_date: movement.originalInvoiceDate ?? "",
      other_references: movement.otherReferences ?? "",
      buyer_order_no: movement.buyerOrderNo ?? "",
      buyer_order_date: movement.buyerOrderDate ?? "",
      dispatch_doc_no: movement.dispatchDocNo ?? "",
      dispatched_through: movement.dispatchedThrough ?? "",
      destination: movement.destination ?? "",
      terms_of_delivery: movement.termsOfDelivery ?? "",
    },
    p_lines: movement.lines.map((line) => ({
      product_id: line.productId,
      quantity: line.quantity,
      rate: line.rate,
      discount: line.discount,
      gst_rate: line.gstRate ?? 0,
      entry_quantity: line.entryQuantity ?? null,
      entry_unit: line.entryUnit ?? null,
      entry_rate: line.entryRate ?? null,
    })),
  });
  if (error) throw error;

  if (Array.isArray(movement.paymentHistory)) {
    const { error: paymentHistoryError } = await client.rpc("set_stock_movement_payment_history", {
      p_organization_id: organizationId,
      p_id: movement.id,
      p_payment_history: movement.paymentHistory,
    });
    if (paymentHistoryError) {
      if (paymentHistoryError.code === "PGRST202" || paymentHistoryError.message.includes("set_stock_movement_payment_history")) {
        throw new Error("Run supabase/payment-history-migration.sql in Supabase SQL Editor before syncing date-wise payment history.");
      }
      throw paymentHistoryError;
    }
  }
}

function currency(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(value);
}

function amountInWords(value: number): string {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
  const teens = ["Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const scales = ["", "Thousand", "Lakh", "Crore", "Arab", "Kharab", "Neel", "Padma"];

  function underThousand(number: number): string {
    const words: string[] = [];
    if (number >= 100) {
      words.push(`${ones[Math.floor(number / 100)]} Hundred`);
      number %= 100;
    }
    if (number >= 20) {
      words.push(tens[Math.floor(number / 10)]);
      number %= 10;
    } else if (number >= 10) {
      words.push(teens[number - 10]);
      return words.join(" ");
    }
    if (number > 0) words.push(ones[number]);
    return words.join(" ");
  }

  let remainder = Math.round(Math.abs(value));
  if (!Number.isSafeInteger(remainder)) {
    throw new RangeError("Total amount is too large to convert to words.");
  }
  if (remainder === 0) return "Rupees Zero Only";

  const groups: string[] = [];
  let scaleIndex = 0;
  while (remainder > 0) {
    const groupSize = scaleIndex === 0 ? 1000 : 100;
    const group = remainder % groupSize;
    if (group > 0) {
      const scale = scales[scaleIndex];
      if (scale === undefined) throw new RangeError("Total amount is too large to convert to words.");
      groups.unshift([underThousand(group), scale].filter(Boolean).join(" "));
    }
    remainder = Math.floor(remainder / groupSize);
    scaleIndex += 1;
  }

  return `Rupees ${value < 0 ? "Minus " : ""}${groups.join(" ")} Only`;
}

function amountForLine(line: MovementLine): number {
  return taxableAmountForLine(line) + gstAmountForLine(line);
}

function allocateMovementDueToLines(movement: Movement): { lineAmounts: number[]; unallocatedAmount: number } {
  const dueCents = Math.round(getMovementDueAmount(movement) * 100);
  const weights = movement.lines.map((line) => Math.max(0, amountForLine(line)));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight === 0) {
    return { lineAmounts: weights.map(() => 0), unallocatedAmount: dueCents / 100 };
  }

  let cumulativeWeight = 0;
  let allocatedCents = 0;
  const lineAmounts = weights.map((weight, index) => {
    cumulativeWeight += weight;
    const lineCents = index === weights.length - 1
      ? dueCents - allocatedCents
      : Math.round(dueCents * cumulativeWeight / totalWeight) - allocatedCents;
    allocatedCents += lineCents;
    return lineCents / 100;
  });
  return { lineAmounts, unallocatedAmount: 0 };
}

function taxableAmountForLine(line: MovementLine): number {
  return line.quantity * line.rate * (1 - line.discount / 100);
}

function gstAmountForLine(line: MovementLine): number {
  return taxableAmountForLine(line) * (line.gstRate ?? 0) / 100;
}

function roundCurrency(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function normalizeNumericDraft(value: string): string {
  return value.replace(/^0+(?=\d)/, "").replace(/^0+(?=\.)/, "0");
}

function calculateMovementTotals(lines: MovementLine[], type: MovementType) {
  const rawGross = lines.reduce((sum, line) => sum + line.quantity * line.rate, 0);
  const rawSubtotal = lines.reduce((sum, line) => sum + taxableAmountForLine(line), 0);
  const gross = type === "out" ? roundCurrency(rawGross) : rawGross;
  const subtotal = type === "out" ? roundCurrency(rawSubtotal) : rawSubtotal;
  const discount = type === "out" ? roundCurrency(gross - subtotal) : gross - subtotal;
  const cgst = type === "out" ? roundCurrency(subtotal * 0.09) : 0;
  const sgst = cgst;
  const gst = type === "out"
    ? cgst + sgst
    : lines.reduce((sum, line) => sum + gstAmountForLine(line), 0);
  const total = type === "out" ? roundCurrency(subtotal + gst) : subtotal + gst;
  return { gross, discount, subtotal, gst, cgst, sgst, total };
}

function entryFactor(product: Product, unit: string): number {
  if (unit === "box" && product.piecesPerBox) return product.piecesPerBox;
  if (unit === product.unit) return 1;
  throw new Error(`The selected unit is not available for ${product.name}.`);
}

function isOpeningStockMovement(movement: Movement): boolean {
  return movement.reference === "OPENING STOCK" && movement.party === "Opening balance";
}

function movementLineQuantity(line: MovementLine, product?: Product): string {
  const quantity = line.entryQuantity ?? line.quantity;
  const unit = line.entryUnit ?? product?.unit ?? "units";
  if (unit === "box" && product?.piecesPerBox) {
    const boxLabel = quantity === 1 ? "box" : "boxes";
    return `${quantity} ${boxLabel} (${line.quantity} ${product.unit})`;
  }
  return `${quantity} ${unit}`;
}

function formatDate(value: string): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date(`${value}T00:00:00`));
}

function formatInvoiceDate(value: string): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit",
    month: "short",
    year: "2-digit",
  }).format(new Date(`${value}T00:00:00`)).replace(/\s+/g, "-");
}

function todayLocal(): string {
  const today = new Date();
  const month = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  return `${today.getFullYear()}-${month}-${day}`;
}

function App() {
  const [savedData, setSavedData] = useState<SavedData>(emptyData);
  const [cloudConfig, setCloudConfig] = useState<CloudConfig>(emptyCloudConfig);
  const [supabase, setSupabase] = useState<SupabaseClient | null>(null);
  const [outbox, setOutbox] = useState<LocalOutboxItem[]>([]);
  const [sessionEmail, setSessionEmail] = useState("");
  const [syncState, setSyncState] = useState<"local" | "signed-out" | "syncing" | "synced" | "offline" | "conflict">("local");
  const [syncError, setSyncError] = useState("");
  const [startupError, setStartupError] = useState("");
  const [ready, setReady] = useState(false);
  const [activePage, setActivePage] = useState<Page>("overview");
  const [modal, setModal] = useState<"product" | MovementType | "bulk" | null>(null);
  const [editingMovement, setEditingMovement] = useState<Movement | null>(null);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [billMovement, setBillMovement] = useState<Movement | null>(null);
  const [billSettingsOpen, setBillSettingsOpen] = useState(false);
  const [businessSettings, setBusinessSettings] = useState<BusinessSettings>(emptyBusinessSettings);
  const [historyProduct, setHistoryProduct] = useState<Product | null>(null);
  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const syncLock = useRef(false);

  const { products, movements } = savedData;

  const refreshOutbox = useCallback(async () => {
    const items = await window.stockApi.listOutbox();
    setOutbox(items);
    return items;
  }, []);

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        let initial = await window.stockApi.getInitialState();
        try {
          setBusinessSettings(readBusinessSettings());
        } catch (error) {
          if (active) setStartupError(`Invoice settings could not be loaded: ${messageFromError(error)}`);
        }
        const legacyRaw = window.localStorage.getItem("stock-management-data-v1");
        if (
          initial.data.products.length === 0 &&
          initial.data.movements.length === 0 &&
          legacyRaw
        ) {
          try {
            const migrated = await window.stockApi.importLegacyData(JSON.parse(legacyRaw));
            window.localStorage.removeItem("stock-management-data-v1");
            initial = { ...initial, data: migrated };
            if (active) setNotice("Previous inventory data was migrated to the local database.");
          } catch (error) {
            if (active) setStartupError(`Previous browser data could not be migrated: ${messageFromError(error)}`);
          }
        }

        let client: SupabaseClient | null = null;
        try {
          client = createSupabaseClient(initial.config);
        } catch (error) {
          if (active) setSyncError(messageFromError(error));
        }
        const items = await window.stockApi.listOutbox();
        if (!active) return;
        setSavedData(initial.data);
        setCloudConfig(initial.config);
        setSupabase(client);
        setOutbox(items);
        setReady(true);
        if (client) setSyncState("signed-out");
      } catch (error) {
        if (!active) return;
        setStartupError(`Could not open the local inventory database: ${messageFromError(error)}`);
        setReady(true);
      }
    }
    void initialize();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!supabase) {
      setSessionEmail("");
      return;
    }
    let active = true;
    void supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) {
        setSyncError(error.message);
        return;
      }
      setSessionEmail(data.session?.user.email ?? "");
    });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSessionEmail(session?.user.email ?? "");
      if (session?.user.email) setSyncState("syncing");
      else setSyncState("signed-out");
    });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [supabase]);

  const syncNow = useCallback(async () => {
    if (!supabase || !sessionEmail || !cloudConfig.organizationId || syncLock.current) return;
    if (!navigator.onLine) {
      setSyncState("offline");
      return;
    }

    syncLock.current = true;
    setSyncState("syncing");
    setSyncError("");
    try {
      const beforeSync = await fetchCloudSnapshot(supabase, cloudConfig.organizationId);
      setSavedData(await window.stockApi.replaceFromCloud(beforeSync));

      for (let pass = 0; pass < 2; pass += 1) {
        const queue = await window.stockApi.listOutbox();
        let permanentFailure = false;
        let transientFailure = false;
        for (const item of queue) {
          if (item.status !== "pending") continue;
          try {
            await sendOutboxItem(supabase, cloudConfig.organizationId, item);
            setSavedData(await window.stockApi.markOutbox(item.id, "synced"));
          } catch (error) {
            const cloudError = error as { code?: string; status?: number; message?: string };
            const permanent = isPermanentSyncError(cloudError);
            setSavedData(await window.stockApi.markOutbox(
              item.id,
              permanent ? "conflict" : "pending",
              cloudError.message ?? messageFromError(error),
            ));
            if (permanent) {
              permanentFailure = true;
              continue;
            }
            transientFailure = true;
            setSyncError(cloudError.message ?? messageFromError(error));
            break;
          }
        }

        const afterSync = await fetchCloudSnapshot(supabase, cloudConfig.organizationId);
        setSavedData(await window.stockApi.replaceFromCloud(afterSync));
        if (transientFailure || !permanentFailure) break;
      }

      const remaining = await refreshOutbox();
      const conflicts = remaining.filter((item) => item.status === "conflict").length;
      const pending = remaining.filter((item) => item.status === "pending").length;
      if (conflicts) setSyncState("conflict");
      else if (pending) setSyncState("offline");
      else setSyncState("synced");
    } catch (error) {
      setSyncState("offline");
      setSyncError(messageFromError(error));
    } finally {
      syncLock.current = false;
    }
  }, [cloudConfig.organizationId, refreshOutbox, sessionEmail, supabase]);

  useEffect(() => {
    if (!supabase || !sessionEmail || !cloudConfig.organizationId) return;
    void syncNow();
    const channel = supabase.channel(`inventory-${cloudConfig.organizationId}`)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "products",
        filter: `organization_id=eq.${cloudConfig.organizationId}`,
      }, () => { void syncNow(); })
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "stock_movements",
        filter: `organization_id=eq.${cloudConfig.organizationId}`,
      }, () => { void syncNow(); })
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "stock_movement_lines",
        filter: `organization_id=eq.${cloudConfig.organizationId}`,
      }, () => { void syncNow(); })
      .subscribe();
    const onOnline = () => { void syncNow(); };
    window.addEventListener("online", onOnline);
    const interval = window.setInterval(onOnline, 30000);
    return () => {
      window.removeEventListener("online", onOnline);
      window.clearInterval(interval);
      void supabase.removeChannel(channel);
    };
  }, [cloudConfig.organizationId, sessionEmail, supabase, syncNow]);

  async function addProduct(product: LocalProductInput) {
    setSavedData(await window.stockApi.addProduct(product));
    setModal(null);
    setNotice("Product added. It will sync when you are signed in and online.");
    if (sessionEmail) void syncNow();
  }

  async function saveProduct(product: LocalProductInput) {
    if (!editingProduct) {
      await addProduct(product);
      return;
    }
    setSavedData(await window.stockApi.updateProduct(editingProduct.id, product));
    setEditingProduct(null);
    setModal(null);
    setNotice("Product updated. It will sync when you are signed in and online.");
    if (sessionEmail) void syncNow();
  }

  function startAddingProduct() {
    setEditingProduct(null);
    setModal("product");
  }

  function startEditingProduct(product: Product) {
    setEditingProduct(product);
    setModal("product");
  }

  async function addMovement(type: MovementType, entry: LocalMovementInput) {
    setSavedData(await window.stockApi.recordMovement(type, entry));
    setModal(null);
    setEditingMovement(null);
    setNotice(type === "in" ? "Purchase saved on this device." : "Sale saved on this device.");
    setActivePage("history");
    if (sessionEmail) void syncNow();
  }

  async function addOpeningStock(entry: LocalMovementInput) {
    setSavedData(await window.stockApi.recordMovement("in", {
      ...entry,
      reference: "OPENING STOCK",
      party: "Opening balance",
    }));
    setModal(null);
    setActivePage("history");
    setNotice("Opening stock saved as a dated inventory record.");
    if (sessionEmail) void syncNow();
  }

  async function editMovement(movement: Movement, entry: LocalMovementInput) {
    setSavedData(await window.stockApi.updateMovement(movement.id, entry));
    setModal(null);
    setEditingMovement(null);
    setNotice(`${movement.type === "in" ? "Purchase" : "Sale"} record updated.`);
    if (sessionEmail) void syncNow();
  }

  async function recordPartyPayment(movement: Movement, amount: number, date: string, note: string) {
    const entry: LocalMovementInput = {
      date: movement.date,
      reference: movement.reference,
      party: movement.party,
      partyState: movement.partyState ?? "",
      consignee: movement.consignee ?? "",
      paymentMode: movement.paymentMode ?? "",
      otherPaymentMethod: movement.otherPaymentMethod ?? "",
      amountPaid: movement.amountPaid ?? Math.round(movement.total),
      paymentDate: date,
      accountPayment: { amount, date, note },
      creditNoteNo: movement.creditNoteNo ?? "",
      eWayBillNo: movement.eWayBillNo ?? "",
      originalInvoiceNo: movement.originalInvoiceNo ?? "",
      originalInvoiceDate: movement.originalInvoiceDate ?? "",
      otherReferences: movement.otherReferences ?? "",
      buyerOrderNo: movement.buyerOrderNo ?? "",
      buyerOrderDate: movement.buyerOrderDate ?? "",
      dispatchDocNo: movement.dispatchDocNo ?? "",
      dispatchedThrough: movement.dispatchedThrough ?? "",
      destination: movement.destination ?? "",
      termsOfDelivery: movement.termsOfDelivery ?? "",
      lines: movement.lines,
    };
    setSavedData(await window.stockApi.updateMovement(movement.id, entry));
    setNotice("Payment recorded and the remaining amount due was updated.");
    if (sessionEmail) void syncNow();
  }

  async function saveMovement(type: MovementType, entry: LocalMovementInput, movement?: Movement) {
    if (movement) {
      await editMovement(movement, entry);
      return;
    }
    await addMovement(type, entry);
  }

  function startEditingMovement(movement: Movement) {
    setEditingMovement(movement);
    setModal(movement.type);
  }

  async function saveCloudConfig(config: CloudConfig) {
    const client = createSupabaseClient(config);
    const saved = await window.stockApi.saveCloudConfig(config);
    setCloudConfig(saved);
    setSupabase(client);
    setSyncState(client ? "signed-out" : "local");
    setSyncError("");
  }

  function saveBusinessSettings(settings: BusinessSettings) {
    const normalized = {
      name: settings.name.trim(),
      address: settings.address.trim(),
      gstin: settings.gstin.trim().toUpperCase(),
      state: settings.state.trim(),
      stateCode: settings.stateCode.trim(),
    };
    if (normalized.gstin && !/^[0-9A-Z]{15}$/.test(normalized.gstin)) {
      throw new Error("GSTIN must contain 15 letters or numbers.");
    }
    if (normalized.stateCode && !/^\d{1,2}$/.test(normalized.stateCode)) {
      throw new Error("State code must contain one or two digits.");
    }
    window.localStorage.setItem(businessSettingsStorageKey, JSON.stringify(normalized));
    setBusinessSettings(normalized);
    setBillSettingsOpen(false);
    setNotice("Seller invoice details saved on this device.");
  }

  async function signIn(email: string, password: string) {
    if (!supabase) throw new Error("Save the Supabase project settings first.");
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }

  async function signOut() {
    if (!supabase) return;
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
  }

  async function retryConflicts() {
    const conflicts = outbox.filter((item) => item.status === "conflict");
    for (const item of conflicts) {
      await window.stockApi.markOutbox(item.id, "pending", null);
    }
    await refreshOutbox();
    await syncNow();
  }

  const pendingCount = outbox.filter((item) => item.status === "pending").length;
  const conflictCount = outbox.filter((item) => item.status === "conflict").length;
  const today = todayLocal();
  const todaysMovements = movements.filter((movement) => movement.date === today);
  const todaysPurchases = todaysMovements.filter(
    (movement) => movement.type === "in" && !isOpeningStockMovement(movement),
  );
  const todaysSales = todaysMovements.filter((movement) => movement.type === "out");
  const todayPurchaseTotal = todaysPurchases.reduce((sum, movement) => sum + movement.total, 0);
  const todaySalesTotal = todaysSales.reduce((sum, movement) => sum + movement.total, 0);
  const syncLabel = !cloudConfig.supabaseUrl
    ? "Local only"
    : !sessionEmail
      ? "Sign in to sync"
      : syncState === "syncing"
        ? "Syncing"
        : syncState === "synced"
          ? "Synced"
          : syncState === "conflict"
            ? "Needs review"
            : syncState === "offline"
              ? "Waiting to sync"
              : "Connected";
  const lowStock = products.filter(
    (product) => product.stock <= product.minStock,
  );
  const outOfStock = products.filter((product) => product.stock <= 0);
  const visibleProducts = products.filter((product) =>
    `${product.name} ${product.hsn} ${product.unit}`.toLowerCase().includes(search.toLowerCase()),
  );
  const visibleMovements = movements
    .filter((movement) => {
      const productNames = movement.lines
        .map(
          (line) => products.find((product) => product.id === line.productId)?.name,
        )
        .join(" ");
      return `${movement.reference} ${movement.party} ${movement.date} ${formatDate(movement.date)} ${productNames}`
        .toLowerCase()
        .includes(search.toLowerCase());
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));

  function openMovement(type: MovementType) {
    if (products.length === 0) {
      setNotice("Add a product first, then record a purchase or sale.");
      setActivePage("products");
      return;
    }
    setEditingMovement(null);
    setHistoryProduct(null);
    setModal(type);
  }

  const pageTitle: Record<Page, string> = {
    overview: "Overview",
    products: "Products",
    availability: "Stock availability",
    in: "Purchases",
    out: "Sales",
    history: "All records",
  };

  if (!ready) {
    return <div className="loading-screen" role="status">Opening local inventory database…</div>;
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><Boxes size={21} strokeWidth={2.2} /></div>
          <div>
            <strong>Stockwise</strong>
            <span>INVENTORY DESK</span>
          </div>
        </div>

        <div className="workspace-label">WORKSPACE</div>
        <nav className="nav-list" aria-label="Main navigation">
          <NavButton
            active={activePage === "overview"}
            icon={<LayoutDashboard size={18} />}
            label="Overview"
            onClick={() => setActivePage("overview")}
          />
          <NavButton
            active={activePage === "products"}
            icon={<ShoppingBag size={18} />}
            label="Products"
            onClick={() => setActivePage("products")}
            count={products.length}
          />
          <NavButton
            active={activePage === "in"}
            icon={<ArrowDownLeft size={18} />}
            label="Purchases"
            onClick={() => setActivePage("in")}
          />
          <NavButton
            active={activePage === "out"}
            icon={<ArrowUpRight size={18} />}
            label="Sales"
            onClick={() => setActivePage("out")}
          />
          <NavButton
            active={activePage === "history"}
            icon={<ClipboardList size={18} />}
            label="All records"
            onClick={() => setActivePage("history")}
          />
        </nav>

        <div className="sidebar-bottom">
          <div className="sidebar-tip">
            <div className="tip-icon"><IndianRupee size={16} /></div>
            <strong>Keep clear stock records</strong>
            <p>Record purchases and sales with quantities and amounts.</p>
            <button type="button" onClick={() => setActivePage("history")}>
              View records <ArrowRight size={14} />
            </button>
          </div>
          <div className="profile">
            <div className="avatar">S</div>
            <div className="profile-copy">
              <strong>{sessionEmail || "Store manager"}</strong>
              <span>{sessionEmail ? "Cloud connected" : "Local workspace"}</span>
            </div>
            <ChevronDown size={16} className="profile-chevron" />
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>Inventory</span><span className="crumb-slash">/</span>
            <strong>{pageTitle[activePage]}</strong>
          </div>
          <div className="topbar-actions">
            <div className="today-label" title={syncError || syncLabel}>
              <span className={`online-dot ${syncState === "offline" || syncState === "conflict" ? "offline-dot" : ""}`} />
              {syncLabel}
              {pendingCount > 0 && <span className="pending-count">{pendingCount}</span>}
              <button className="sync-now-button" type="button" onClick={() => void syncNow()} disabled={!sessionEmail || syncState === "syncing"} aria-label="Sync now" title="Sync now">
                <RefreshCw size={13} className={syncState === "syncing" ? "spin" : ""} />
              </button>
            </div>
            <button className="button button-outline settings-button" type="button" aria-label="Sync settings" onClick={() => setSyncDialogOpen(true)}>
              <Settings size={15} /> Sync
            </button>
            <div className="top-avatar">S</div>
          </div>
        </header>

        <div className="page-content">
          {startupError && (
            <div className="sync-alert" role="alert">
              <CircleAlert size={16} /> {startupError}
            </div>
          )}
          {billMovement && (
            <BillModal
              movement={billMovement}
              products={products}
              settings={businessSettings}
              onClose={() => setBillMovement(null)}
              onEditSettings={() => setBillSettingsOpen(true)}
            />
          )}
          {billSettingsOpen && (
            <BillSettingsModal
              settings={businessSettings}
              onClose={() => setBillSettingsOpen(false)}
              onSave={saveBusinessSettings}
            />
          )}
          {notice && (
            <div className="notice" role="status">
              <Check size={16} /> {notice}
              <button type="button" aria-label="Dismiss" onClick={() => setNotice("")}>
                <X size={15} />
              </button>
            </div>
          )}
          {conflictCount > 0 && (
            <div className="sync-alert" role="alert">
              <CircleAlert size={16} />
              {conflictCount} offline change{conflictCount === 1 ? "" : "s"} need review before they can sync.
              <button className="sync-alert-action" type="button" onClick={() => setSyncDialogOpen(true)}>View details</button>
              <button className="sync-alert-action" type="button" onClick={() => void retryConflicts()}>Retry</button>
            </div>
          )}
          {syncError && conflictCount === 0 && (
            <div className="sync-alert" role="status">
              <Cloud size={16} /> {syncError}
              {pendingCount > 0 && <span>{pendingCount} change{pendingCount === 1 ? "" : "s"} saved locally and waiting to sync.</span>}
            </div>
          )}

          {activePage === "overview" && (
            <Overview
              products={products}
              movements={movements}
              lowStock={lowStock}
              outOfStock={outOfStock}
              todayPurchaseTotal={todayPurchaseTotal}
              todayPurchaseCount={todaysPurchases.length}
              todaySalesTotal={todaySalesTotal}
              todaySalesCount={todaysSales.length}
              onAddProduct={startAddingProduct}
              onStockIn={() => openMovement("in")}
              onStockOut={() => openMovement("out")}
              onViewProducts={() => setActivePage("products")}
              onViewAvailability={() => setActivePage("availability")}
              onViewHistory={() => setActivePage("history")}
              onOpenDueMovement={startEditingMovement}
            />
          )}
          {activePage === "products" && (
            <ProductsPage
              products={visibleProducts}
              search={search}
              onSearch={setSearch}
              onAdd={startAddingProduct}
              onEdit={startEditingProduct}
              onStockAvailability={() => setActivePage("availability")}
              onViewHistory={setHistoryProduct}
            />
          )}
          {activePage === "availability" && <StockAvailabilityPage products={products} />}
          {activePage === "history" && (
            <HistoryPage
              movements={visibleMovements}
              allMovements={movements}
              products={products}
              search={search}
              onSearch={setSearch}
              onStockIn={() => openMovement("in")}
              onStockOut={() => openMovement("out")}
              onEdit={startEditingMovement}
              onPrintBill={setBillMovement}
              onRecordPayment={recordPartyPayment}
            />
          )}
          {(activePage === "in" || activePage === "out") && (
            <MovementLanding
              type={activePage}
              movements={movements.filter((movement) =>
                movement.type === activePage && !isOpeningStockMovement(movement),
              )}
              products={products}
              onAdd={() => openMovement(activePage)}
              onEdit={startEditingMovement}
              onPrintBill={setBillMovement}
            />
          )}
        </div>
      </main>

      {modal === "product" && (
        <ProductModal
          product={editingProduct ?? undefined}
          onClose={() => { setModal(null); setEditingProduct(null); }}
          onSave={saveProduct}
        />
      )}
      {modal === "bulk" && (
        <BulkOpeningModal
          products={products}
          movements={movements}
          onClose={() => setModal(null)}
          onAddProduct={startAddingProduct}
          onSave={addOpeningStock}
        />
      )}
      {(modal === "in" || modal === "out") && (
        <MovementModal
          type={modal}
          movement={editingMovement ?? undefined}
          products={products}
          onClose={() => { setModal(null); setEditingMovement(null); }}
          onSave={saveMovement}
        />
      )}
      {historyProduct && (
        <ProductHistoryModal
          product={historyProduct}
          products={products}
          movements={movements}
          onClose={() => setHistoryProduct(null)}
        />
      )}
      {syncDialogOpen && (
        <CloudSyncModal
          config={cloudConfig}
          email={sessionEmail}
          syncState={syncState}
          syncError={syncError}
          outbox={outbox}
          onClose={() => setSyncDialogOpen(false)}
          onSaveConfig={saveCloudConfig}
          onSignIn={signIn}
          onSignOut={signOut}
          onSync={syncNow}
          onRetryConflicts={retryConflicts}
        />
      )}
    </div>
  );
}

function NavButton({
  active,
  icon,
  label,
  onClick,
  count,
}: {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  count?: number;
}) {
  return (
    <button
      type="button"
      className={`nav-item${active ? " active" : ""}`}
      onClick={onClick}
    >
      <span className="nav-icon">{icon}</span>
      <span>{label}</span>
      {count !== undefined && count > 0 && <span className="nav-count">{count}</span>}
    </button>
  );
}

function Overview({
  products,
  movements,
  lowStock,
  outOfStock,
  todayPurchaseTotal,
  todayPurchaseCount,
  todaySalesTotal,
  todaySalesCount,
  onAddProduct,
  onStockIn,
  onStockOut,
  onViewProducts,
  onViewAvailability,
  onViewHistory,
  onOpenDueMovement,
}: {
  products: Product[];
  movements: Movement[];
  lowStock: Product[];
  outOfStock: Product[];
  todayPurchaseTotal: number;
  todayPurchaseCount: number;
  todaySalesTotal: number;
  todaySalesCount: number;
  onAddProduct: () => void;
  onStockIn: () => void;
  onStockOut: () => void;
  onViewProducts: () => void;
  onViewAvailability: () => void;
  onViewHistory: () => void;
  onOpenDueMovement: (movement: Movement) => void;
}) {
  const [selectedDueType, setSelectedDueType] = useState<MovementType | null>(null);
  const [expandedOverviewSections, setExpandedOverviewSections] = useState<Record<string, boolean>>({});
  function toggleOverviewSection(section: string) {
    setExpandedOverviewSections((current) => ({ ...current, [section]: !current[section] }));
  }
  const recent = [...movements]
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
    .slice(0, 5);
  const availableProducts = products.filter((product) => product.stock > 0).length;
  const lowStockProducts = lowStock.length - outOfStock.length;
  const stockTotals = new Map<string, { unit: string; quantity: number }>();
  for (const product of products) {
    const key = product.unit.trim().toLocaleLowerCase();
    const current = stockTotals.get(key);
    stockTotals.set(key, {
      unit: current?.unit ?? product.unit,
      quantity: (current?.quantity ?? 0) + product.stock,
    });
  }
  const stockByUnit = [...stockTotals.values()].filter((item) => item.quantity > 0);
  const outstandingSummary = buildPartyOutstandingSummary(movements);
  const dueMovements = movements
    .filter((movement) => outstandingSummary.movementIds.has(movement.id))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  const dueFromBuyers = outstandingSummary.dueFromBuyers;
  const dueToSuppliers = outstandingSummary.dueToSuppliers;
  const visibleDueMovements = selectedDueType
    ? dueMovements.filter((movement) => movement.type === selectedDueType)
    : dueMovements;

  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">INVENTORY OVERVIEW</span>
          <h1>Your stock at a glance</h1>
          <p>See what you have, what needs restocking, and your latest purchases and sales.</p>
        </div>
        <button className="button button-primary" type="button" onClick={onAddProduct}>
          <Plus size={17} /> Add product
        </button>
      </div>

      <section className="stat-grid" aria-label="Inventory summary">
        <StatCard
          icon={<ShoppingBag size={18} />}
          tint="blue"
          label="Products listed"
          value={products.length.toLocaleString("en-IN")}
          foot="Different products"
        />
        <StatCard
          icon={<ArrowDownLeft size={18} />}
          tint="green"
          label="Purchase amount today"
          value={currency(todayPurchaseTotal)}
          foot={`${todayPurchaseCount} purchase ${todayPurchaseCount === 1 ? "entry" : "entries"} today`}
        />
        <StatCard
          icon={<ArrowUpRight size={18} />}
          tint="blue"
          label="Sales amount today"
          value={currency(todaySalesTotal)}
          foot={`${todaySalesCount} sale ${todaySalesCount === 1 ? "entry" : "entries"} today`}
        />
        <StatCard
          icon={<CircleAlert size={18} />}
          tint={lowStock.length ? "orange" : "green"}
          label="Products to restock"
          value={lowStock.length.toLocaleString("en-IN")}
          foot={lowStock.length
            ? `${outOfStock.length} out of stock · ${lowStock.length - outOfStock.length} low`
            : "No products need restocking"}
        />
      </section>

      <OverviewPanel
        id="stock-availability"
        title="Current stock availability"
        description="On-hand quantities grouped by unit"
        expanded={Boolean(expandedOverviewSections.stockAvailability)}
        onToggle={() => toggleOverviewSection("stockAvailability")}
        className="stock-summary-panel"
        action={<button className="text-button" type="button" onClick={onViewAvailability}>
          View all stock <ArrowRight size={15} />
        </button>}
      >
        <div className="stock-summary-content">
          <div className="stock-summary-counts">
            <div className="stock-summary-count">
              <strong>{availableProducts.toLocaleString("en-IN")}</strong>
              <span>Products available</span>
            </div>
            <div className="stock-summary-count">
              <strong>{lowStockProducts.toLocaleString("en-IN")}</strong>
              <span>Low stock</span>
            </div>
            <div className="stock-summary-count">
              <strong>{outOfStock.length.toLocaleString("en-IN")}</strong>
              <span>Out of stock</span>
            </div>
          </div>
          <div className="stock-summary-units">
            <strong>Quantity on hand</strong>
            {stockByUnit.length > 0 ? (
              <div className="stock-unit-list">
                {stockByUnit.map(({ unit, quantity }) => (
                  <span className="stock-unit-total" key={unit.toLocaleLowerCase()}>
                    <b>{new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(quantity)}</b>
                    <small>{unit}</small>
                  </span>
                ))}
              </div>
            ) : (
              <span className="stock-summary-empty">No quantities currently available.</span>
            )}
          </div>
        </div>
      </OverviewPanel>

      <OverviewPanel
        id="stock-actions"
        title="Update your stock"
        description="A purchase adds stock. A sale removes stock."
        expanded={Boolean(expandedOverviewSections.stockActions)}
        onToggle={() => toggleOverviewSection("stockActions")}
        className="quick-actions-panel"
      >
        <div className="quick-actions overview-quick-actions">
          <div className="quick-buttons">
            <button type="button" className="button button-soft-green" onClick={onStockIn}>
              <ArrowDownLeft size={16} /> Record purchase
            </button>
            <button type="button" className="button button-soft-blue" onClick={onStockOut}>
              <ArrowUpRight size={16} /> Record sale
            </button>
          </div>
        </div>
      </OverviewPanel>

      <div className="overview-grid">
        <OverviewPanel
          id="recent-activity"
          title="Recent stock activity"
          description="Your latest stock entries"
          expanded={Boolean(expandedOverviewSections.recentActivity)}
          onToggle={() => toggleOverviewSection("recentActivity")}
          className="recent-panel"
          action={<button className="text-button" type="button" onClick={onViewHistory}>
              View all <ArrowRight size={15} />
          </button>}
        >
          {recent.length === 0 ? (
            <EmptyState
              icon={<ClipboardList size={21} />}
              title="No stock entries yet"
              message="Purchases, sales, and opening stock will appear here."
            />
          ) : (
            <MovementTable movements={recent} products={products} />
          )}
        </OverviewPanel>

        <OverviewPanel
          id="restock-reminders"
          title="Restock reminders"
          description="Products at or below their reorder level"
          expanded={Boolean(expandedOverviewSections.restockReminders)}
          onToggle={() => toggleOverviewSection("restockReminders")}
          className="low-stock-panel"
          action={<button className="icon-button" type="button" onClick={onViewProducts} aria-label="View products">
              <ArrowRight size={17} />
          </button>}
        >
          {lowStock.length === 0 ? (
            <div className="stock-all-good">
              <div className="all-good-icon"><Check size={19} /></div>
              <div><strong>Stock levels are good</strong><span>No products need restocking.</span></div>
            </div>
          ) : (
            <div className="low-stock-list">
              {lowStock.slice(0, 5).map((product) => (
                <div className="low-stock-row" key={product.id}>
                  <div className="product-avatar">{product.name.slice(0, 1).toUpperCase()}</div>
                  <div className="low-stock-name">
                    <strong>{product.name}</strong><span>{product.hsn || "No HSN"}</span>
                  </div>
                  <div className="low-stock-qty">
                    <strong className={product.stock <= 0 ? "out-of-stock-text" : ""}>
                      {product.stock <= 0 ? "OUT OF STOCK" : `${product.stock} ${product.unit} left`}
                    </strong>
                    <span>Restock at {product.minStock} {product.unit}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </OverviewPanel>
      </div>

      <OverviewPanel
        id="outstanding-balances"
        title="Outstanding balances"
        description="Unpaid amounts for sales and purchases"
        expanded={Boolean(expandedOverviewSections.outstandingBalances)}
        onToggle={() => toggleOverviewSection("outstandingBalances")}
        className="outstanding-panel"
      >
        <div className="outstanding-panel-content">
          <div className="outstanding-totals">
            <button
              className={`outstanding-total-button${selectedDueType === "out" ? " is-selected" : ""}`}
              type="button"
              aria-pressed={selectedDueType === "out"}
              aria-controls="outstanding-details"
              onClick={() => setSelectedDueType((current) => current === "out" ? null : "out")}
            >
              <small>Due from buyers</small><strong>{currency(dueFromBuyers)}</strong>
            </button>
            <button
              className={`outstanding-total-button${selectedDueType === "in" ? " is-selected" : ""}`}
              type="button"
              aria-pressed={selectedDueType === "in"}
              aria-controls="outstanding-details"
              onClick={() => setSelectedDueType((current) => current === "in" ? null : "in")}
            >
              <small>Due to suppliers</small><strong>{currency(dueToSuppliers)}</strong>
            </button>
          </div>
          {dueMovements.length === 0 ? (
          <div className="outstanding-empty">
            <Check size={17} />
            <span>No outstanding balances.</span>
          </div>
          ) : selectedDueType && visibleDueMovements.length === 0 ? (
          <div className="outstanding-empty" id="outstanding-details">
            <Check size={17} />
            <span>No outstanding balances {selectedDueType === "out" ? "from buyers" : "to suppliers"}.</span>
          </div>
          ) : (
          <div className="outstanding-details" id="outstanding-details" aria-live="polite">
            {selectedDueType && (
              <div className="outstanding-details-heading">
                <strong>{selectedDueType === "out" ? "Buyer due details" : "Supplier due details"}</strong>
                <span>Bill amounts are allocated by product value; account adjustments may appear as balance credits.</span>
              </div>
            )}
            <div className="table-scroll outstanding-table-scroll">
              {selectedDueType ? (
                <table className="outstanding-table outstanding-detail-table">
                  <thead><tr><th>ENTRY</th><th>BUYER / SUPPLIER</th><th>PRODUCT</th><th>QUANTITY</th><th className="align-right">PRODUCT VALUE</th><th className="align-right">AMOUNT DUE / CREDIT</th></tr></thead>
                  <tbody>{visibleDueMovements.flatMap((movement) => {
                    const { lineAmounts, unallocatedAmount } = allocateMovementDueToLines(movement);
                    const rows = movement.lines.map((line, index) => {
                      const product = products.find((item) => item.id === line.productId);
                      return (
                        <tr key={`${movement.id}-${index}`}>
                          <td data-label="ENTRY">
                            <span className={`movement-badge ${movement.type === "out" ? "badge-out" : "badge-in"}`}>
                              {movement.type === "out" ? "SALE" : "PURCHASE"}
                            </span>
                            <small>{movement.reference ? `${movement.reference} · ` : ""}{formatDate(movement.date)}</small>
                          </td>
                          <td data-label={selectedDueType === "out" ? "BUYER" : "SUPPLIER"}>{movement.party || "Not provided"}</td>
                          <td data-label="PRODUCT">{product?.name ?? "Deleted product"}</td>
                          <td data-label="QUANTITY">{movementLineQuantity(line, product)}</td>
                          <td className="align-right" data-label="PRODUCT VALUE">{currency(amountForLine(line))}</td>
                          <td className={`align-right outstanding-due${lineAmounts[index] < 0 ? " outstanding-credit" : ""}`} data-label={lineAmounts[index] < 0 ? "BALANCE CREDIT" : "AMOUNT DUE"}>
                            <button
                              className="outstanding-due-button"
                              type="button"
                              onClick={() => onOpenDueMovement(movement)}
                              aria-label={`Open ${movement.type === "out" ? "sale" : "purchase"} for ${movement.party || "party not provided"}; ${product?.name ?? "product"} has ${currency(Math.abs(lineAmounts[index]))} ${lineAmounts[index] < 0 ? "balance credit" : "due"}`}
                              title="Open this record to review or update its payment"
                            >
                              {currency(lineAmounts[index])}
                            </button>
                          </td>
                        </tr>
                      );
                    });
                    if (Math.abs(unallocatedAmount) > 0.001 || movement.lines.length === 0) {
                      rows.push(
                        <tr key={`${movement.id}-unallocated`}>
                          <td data-label="ENTRY">
                            <span className={`movement-badge ${movement.type === "out" ? "badge-out" : "badge-in"}`}>
                              {movement.type === "out" ? "SALE" : "PURCHASE"}
                            </span>
                            <small>{movement.reference ? `${movement.reference} · ` : ""}{formatDate(movement.date)}</small>
                          </td>
                          <td data-label={selectedDueType === "out" ? "BUYER" : "SUPPLIER"}>{movement.party || "Not provided"}</td>
                          <td data-label="PRODUCT">{movement.lines.length === 0 ? "Product details unavailable" : "Unallocated balance"}</td>
                          <td data-label="QUANTITY">—</td>
                          <td className="align-right" data-label="PRODUCT VALUE">—</td>
                          <td className={`align-right outstanding-due${unallocatedAmount < 0 ? " outstanding-credit" : ""}`} data-label={unallocatedAmount < 0 ? "BALANCE CREDIT" : "AMOUNT DUE"}>
                            <button
                              className="outstanding-due-button"
                              type="button"
                              onClick={() => onOpenDueMovement(movement)}
                              aria-label={`Open ${movement.type === "out" ? "sale" : "purchase"} for ${movement.party || "party not provided"}; ${currency(Math.abs(unallocatedAmount || getMovementDueAmount(movement)))} ${unallocatedAmount < 0 ? "balance credit" : "unallocated due"}`}
                              title="Open this record to review or update its payment"
                            >
                              {currency(unallocatedAmount || getMovementDueAmount(movement))}
                            </button>
                          </td>
                        </tr>,
                      );
                    }
                    return rows;
                  })}</tbody>
                </table>
              ) : (
                <table className="outstanding-table">
                  <thead><tr><th>ENTRY</th><th>BUYER / SUPPLIER</th><th>PRODUCTS</th><th className="align-right">AMOUNT DUE / CREDIT</th></tr></thead>
                  <tbody>{dueMovements.map((movement) => {
                    const dueAmount = getMovementDueAmount(movement);
                    const productNames = [...new Set(movement.lines.map((line) =>
                      products.find((product) => product.id === line.productId)?.name ?? "Deleted product",
                    ))].join(", ");
                    return (
                      <tr key={movement.id}>
                        <td data-label="ENTRY">
                          <span className={`movement-badge ${movement.type === "out" ? "badge-out" : "badge-in"}`}>
                            {movement.type === "out" ? "SALE" : "PURCHASE"}
                          </span>
                          <small>{movement.reference ? `${movement.reference} · ` : ""}{formatDate(movement.date)}</small>
                        </td>
                        <td data-label="BUYER / SUPPLIER">{movement.party || "Not provided"}</td>
                        <td data-label="PRODUCTS">{productNames}</td>
                        <td className={`align-right outstanding-due${dueAmount < 0 ? " outstanding-credit" : ""}`} data-label={dueAmount < 0 ? "BALANCE CREDIT" : "AMOUNT DUE"}>
                          <button
                            className="outstanding-due-button"
                            type="button"
                            onClick={() => onOpenDueMovement(movement)}
                            aria-label={`Open ${movement.type === "out" ? "sale" : "purchase"} for ${movement.party || "party not provided"}; ${currency(Math.abs(dueAmount))} ${dueAmount < 0 ? "balance credit" : "due"}`}
                            title="Open this record to review or update its payment"
                          >
                            {currency(dueAmount)}
                          </button>
                        </td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              )}
            </div>
          </div>
          )}
        </div>
      </OverviewPanel>
    </>
  );
}

function OverviewPanel({
  id,
  title,
  description,
  expanded,
  onToggle,
  children,
  className = "",
  action,
}: {
  id: string;
  title: string;
  description: string;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
  className?: string;
  action?: React.ReactNode;
}) {
  const contentId = `overview-${id}-content`;
  return (
    <section className={`panel overview-panel ${className}`}>
      <div className="panel-heading overview-panel-heading">
        <div className="overview-panel-heading-copy">
          <h2>
            <button
              className="overview-panel-toggle"
              type="button"
              aria-expanded={expanded}
              aria-controls={contentId}
              onClick={onToggle}
            >
              <span>{title}</span>
              <ChevronDown className={expanded ? "overview-panel-chevron is-expanded" : "overview-panel-chevron"} size={18} />
            </button>
          </h2>
          <p>{description}</p>
        </div>
        {action}
      </div>
      <div className="overview-panel-content" id={contentId} hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}

function StatCard({
  icon,
  tint,
  label,
  value,
  foot,
}: {
  icon: React.ReactNode;
  tint: string;
  label: string;
  value: string;
  foot: string;
}) {
  return (
    <article className="stat-card">
      <div className={`stat-icon ${tint}`}>{icon}</div>
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      <span className="stat-foot">{foot}</span>
    </article>
  );
}

function ProductsPage({
  products,
  search,
  onSearch,
  onAdd,
  onEdit,
  onStockAvailability,
  onViewHistory,
}: {
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onAdd: () => void;
  onEdit: (product: Product) => void;
  onStockAvailability: () => void;
  onViewHistory: (product: Product) => void;
}) {
  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">CATALOGUE</span>
          <h1>Products</h1>
          <p>Manage your items, units, and current stock levels.</p>
        </div>
        <div className="heading-buttons">
          <button className="button button-outline" type="button" onClick={onStockAvailability}>
            <Boxes size={16} /> Stock availability
          </button>
          <button className="button button-primary" type="button" onClick={onAdd}>
            <Plus size={17} /> Add product
          </button>
        </div>
      </div>
      <section className="panel table-panel">
        <div className="table-toolbar">
          <div><h2>All products</h2><span className="table-count">{products.length} items</span></div>
          <SearchBox value={search} onChange={onSearch} placeholder="Search products..." />
        </div>
        {products.length === 0 ? (
          <EmptyState
            icon={<ShoppingBag size={21} />}
            title={search ? "No matching products" : "Your catalogue is empty"}
            message={search ? "Try another name, HSN code, or unit." : "Add your first product to start tracking stock."}
          />
        ) : (
          <div className="table-scroll product-table-scroll">
            <table className="product-table">
              <thead><tr>
                <th>SL. NO.</th><th>PRODUCT</th><th>HSN / SAC</th><th>UNIT</th><th>AVAILABLE</th>
                <th>RESTOCK AT</th><th>PURCHASE PRICE</th><th>SALE PRICE</th><th>ACTIONS</th>
              </tr></thead>
              <tbody>
                {products.map((product, index) => {
                  const isLow = product.stock <= product.minStock;
                  return (
                    <tr key={product.id}>
                      <td className="product-serial-cell" data-label="SL. NO.">{index + 1}</td>
                      <td className="product-name-cell"><div className="table-product">
                        <div className="product-avatar">{product.name.slice(0, 1).toUpperCase()}</div>
                        <div className="table-product-copy">
                          <strong>{product.name}</strong>
                          {product.syncStatus !== "synced" && (
                            <span className={`record-sync-state ${product.syncStatus}`}>{product.syncStatus === "conflict" ? "Needs review" : "Waiting to sync"}</span>
                          )}
                        </div>
                      </div></td>
                      <td className="muted-cell product-hsn-cell" data-label="HSN / SAC">{product.hsn || "—"}</td>
                      <td className="product-unit-cell" data-label="UNIT">{product.unit}</td>
                      <td className="product-stock-cell" data-label="AVAILABLE">
                        <span className={`stock-pill${product.stock <= 0 ? " stock-empty" : isLow ? " stock-low" : ""}`}>
                          {product.stock <= 0
                            ? "Out of stock"
                            : `${product.stock} ${product.unit}${isLow ? " · Low" : ""}`}
                        </span>
                      </td>
                      <td className="muted-cell product-reorder-cell" data-label="RESTOCK AT">{product.minStock} {product.unit}</td>
                      <td className="product-purchase-cell" data-label="PURCHASE PRICE">{currency(product.purchaseRate)}</td>
                      <td className="product-sale-cell" data-label="SALE PRICE">{currency(product.saleRate)}</td>
                      <td className="product-history-cell" data-label="ACTIONS">
                        <button className="text-button" type="button" onClick={() => onEdit(product)}>
                          <Pencil size={14} /> Edit
                        </button>
                        <button className="text-button" type="button" onClick={() => onViewHistory(product)}>
                          <ClipboardList size={14} /> History
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function StockAvailabilityPage({ products }: { products: Product[] }) {
  const [statusFilter, setStatusFilter] = useState<"all" | "available" | "low" | "out">("all");
  const getStatus = (product: Product): "available" | "low" | "out" => (
    product.stock <= 0 ? "out" : product.stock <= product.minStock ? "low" : "available"
  );
  const statusCounts = products.reduce(
    (counts, product) => {
      counts[getStatus(product)] += 1;
      return counts;
    },
    { available: 0, low: 0, out: 0 },
  );
  const visibleProducts = statusFilter === "all"
    ? products
    : products.filter((product) => getStatus(product) === statusFilter);

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">CURRENT INVENTORY</span>
          <h1>Stock availability</h1>
          <p>All products and the quantity currently remaining, including out-of-stock items.</p>
        </div>
      </div>
      <section className="panel table-panel">
        <div className="table-toolbar">
          <div>
            <h2>Available stock</h2>
            <span className="table-count">
              {visibleProducts.length === products.length
                ? `${products.length} items`
                : `${visibleProducts.length} of ${products.length} items`}
            </span>
          </div>
          <label className="availability-status-filter">
            <span>Status</span>
            <select aria-label="Filter stock by status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}>
              <option value="all">All statuses ({products.length})</option>
              <option value="available">Available ({statusCounts.available})</option>
              <option value="low">Low stock ({statusCounts.low})</option>
              <option value="out">Out of stock ({statusCounts.out})</option>
            </select>
          </label>
        </div>
        {products.length === 0 ? (
          <EmptyState
            icon={<Boxes size={21} />}
            title="No products to show"
            message="Add products to see their remaining quantities here."
          />
        ) : visibleProducts.length === 0 ? (
          <EmptyState
            icon={<Boxes size={21} />}
            title="No matching products"
            message="There are no products with the selected stock status."
          />
        ) : (
          <div className="table-scroll availability-table-scroll">
            <table className="availability-table">
              <thead><tr><th>SL. NO.</th><th>PRODUCT</th><th>HSN / SAC</th><th>UNIT</th><th>REMAINING</th><th>STATUS</th></tr></thead>
              <tbody>{visibleProducts.map((product, index) => {
                const status = getStatus(product);
                return (
                  <tr key={product.id}>
                    <td className="availability-serial-cell" data-label="SL. NO.">{index + 1}</td>
                    <td className="product-name-cell" data-label="PRODUCT"><strong>{product.name}</strong></td>
                    <td className="muted-cell" data-label="HSN / SAC">{product.hsn || "—"}</td>
                    <td data-label="UNIT">{product.unit}</td>
                    <td className="availability-quantity" data-label="REMAINING">{product.stock} {product.unit}</td>
                    <td data-label="STATUS">
                      <span className={`stock-pill${status === "out" ? " stock-empty" : status === "low" ? " stock-low" : ""}`}>
                        {status === "out" ? "Out of stock" : status === "low" ? "Low stock" : "Available"}
                      </span>
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function HistoryPage({
  movements,
  allMovements,
  products,
  search,
  onSearch,
  onStockIn,
  onStockOut,
  onEdit,
  onPrintBill,
  onRecordPayment,
}: {
  movements: Movement[];
  allMovements: Movement[];
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onStockIn: () => void;
  onStockOut: () => void;
  onEdit: (movement: Movement) => void;
  onPrintBill: (movement: Movement) => void;
  onRecordPayment: (movement: Movement, amount: number, date: string, note: string) => Promise<void>;
}) {
  const [showPartyLedger, setShowPartyLedger] = useState(false);
  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">YOUR RECORD BOOK</span>
          <h1>{showPartyLedger ? "Customer & supplier history" : "All stock records"}</h1>
          <p>{showPartyLedger
            ? "See sales, purchases, and payments for each customer or supplier."
            : "Check each item and date, and correct purchase, sale, or opening-stock mistakes."}</p>
        </div>
        <div className="heading-buttons">
          <button className="button button-outline" type="button" onClick={() => setShowPartyLedger((current) => !current)}>
            <IndianRupee size={16} /> {showPartyLedger ? "All stock records" : "Customer / supplier history"}
          </button>
          <button className="button button-outline" type="button" onClick={onStockIn}><ArrowDownLeft size={16} /> New purchase</button>
          <button className="button button-primary" type="button" onClick={onStockOut}><ArrowUpRight size={16} /> New sale</button>
        </div>
      </div>
      <section className="panel table-panel">
        {showPartyLedger ? (
          <PartyLedgerPage
            movements={allMovements}
            products={products}
            onEditMovement={onEdit}
            onRecordPayment={onRecordPayment}
          />
        ) : (
          <>
            <div className="table-toolbar">
              <div><h2>Stock movement ledger</h2><span className="table-count">{movements.length} entries</span></div>
              <SearchBox value={search} onChange={onSearch} placeholder="Search date, bill, person, or product..." />
            </div>
            {movements.length === 0 ? (
              <EmptyState
                icon={<ClipboardList size={21} />}
                title={search ? "No matching records" : "No stock records yet"}
                message={search ? "Try a different bill number, supplier, customer, or product." : "Purchases, sales, and opening stock will appear here."}
              />
            ) : (
              <MovementTable movements={movements} products={products} onEdit={onEdit} onPrintBill={onPrintBill} />
            )}
          </>
        )}
      </section>
    </>
  );
}

function PartyLedgerPage({
  movements,
  products,
  onEditMovement,
  onRecordPayment,
}: {
  movements: Movement[];
  products: Product[];
  onEditMovement: (movement: Movement) => void;
  onRecordPayment: (movement: Movement, amount: number, date: string, note: string) => Promise<void>;
}) {
  const [kind, setKind] = useState<PartyLedgerKind>("buyer");
  const [selectedParty, setSelectedParty] = useState("");
  const [paymentAmountDraft, setPaymentAmountDraft] = useState("");
  const [paymentDate, setPaymentDate] = useState(todayLocal);
  const [paymentNote, setPaymentNote] = useState("");
  const [paymentError, setPaymentError] = useState("");
  const [savingPayment, setSavingPayment] = useState(false);
  const [recordingPayment, setRecordingPayment] = useState(false);
  const parties = getPartyNames(movements, kind);
  const party = parties.includes(selectedParty) ? selectedParty : parties[0] ?? "";
  const partyMovements = useMemo(() => movements
    .filter((movement) =>
      movement.type === (kind === "buyer" ? "out" : "in")
      && !isOpeningStockMovement(movement)
      && movement.party.trim().toLocaleLowerCase() === party.trim().toLocaleLowerCase())
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
  [movements, kind, party]);
  const paymentMovement = partyMovements[partyMovements.length - 1];
  const movementsById = useMemo(() => new Map(movements.map((movement) => [movement.id, movement])), [movements]);
  const ledger = useMemo(
    () => buildPartyLedger(movements, products, kind, party),
    [movements, products, kind, party],
  );
  const currentDue = Math.max(0, ledger.balance);
  const parsedPaymentAmount = Number(paymentAmountDraft);
  const paymentDraftIsValid = /^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(paymentAmountDraft.trim())
    && parsedPaymentAmount > 0
    && parsedPaymentAmount <= currentDue;
  const dueAfterPayment = paymentDraftIsValid
    ? Math.max(0, Math.round((ledger.balance - parsedPaymentAmount + Number.EPSILON) * 100) / 100)
    : ledger.balance;

  useEffect(() => {
    setPaymentAmountDraft("");
    setPaymentNote("");
    setPaymentError("");
    setRecordingPayment(false);
  }, [kind, party, ledger.balance]);

  function openPaymentForm() {
    setPaymentAmountDraft("");
    setPaymentDate(todayLocal);
    setPaymentNote("");
    setPaymentError("");
    setRecordingPayment(true);
  }

  async function submitPartyPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const enteredAmount = paymentAmountDraft.trim();
    if (!enteredAmount || !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(enteredAmount) || Number(enteredAmount) <= 0) {
      setPaymentError("Enter a payment amount greater than zero with up to two decimal places.");
      return;
    }
    const amount = Math.round((Number(enteredAmount) + Number.EPSILON) * 100) / 100;
    if (ledger.balance <= 0) {
      setPaymentError("There is no amount due for this account.");
      return;
    }
    if (amount > ledger.balance) {
      setPaymentError(`Payment cannot exceed the current due of ${currency(ledger.balance)}.`);
      return;
    }
    if (!paymentDate) {
      setPaymentError("Choose the payment date.");
      return;
    }
    if (!paymentMovement) {
      setPaymentError("A sale or purchase is required before recording a payment.");
      return;
    }

    setSavingPayment(true);
    setPaymentError("");
    try {
      await onRecordPayment(paymentMovement, amount, paymentDate, paymentNote.trim());
      setRecordingPayment(false);
    } catch (error) {
      setPaymentError(messageFromError(error));
    } finally {
      setSavingPayment(false);
    }
  }

  return (
    <div className="party-ledger-page">
      <div className="party-ledger-controls">
        <div className="party-ledger-kind">
          <span>Show history for</span>
          <div className="party-ledger-kind-tabs" role="group" aria-label="History type">
            <button className={kind === "buyer" ? "selected" : ""} type="button" aria-pressed={kind === "buyer"} onClick={() => {
              setKind("buyer");
              setSelectedParty("");
            }}>Customers</button>
            <button className={kind === "supplier" ? "selected" : ""} type="button" aria-pressed={kind === "supplier"} onClick={() => {
              setKind("supplier");
              setSelectedParty("");
            }}>Suppliers</button>
          </div>
          <small>{kind === "buyer"
            ? "Sales add to the amount due. Payments received reduce it."
            : "Purchases add to the amount owed. Payments made reduce it."}</small>
        </div>
        <label>
          <span>Choose {kind === "buyer" ? "customer" : "supplier"}</span>
          <select value={party} onChange={(event) => setSelectedParty(event.target.value)} disabled={parties.length === 0}>
            {parties.length === 0
              ? <option value="">No accounts yet</option>
              : parties.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
      </div>
      {!party ? (
        <EmptyState
          icon={<IndianRupee size={21} />}
          title={`No ${kind === "buyer" ? "customers" : "suppliers"} yet`}
          message={`Add a ${kind === "buyer" ? "customer" : "supplier"} to a sale or purchase to see their history here.`}
        />
      ) : (
        <>
          <div className="party-ledger-summary">
            <div><span>{kind === "buyer" ? "Total sales" : "Total purchases"}</span><strong>{currency(ledger.totalTransactions)}</strong></div>
            <div><span>{kind === "buyer" ? "Payments received" : "Payments made"}</span><strong>{currency(ledger.totalPayments)}</strong></div>
            <div>
              <span>{kind === "buyer" ? "Amount customer still owes" : "Amount still owed to supplier"}</span>
              <strong>{currency(ledger.balance)}</strong>
              {ledger.totalBalanceAdjustments !== 0 && (
                <small className="party-ledger-adjustment-note">
                  {ledger.totalBalanceAdjustments < 0
                    ? `Balance adjustments reduced the amount due by ${currency(Math.abs(ledger.totalBalanceAdjustments))}.`
                    : `Balance adjustments increased the amount due by ${currency(ledger.totalBalanceAdjustments)}.`}
                </small>
              )}
              {ledger.balance > 0 ? (
                <button
                  className="party-ledger-payment-action"
                  type="button"
                  aria-expanded={recordingPayment}
                  aria-controls={recordingPayment ? "party-ledger-payment-form" : undefined}
                  onClick={openPaymentForm}
                >
                  <IndianRupee size={13} /> Record payment
                </button>
              ) : (
                <span className="party-ledger-paid-state">No amount due</span>
              )}
            </div>
          </div>
          {recordingPayment && (
            <form
              className="party-ledger-payment-form"
              id="party-ledger-payment-form"
              onSubmit={(event) => void submitPartyPayment(event)}
            >
              <label className="party-ledger-payment-amount">
                <span>{kind === "buyer" ? "Amount received now" : "Amount paid now"}</span>
                <input
                  type="number"
                  min="0.01"
                  max={currentDue.toFixed(2)}
                  step="0.01"
                  inputMode="decimal"
                  value={paymentAmountDraft}
                  onChange={(event) => {
                    setPaymentAmountDraft(event.target.value);
                    setPaymentError("");
                  }}
                  autoFocus
                  required
                />
              </label>
              <label>
                <span>Payment date</span>
                <input type="date" value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} required />
              </label>
              <label>
                <span>Note (optional)</span>
                <input value={paymentNote} onChange={(event) => setPaymentNote(event.target.value)} placeholder="e.g. cash received" />
              </label>
              <div className="party-ledger-payment-preview" aria-live="polite">
                <span>Due after payment</span>
                <strong>{currency(dueAfterPayment)}</strong>
                <small>{paymentDraftIsValid
                  ? dueAfterPayment === 0 ? "This payment will fully clear the due." : "This amount will remain due."
                  : `Maximum payment: ${currency(currentDue)}`}</small>
              </div>
              <div className="party-ledger-payment-actions">
                <button className="button button-outline" type="button" onClick={() => setRecordingPayment(false)} disabled={savingPayment}>
                  Cancel
                </button>
                <button className="button button-primary" type="submit" disabled={savingPayment}>
                  {savingPayment ? "Saving..." : "Record payment"}
                </button>
              </div>
              <p>Payment cannot be more than the current amount due. The remaining balance is calculated automatically.</p>
              {paymentError && <div className="form-error" role="alert">{paymentError}</div>}
            </form>
          )}
          {ledger.rows.length === 0 ? (
            <EmptyState
              icon={<ClipboardList size={21} />}
              title="No account activity"
              message="Sales, purchases, and dated payments will appear here."
            />
          ) : (
            <>
              <div className="party-ledger-activity-heading">
                <div>
                  <h2>Transaction history</h2>
                  <p>Update a bill or payment to recalculate the amount still due.</p>
                </div>
                <span>{ledger.rows.length} {ledger.rows.length === 1 ? "entry" : "entries"}</span>
              </div>
              <div className="party-ledger-list">
                {ledger.rows.map((row) => {
                  const increasesDue = kind === "buyer" ? row.debit > 0 : row.credit > 0;
                  const movement = movementsById.get(row.movementId);
                  return (
                    <article className="party-ledger-row" key={row.id}>
                      <div className="party-ledger-row-heading">
                        <div>
                          <strong>{row.description}</strong>
                          <div className="party-ledger-row-identifiers">
                            <span>{kind === "buyer" ? "Buyer" : "Supplier"}: <strong>{party}</strong></span>
                            <span className="party-ledger-reference">
                              {kind === "buyer" ? "Invoice no." : "Supplier bill no."}: <strong>{row.reference || "Not entered"}</strong>
                            </span>
                          </div>
                        </div>
                        <time>{row.date ? formatDate(row.date) : "Date not recorded"}</time>
                      </div>
                      <div className="party-ledger-row-values">
                        <div className={increasesDue ? "balance-change-increase" : "balance-change-reduction"}>
                          <span>Change in balance</span>
                          <strong>{increasesDue ? "+" : "-"}{currency(row.debit + row.credit)}</strong>
                        </div>
                        <div className="party-ledger-running-balance">
                          <span>Amount still due after this entry</span>
                          <strong>{currency(row.balance)}</strong>
                        </div>
                      </div>
                      {movement && (
                        <div className="party-ledger-row-actions">
                          <button
                            className="button button-outline"
                            type="button"
                            onClick={() => onEditMovement(movement)}
                            aria-label={`Update amount due for ${row.reference || row.description}`}
                          >
                            <Pencil size={14} /> Update amount due
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function MovementLanding({
  type,
  movements,
  products,
  onAdd,
  onEdit,
  onPrintBill,
}: {
  type: MovementType;
  movements: Movement[];
  products: Product[];
  onAdd: () => void;
  onEdit: (movement: Movement) => void;
  onPrintBill: (movement: Movement) => void;
}) {
  const inbound = type === "in";
  const filtered = [...movements]
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
    .slice(0, 6);

  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">{inbound ? "PURCHASES" : "SALES"}</span>
          <h1>{inbound ? "Purchases" : "Sales"}</h1>
          <p>{inbound ? "Record products you buy from a supplier." : "Record products you sell to a customer."}</p>
        </div>
        <button className="button button-primary" type="button" onClick={onAdd}>
          <Plus size={17} /> New {inbound ? "purchase" : "sale"}
        </button>
      </div>
      <section className={`movement-banner ${inbound ? "banner-in" : "banner-out"}`}>
        <div className="movement-banner-icon">{inbound ? <ArrowDownLeft size={22} /> : <ArrowUpRight size={22} />}</div>
        <div><strong>{inbound ? "Goods bought" : "Goods sold"}</strong>
          <span>{inbound ? "Saving a purchase adds the quantities to your stock." : "A sale reduces stock and checks that enough is available."}</span></div>
        <div className="banner-stats"><span>{movements.length}</span><small>{inbound ? "purchases" : "sales"}</small></div>
        <div className="banner-stats"><span>{movements.reduce((sum, movement) => sum + movement.lines.length, 0)}</span><small>products recorded</small></div>
      </section>
      <section className="panel recent-panel">
        <div className="panel-heading">
          <div><h2>Latest {inbound ? "purchases" : "sales"}</h2><p>Most recent entries in this list</p></div>
          <span className={`movement-badge ${inbound ? "badge-in" : "badge-out"}`}>{inbound ? "PURCHASE" : "SALE"}</span>
        </div>
        {filtered.length === 0 ? (
          <EmptyState
            icon={inbound ? <ArrowDownLeft size={21} /> : <ArrowUpRight size={21} />}
            title={`No ${inbound ? "purchases" : "sales"} yet`}
            message={`Record a ${inbound ? "purchase" : "sale"} to update your stock and keep the amount in your records.`}
          />
        ) : <MovementTable movements={filtered} products={products} onEdit={onEdit} onPrintBill={onPrintBill} />}
      </section>
    </>
  );
}

function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <label className="search-box">
      <Search size={16} />
      <input value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} />
      {value && <button type="button" aria-label="Clear search" onClick={() => onChange("")}><X size={14} /></button>}
    </label>
  );
}

function MovementTable({
  movements,
  products,
  onEdit,
  onPrintBill,
  filterProductId,
}: {
  movements: Movement[];
  products: Product[];
  onEdit?: (movement: Movement) => void;
  onPrintBill?: (movement: Movement) => void;
  filterProductId?: string;
}) {
  return (
    <div className="table-scroll movement-table-scroll">
      <table className={`movement-table${onEdit || onPrintBill ? " has-actions" : ""}`}>
        <thead><tr>
          <th>SL. NO.</th><th>ENTRY</th><th>BILL / REF</th><th>SUPPLIER / CUSTOMER / SOURCE</th><th>DATE</th>
          <th>ITEMS · QUANTITY</th><th className="align-right">AMOUNT</th>
          {(onEdit || onPrintBill) && <th className="record-actions-heading">ACTION</th>}
        </tr></thead>
        <tbody>
          {movements.map((movement, index) => {
            const openingStock = isOpeningStockMovement(movement);
            const visibleLines = movement.lines.filter(
              (line) => !filterProductId || line.productId === filterProductId,
            );
            const visibleTotal = filterProductId
              ? visibleLines.reduce((sum, line) => sum + amountForLine(line), 0)
              : movement.total;
            return (
              <tr key={movement.id}>
                <td className="movement-serial-cell" data-label="SL. NO.">{index + 1}</td>
                <td className="movement-type-cell"><span className={`movement-badge ${movement.type === "in" ? "badge-in" : "badge-out"}`}>
                  {movement.type === "in" ? <ArrowDownLeft size={13} /> : <ArrowUpRight size={13} />}
                  {openingStock ? "OPENING STOCK" : movement.type === "in" ? "PURCHASE" : "SALE"}
                </span></td>
                <td className="reference-cell movement-reference-cell">
                  {openingStock ? "Opening stock" : movement.reference || "—"}
                  {movement.syncStatus !== "synced" && (
                    <span className={`record-sync-state ${movement.syncStatus}`}>{movement.syncStatus === "conflict" ? "Needs review" : "Waiting to sync"}</span>
                  )}
                </td>
                <td className="movement-party-cell" data-label={openingStock ? "Opening stock" : movement.type === "in" ? "Supplier" : "Customer"}>{movement.party || "—"}</td>
                <td className="muted-cell movement-date-cell">{formatDate(movement.date)}</td>
                <td className="movement-items-cell">
                  <div className="items-cell">
                    {visibleLines.map((line, index) => {
                      const product = products.find((item) => item.id === line.productId);
                      return (
                        <span className="record-item" key={`${line.productId}-${index}`}>
                          <strong>{product?.name ?? "Deleted product"}</strong>
                          <span>Qty {movementLineQuantity(line, product)}</span>
                        </span>
                      );
                    })}
                  </div>
                </td>
                <td className="align-right amount-cell movement-amount-cell">{currency(visibleTotal)}</td>
                {(onEdit || onPrintBill) && (
                  <td className="record-actions">
                    {!openingStock && movement.type === "out" && onPrintBill && <button
                      className="icon-button record-bill-button"
                      type="button"
                      aria-label={`Print sales invoice ${movement.reference || formatDate(movement.date)}`}
                      title="Print sales invoice or save as PDF"
                      onClick={() => onPrintBill(movement)}
                    >
                      <Printer size={14} />
                      <span className="record-edit-label">Bill</span>
                    </button>}
                    {onEdit && <button
                      className="icon-button record-edit-button"
                      type="button"
                      aria-label={`Edit ${openingStock ? "opening stock" : movement.type === "in" ? "purchase" : "sale"} ${movement.reference || formatDate(movement.date)}`}
                      title="Edit record"
                      onClick={() => onEdit(movement)}
                    >
                      <Pencil size={14} />
                      <span className="record-edit-label">Edit</span>
                    </button>}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EmptyState({
  icon,
  title,
  message,
}: {
  icon: React.ReactNode;
  title: string;
  message: string;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon">{icon}</div>
      <strong>{title}</strong>
      <p>{message}</p>
    </div>
  );
}

function CloudSyncModal({
  config,
  email,
  syncState,
  syncError,
  outbox,
  onClose,
  onSaveConfig,
  onSignIn,
  onSignOut,
  onSync,
  onRetryConflicts,
}: {
  config: CloudConfig;
  email: string;
  syncState: string;
  syncError: string;
  outbox: LocalOutboxItem[];
  onClose: () => void;
  onSaveConfig: (config: CloudConfig) => Promise<void>;
  onSignIn: (email: string, password: string) => Promise<void>;
  onSignOut: () => Promise<void>;
  onSync: () => Promise<void>;
  onRetryConflicts: () => Promise<void>;
}) {
  const [supabaseUrl, setSupabaseUrl] = useState(config.supabaseUrl);
  const [supabaseAnonKey, setSupabaseAnonKey] = useState(config.supabaseAnonKey);
  const [organizationId, setOrganizationId] = useState(config.organizationId);
  const [loginEmail, setLoginEmail] = useState(email);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const conflicts = outbox.filter((item) => item.status === "conflict");
  const pending = outbox.filter((item) => item.status === "pending");

  async function saveConfiguration() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await onSaveConfig({ supabaseUrl: supabaseUrl.trim(), supabaseAnonKey: supabaseAnonKey.trim(), organizationId: organizationId.trim() });
      setMessage("Cloud settings saved on this computer.");
    } catch (saveError) {
      setError(messageFromError(saveError));
    } finally {
      setBusy(false);
    }
  }

  async function submitSignIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await onSignIn(loginEmail.trim(), password);
      setPassword("");
      setMessage("Signed in. Initial sync is starting.");
    } catch (signInError) {
      setError(messageFromError(signInError));
    } finally {
      setBusy(false);
    }
  }

  async function runSync() {
    setBusy(true);
    setError("");
    try {
      await onSync();
    } catch (syncFailure) {
      setError(messageFromError(syncFailure));
    } finally {
      setBusy(false);
    }
  }

  async function retryFailed() {
    setBusy(true);
    setError("");
    try {
      await onRetryConflicts();
    } catch (retryError) {
      setError(messageFromError(retryError));
    } finally {
      setBusy(false);
    }
  }

  async function submitSignOut() {
    setBusy(true);
    setError("");
    try {
      await onSignOut();
      setMessage("Signed out. Local data remains available on this computer.");
    } catch (signOutError) {
      setError(messageFromError(signOutError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalFrame
      title="Cloud sync"
      subtitle="Connect this computer to your shared Supabase inventory."
      onClose={onClose}
      wide
    >
      <div className="cloud-modal-body">
        <div className="cloud-status-card">
          <div className="cloud-status-icon"><Cloud size={18} /></div>
          <div className="cloud-status-copy">
            <strong>{email ? `Signed in as ${email}` : syncState === "local" ? "Local-only mode" : "Not signed in"}</strong>
            <span>{email ? "Local stock changes are queued and synced when online." : "Local changes remain on this computer until you configure and sign in."}</span>
          </div>
          {email
            ? <button className="button button-outline" type="button" onClick={() => void submitSignOut()} disabled={busy}><LogOut size={14} /> Sign out</button>
            : <span className={`sync-state-pill ${syncState}`}>{syncState === "offline" ? "Offline" : "Not connected"}</span>}
        </div>

        <div className="cloud-config-section">
          <div className="cloud-section-heading">
            <strong>Supabase project</strong>
            <span>Use the project URL and anon/public key from Project Settings → API.</span>
          </div>
          <FormField label="Project URL" required>
            <input value={supabaseUrl} onChange={(event) => setSupabaseUrl(event.target.value)} placeholder="https://your-project.supabase.co" />
          </FormField>
          <FormField label="Anon / publishable key" required>
            <input type="password" autoComplete="off" value={supabaseAnonKey} onChange={(event) => setSupabaseAnonKey(event.target.value)} placeholder="Your Supabase anon or publishable key" />
          </FormField>
          <FormField label="Organization ID" required>
            <input value={organizationId} onChange={(event) => setOrganizationId(event.target.value)} placeholder="UUID supplied by your administrator" />
          </FormField>
          <div className="cloud-key-note"><CircleAlert size={14} /> Never use a Supabase service-role/secret key in the desktop app.</div>
          <button className="button button-outline cloud-save-button" type="button" onClick={() => void saveConfiguration()} disabled={busy}>
            <Check size={14} /> Save cloud settings
          </button>
        </div>

        <form className="cloud-login-section" onSubmit={submitSignIn}>
          <div className="cloud-section-heading">
            <strong>Account</strong>
            <span>Sign in with an account that your administrator added to this organization.</span>
          </div>
          <div className="form-grid">
            <FormField label="Email">
              <input type="email" autoComplete="username" value={loginEmail} onChange={(event) => setLoginEmail(event.target.value)} placeholder="you@example.com" />
            </FormField>
            <FormField label="Password">
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Account password" />
            </FormField>
          </div>
          <div className="cloud-account-actions">
            <span>Offline changes queued: <strong>{pending.length}</strong>{conflicts.length > 0 && <> · Needs review: <strong>{conflicts.length}</strong></>}</span>
            <button className="button button-primary" type="submit" disabled={busy || Boolean(email) || !supabaseUrl || !supabaseAnonKey || !organizationId}>
              <LogIn size={14} /> Sign in
            </button>
          </div>
        </form>

        {conflicts.length > 0 && (
          <div className="cloud-conflicts">
            <div className="cloud-section-heading">
              <strong>Changes needing review</strong>
              <span>These changes are preserved locally and were not applied to shared stock.</span>
            </div>
            {conflicts.map((item) => (
              <div className="conflict-row" key={item.id}>
                <CircleAlert size={14} />
                <span>{item.operation === "movement" ? "Stock movement" : "Product"} · {item.error || "Sync failed"}</span>
              </div>
            ))}
            <button className="button button-outline" type="button" onClick={() => void retryFailed()} disabled={busy || !email}>
              <RefreshCw size={14} /> Retry changes
            </button>
          </div>
        )}

        {email && (
          <div className="cloud-footer">
            <span>{syncError || (message || "Changes sync automatically while this app is open and connected.")}</span>
            <button className="button button-primary" type="button" onClick={() => void runSync()} disabled={busy}>
              <RefreshCw size={14} /> Sync now
            </button>
          </div>
        )}
        {(error || message) && <div className={error ? "form-error" : "form-success"} role={error ? "alert" : "status"}>{error || message}</div>}
      </div>
    </ModalFrame>
  );
}

function ModalFrame({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
  printable = false,
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  printable?: boolean;
}) {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className={`modal-backdrop${printable ? " bill-modal-backdrop" : ""}`} onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className={`modal${wide ? " modal-wide" : ""}${printable ? " bill-modal" : ""}`} role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div className="modal-heading">
          <div><h2 id="modal-title">{title}</h2><p>{subtitle}</p></div>
          <button className="icon-button close-button" type="button" aria-label="Close dialog" onClick={onClose}><X size={18} /></button>
        </div>
        {children}
      </section>
    </div>
  );
}

function ProductModal({
  product,
  onClose,
  onSave,
}: {
  product?: Product;
  onClose: () => void;
  onSave: (product: LocalProductInput) => Promise<void>;
}) {
  const [name, setName] = useState(product?.name ?? "");
  const [hsn, setHsn] = useState(product?.hsn ?? "");
  const [unit, setUnit] = useState(product?.unit ?? "pcs");
  const [piecesPerBox, setPiecesPerBox] = useState(product?.piecesPerBox == null ? "" : String(product.piecesPerBox));
  const [minStock, setMinStock] = useState(product ? String(product.minStock) : "");
  const [gstRate, setGstRate] = useState(product?.gstRate == null ? "" : String(product.gstRate));
  const [purchaseRate, setPurchaseRate] = useState(product ? String(product.purchaseRate) : "");
  const [saleRate, setSaleRate] = useState(product ? String(product.saleRate) : "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reorder = minStock.trim() ? Number(minStock) : 0;
    const boxCount = piecesPerBox.trim() ? Number(piecesPerBox) : null;
    if (!name.trim()) return setError("Enter a product name.");
    if (!unit.trim()) return setError("Enter a unit for this product.");
    if (!Number.isFinite(reorder) || reorder < 0) return setError("Reorder level must be zero or more.");
    const gst = gstRate.trim() ? Number(gstRate) : 0;
    if (!Number.isFinite(gst) || gst < 0 || gst > 100) return setError("GST rate must be between 0 and 100 percent.");
    const purchase = purchaseRate.trim() ? Number(purchaseRate) : 0;
    const sale = saleRate.trim() ? Number(saleRate) : 0;
    if (!Number.isFinite(purchase) || purchase < 0) return setError("Purchase price must be zero or more.");
    if (!Number.isFinite(sale) || sale < 0) return setError("Sale price must be zero or more.");
    if (boxCount !== null && (!Number.isInteger(boxCount) || boxCount <= 0)) {
      return setError("Pieces per box must be a whole number greater than zero.");
    }
    if (boxCount !== null && !["pc", "pcs", "piece", "pieces"].includes(unit.trim().toLowerCase())) {
      return setError("Set the stock unit to pieces to use box conversion.");
    }
    setSaving(true);
    setError("");
    try {
      await onSave({
        name: name.trim(),
        hsn: hsn.trim(),
        unit: unit.trim(),
        piecesPerBox: boxCount,
        gstRate: gst,
        minStock: reorder,
        purchaseRate: purchase,
        saleRate: sale,
      });
    } catch (saveError) {
      setError(messageFromError(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalFrame
      title={product ? "Edit product" : "Add a product"}
      subtitle={product ? "Update catalogue details without changing stock or past records." : "Set up an item before recording its stock."}
      onClose={onClose}
    >
      <form className="modal-form" onSubmit={submit}>
        <FormField label="Product name" required>
          <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Engine oil 20W-50" />
        </FormField>
        <div className="form-grid">
          <FormField label="HSN / SAC">
            <input value={hsn} onChange={(event) => setHsn(event.target.value)} placeholder="e.g. 27101980" />
          </FormField>
          <FormField label="Unit" required>
            <input value={unit} onChange={(event) => setUnit(event.target.value)} placeholder="e.g. can, pcs, kg" />
          </FormField>
        </div>
        <FormField label="Pieces per box / carton">
          <input
            type="number"
            min="1"
            step="1"
            value={piecesPerBox}
            onChange={(event) => setPiecesPerBox(event.target.value)}
            placeholder="Optional, e.g. 24"
          />
          <small className="field-hint">Stock stays in pieces; purchases and sales can be entered in pieces or boxes.</small>
        </FormField>
        <FormField label="Default GST rate (%)">
          <input type="number" min="0" max="100" step="0.01" value={gstRate} placeholder="0" onChange={(event) => {
            const value = normalizeNumericDraft(event.currentTarget.value);
            if (value !== event.currentTarget.value) event.currentTarget.value = value;
            setGstRate(value);
          }} />
          <small className="field-hint">This rate will be suggested on purchases and sales and can be changed on each bill.</small>
        </FormField>
        <div className="form-grid">
          <FormField label="Purchase price">
            <input type="number" min="0" step="any" value={purchaseRate} placeholder="0" onChange={(event) => {
              const value = normalizeNumericDraft(event.currentTarget.value);
              if (value !== event.currentTarget.value) event.currentTarget.value = value;
              setPurchaseRate(value);
            }} />
          </FormField>
          <FormField label="Sale price">
            <input type="number" min="0" step="any" value={saleRate} placeholder="0" onChange={(event) => {
              const value = normalizeNumericDraft(event.currentTarget.value);
              if (value !== event.currentTarget.value) event.currentTarget.value = value;
              setSaleRate(value);
            }} />
          </FormField>
        </div>
        <FormField label="Low-stock alert at">
          <div className="input-suffix">
            <input type="number" min="0" step="any" value={minStock} placeholder="0" onChange={(event) => {
              const value = normalizeNumericDraft(event.currentTarget.value);
              if (value !== event.currentTarget.value) event.currentTarget.value = value;
              setMinStock(value);
            }} />
            <span>{unit || "units"}</span>
          </div>
          <small className="field-hint">You’ll see an alert when stock reaches this quantity.</small>
        </FormField>
        {error && <div className="form-error"><CircleAlert size={15} />{error}</div>}
        <div className="modal-footer">
          <button className="button button-outline" type="button" onClick={onClose}>Cancel</button>
          <button className="button button-primary" type="submit" disabled={saving}>
            {product ? <Check size={16} /> : <Plus size={16} />} {product ? "Save changes" : "Add product"}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function BulkOpeningModal({
  products,
  movements,
  onClose,
  onAddProduct,
  onSave,
}: {
  products: Product[];
  movements: Movement[];
  onClose: () => void;
  onAddProduct: () => void;
  onSave: (entry: LocalMovementInput) => Promise<void>;
}) {
  const [date, setDate] = useState(todayLocal);
  const [quantities, setQuantities] = useState<Record<string, { quantity: string; unit: string }>>(
    () => Object.fromEntries(products.map((product) => [
      product.id,
      { quantity: "", unit: product.unit },
    ])),
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const productsWithOpeningStock = new Set(
    movements
      .filter(isOpeningStockMovement)
      .flatMap((movement) => movement.lines.map((line) => line.productId)),
  );
  const eligibleCount = products.filter((product) => !productsWithOpeningStock.has(product.id)).length;

  function updateQuantity(product: Product, patch: Partial<{ quantity: string; unit: string }>) {
    setQuantities((current) => ({
      ...current,
      [product.id]: { ...current[product.id], ...patch },
    }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!date) return setError("Choose the opening-stock date.");
    const lines: MovementLine[] = [];
    try {
      for (const product of products) {
        if (productsWithOpeningStock.has(product.id)) continue;
        const row = quantities[product.id];
        const quantity = Number(row?.quantity ?? 0);
        if (!Number.isFinite(quantity) || quantity < 0) {
          throw new Error(`Enter a valid opening quantity for ${product.name}.`);
        }
        if (quantity === 0) continue;
        const unit = row?.unit ?? product.unit;
        const factor = entryFactor(product, unit);
        lines.push({
          productId: product.id,
          quantity: quantity * factor,
          rate: 0,
          discount: 0,
          entryQuantity: quantity,
          entryUnit: unit,
          entryRate: 0,
        });
      }
      if (lines.length === 0) throw new Error("Enter a quantity for at least one product.");
      setSaving(true);
      setError("");
      await onSave({ date, reference: "", party: "", lines });
    } catch (saveError) {
      setError(messageFromError(saveError));
      setSaving(false);
    }
  }

  return (
    <ModalFrame
      title="Bulk opening stock"
      subtitle="Enter starting quantities for multiple products in one dated stock record."
      onClose={onClose}
      wide
    >
      {products.length === 0 ? (
        <div className="bulk-opening-empty">
          <EmptyState
            icon={<Boxes size={21} />}
            title="No products to display"
            message="Add products to your catalogue first. They will appear here so you can enter their starting stock together."
          />
          <div className="modal-footer">
            <button className="button button-outline" type="button" onClick={onClose}>Close</button>
            <button className="button button-primary" type="button" onClick={onAddProduct}>
              <Plus size={16} /> Add first product
            </button>
          </div>
        </div>
      ) : (
      <form className="modal-form bulk-opening-form" onSubmit={(event) => void submit(event)}>
        <div className="form-grid bulk-opening-date">
          <FormField label="Opening-stock date" required>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </FormField>
        </div>
        <div className="bulk-opening-note">
          Enter the quantity on hand when you started using this app. Existing purchase or sale records do not prevent an opening balance; each product can have only one.
        </div>
        <div className="bulk-opening-count">
          <strong>{eligibleCount} available</strong>
          <span>{products.length - eligibleCount} already recorded</span>
        </div>
        {eligibleCount === 0 && (
          <div className="bulk-opening-locked-note" role="status">
            An opening balance has already been recorded for every listed product. Use a purchase entry to add more stock.
          </div>
        )}
        <div className="bulk-stock-list">
          {products.map((product) => {
            const alreadyRecorded = productsWithOpeningStock.has(product.id);
            const row = quantities[product.id] ?? { quantity: "", unit: product.unit };
            return (
              <div className={`bulk-stock-row${alreadyRecorded ? " locked" : ""}`} key={product.id}>
                <div className="bulk-stock-product">
                  <strong>{product.name}</strong>
                  <span>{product.stock} {product.unit} currently available</span>
                  {alreadyRecorded && <small>Opening stock already recorded</small>}
                </div>
                <label className="bulk-stock-quantity">
                  <span>Opening quantity</span>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={row.quantity}
                    disabled={alreadyRecorded}
                    onChange={(event) => updateQuantity(product, { quantity: event.target.value })}
                    aria-label={`Opening quantity for ${product.name}`}
                  />
                </label>
                <label className="bulk-stock-unit">
                  <span>Unit</span>
                  <select
                    value={row.unit}
                    disabled={alreadyRecorded}
                    onChange={(event) => updateQuantity(product, { unit: event.target.value })}
                    aria-label={`Opening quantity unit for ${product.name}`}
                  >
                    <option value={product.unit}>{product.unit}</option>
                    {product.piecesPerBox && <option value="box">Box / carton</option>}
                  </select>
                </label>
              </div>
            );
          })}
        </div>
        {error && <div className="form-error"><CircleAlert size={15} />{error}</div>}
        <div className="modal-footer">
          <button className="button button-outline" type="button" onClick={onClose}>Cancel</button>
          <button className="button button-primary" type="submit" disabled={saving || eligibleCount === 0}>
            <Check size={16} /> Save opening stock
          </button>
        </div>
      </form>
      )}
    </ModalFrame>
  );
}

function ProductHistoryModal({
  product,
  products,
  movements,
  onClose,
}: {
  product: Product;
  products: Product[];
  movements: Movement[];
  onClose: () => void;
}) {
  const history = movements
    .filter((movement) => movement.lines.some((line) => line.productId === product.id))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return (
    <ModalFrame
      title={`${product.name} transaction history`}
      subtitle={`${history.length} purchase, sale, or opening-stock ${history.length === 1 ? "record" : "records"} · current stock ${product.stock} ${product.unit}`}
      onClose={onClose}
      wide
    >
      {history.length === 0 ? (
        <EmptyState
          icon={<ClipboardList size={21} />}
          title="No transactions for this product"
          message="Purchases, sales, and opening stock will appear here."
        />
      ) : (
        <MovementTable movements={history} products={products} filterProductId={product.id} />
      )}
    </ModalFrame>
  );
}

function MovementModal({
  type,
  movement,
  products,
  onClose,
  onSave,
}: {
  type: MovementType;
  movement?: Movement;
  products: Product[];
  onClose: () => void;
  onSave: (type: MovementType, entry: LocalMovementInput, movement?: Movement) => Promise<void>;
}) {
  const inbound = type === "in";
  const openingStock = Boolean(movement && isOpeningStockMovement(movement));
  const [date, setDate] = useState(movement?.date ?? todayLocal);
  const [reference, setReference] = useState(movement?.reference ?? "");
  const [party, setParty] = useState(movement?.party ?? "");
  const [partyState, setPartyState] = useState(movement?.partyState ?? "");
  const [consignee, setConsignee] = useState(movement?.consignee ?? "");
  const [paymentMode, setPaymentMode] = useState<LocalPaymentMode>(movement?.paymentMode ?? "");
  const [otherPaymentMethod, setOtherPaymentMethod] = useState(movement?.otherPaymentMethod ?? "");
  const [amountPaid, setAmountPaid] = useState(movement?.amountPaid ?? 0);
  const [amountPaidDraft, setAmountPaidDraft] = useState(String(movement?.amountPaid ?? 0));
  const [paymentDate, setPaymentDate] = useState(todayLocal);
  const [invoiceDetails, setInvoiceDetails] = useState({
    originalInvoiceNo: movement?.originalInvoiceNo ?? "",
    originalInvoiceDate: movement?.originalInvoiceDate ?? "",
    otherReferences: movement?.otherReferences ?? "",
    buyerOrderNo: movement?.buyerOrderNo ?? "",
    buyerOrderDate: movement?.buyerOrderDate ?? "",
    dispatchDocNo: movement?.dispatchDocNo ?? "",
    dispatchedThrough: movement?.dispatchedThrough ?? "",
    destination: movement?.destination ?? "",
    termsOfDelivery: movement?.termsOfDelivery ?? "",
  });
  const [lines, setLines] = useState<MovementLine[]>(movement
    ? movement.lines.map((line) => {
      const product = products.find((item) => item.id === line.productId);
      return {
        ...line,
        gstRate: inbound ? line.gstRate : 18,
        quantity: line.entryQuantity ?? line.quantity,
        rate: line.entryRate ?? line.rate,
        entryUnit: line.entryUnit ?? product?.unit,
      };
    })
    : [{ productId: "", quantity: 1, rate: 0, discount: 0, gstRate: inbound ? 0 : 18 }]);
  const [lineNumberDrafts, setLineNumberDrafts] = useState(() => movement
    ? movement.lines.map((line) => ({
      quantity: String(line.entryQuantity ?? line.quantity),
      rate: String(line.entryRate ?? line.rate),
      discount: String(line.discount),
      gstRate: inbound ? String(line.gstRate ?? 0) : "18",
    }))
    : [{ quantity: "1", rate: "", discount: "0", gstRate: inbound ? "0" : "18" }]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const totals = useMemo(
    () => calculateMovementTotals(lines, type),
    [lines, type],
  );
  const roundedTotal = Math.round(totals.total);
  const recordedAccountBalanceChanges = (movement?.paymentHistory ?? [])
    .reduce((sum, entry) => {
      if (entry.entryType === "balance_adjustment") return sum + entry.amount;
      if (entry.entryType === "account_payment") return sum - entry.amount;
      return sum;
    }, 0);
  const dueAmount = Math.round((Math.max(0, roundedTotal - amountPaid) + recordedAccountBalanceChanges) * 100) / 100;

  function updateLine(index: number, patch: Partial<MovementLine>) {
    setLines((current) => current.map((line, lineIndex) =>
      lineIndex === index ? { ...line, ...patch } : line,
    ));
  }

  function updateAmountPaid(event: ChangeEvent<HTMLInputElement>) {
    const rawValue = event.currentTarget.value;
    const value = normalizeNumericDraft(rawValue);
    if (value !== rawValue) event.currentTarget.value = value;
    setAmountPaidDraft(value);
    const number = Number(value);
    setAmountPaid(Number.isFinite(number) ? number : 0);
  }

  function updateInvoiceDetail(
    field: keyof typeof invoiceDetails,
    value: string,
  ) {
    setInvoiceDetails((current) => ({ ...current, [field]: value }));
  }

  function updateLineNumber(index: number, field: "quantity" | "rate" | "discount" | "gstRate", event: ChangeEvent<HTMLInputElement>) {
    if (field === "gstRate" && !inbound) return;
    const rawValue = event.currentTarget.value;
    const value = normalizeNumericDraft(rawValue);
    if (value !== rawValue) event.currentTarget.value = value;
    setLineNumberDrafts((current) => current.map((draft, lineIndex) =>
      lineIndex === index ? { ...draft, [field]: value } : draft,
    ));
    const number = Number(value);
    updateLine(index, { [field]: Number.isFinite(number) ? number : 0 });
  }

  function selectProduct(index: number, productId: string) {
    const product = products.find((item) => item.id === productId);
    const rate = product ? (inbound ? product.purchaseRate : product.saleRate) : 0;
    const gstRate = inbound ? product?.gstRate ?? 0 : 18;
    updateLine(index, {
      productId,
      rate,
      discount: 0,
      gstRate,
      entryUnit: product?.unit,
    });
    setLineNumberDrafts((current) => current.map((draft, lineIndex) => lineIndex === index
      ? { ...draft, rate: rate === 0 ? "" : String(rate), discount: "0", gstRate: String(gstRate) }
      : draft));
  }

  function changeEntryUnit(index: number, unit: string) {
    const line = lines[index];
    const product = products.find((item) => item.id === line.productId);
    if (!product) {
      updateLine(index, { entryUnit: unit });
      return;
    }
    try {
      const currentUnit = line.entryUnit ?? product.unit;
      const rate = line.rate / entryFactor(product, currentUnit) * entryFactor(product, unit);
      updateLine(index, { entryUnit: unit, rate });
      setLineNumberDrafts((current) => current.map((draft, lineIndex) => lineIndex === index
        ? { ...draft, rate: String(rate) }
        : draft));
    } catch (error) {
      setError(messageFromError(error));
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!date) return setError("Choose an entry date.");
    if (lines.some((line) => !line.productId)) return setError("Choose a product for every line.");
    if (lineNumberDrafts.some((draft) =>
      Object.values(draft).some((value) => value !== "" && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)),
    )) {
      return setError("Enter valid numbers for quantity, price, discount, and GST.");
    }
    if (amountPaidDraft !== "" && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(amountPaidDraft)) {
      return setError("Enter a valid amount paid.");
    }
    if (!openingStock && amountPaid > roundedTotal + 1e-8 && amountPaid > (movement?.amountPaid ?? 0) + 1e-8) {
      return setError("Amount paid cannot exceed the rounded invoice total.");
    }
    if (!openingStock && amountPaid > (movement?.amountPaid ?? 0) && !paymentMode) {
      return setError("Choose UPI, Cash, or Other when recording a payment.");
    }
    if (!openingStock && paymentMode === "other" && !otherPaymentMethod.trim()) {
      return setError("Enter the other payment method.");
    }
    if (lines.some((line) => !Number.isFinite(line.quantity) || line.quantity <= 0)) {
      return setError("Every quantity must be greater than zero.");
    }
    if (lines.some((line) => !Number.isFinite(line.rate) || line.rate < 0)) {
      return setError("Rates must be zero or more.");
    }
    if (lines.some((line) => !Number.isFinite(line.discount) || line.discount < 0 || line.discount > 100)) {
      return setError("Discount must be between 0 and 100 percent.");
    }
    if (lines.some((line) => !Number.isFinite(line.gstRate ?? 0) || (line.gstRate ?? 0) < 0 || (line.gstRate ?? 0) > 100)) {
      return setError("GST rates must be between 0 and 100 percent.");
    }
    if (!inbound) {
      const requested = new Map<string, number>();
      for (const line of lines) {
        const product = products.find((item) => item.id === line.productId);
        if (!product) return setError("A selected product is no longer available.");
        const unit = line.entryUnit ?? product.unit;
        try {
          requested.set(
            line.productId,
            (requested.get(line.productId) ?? 0) + line.quantity * entryFactor(product, unit),
          );
        } catch (error) {
          return setError(messageFromError(error));
        }
      }
      const restoredQuantities = new Map<string, number>();
      if (movement?.type === "out") {
        for (const line of movement.lines) {
          restoredQuantities.set(line.productId, (restoredQuantities.get(line.productId) ?? 0) + line.quantity);
        }
      }
      const shortage = [...requested.entries()].find(([productId, quantity]) => {
        const product = products.find((item) => item.id === productId);
        return !product || quantity > product.stock + (restoredQuantities.get(productId) ?? 0);
      });
      if (shortage) {
        const product = products.find((item) => item.id === shortage[0]);
        return setError(`Not enough ${product?.name ?? "product"} in stock. Available after this correction: ${(product?.stock ?? 0) + (restoredQuantities.get(shortage[0]) ?? 0)} ${product?.unit ?? "units"}.`);
      }
    }

    setSaving(true);
    setError("");
    try {
      const storedLines = lines.map((line) => {
        const product = products.find((item) => item.id === line.productId);
        if (!product) throw new Error("A selected product is no longer available.");
        const unit = line.entryUnit ?? product.unit;
        const factor = entryFactor(product, unit);
        return {
          ...line,
          gstRate: inbound ? line.gstRate : 18,
          quantity: line.quantity * factor,
          rate: line.rate / factor,
          entryQuantity: line.quantity,
          entryUnit: unit,
          entryRate: line.rate,
        };
      });
      await onSave(type, {
        date,
        reference: reference.trim(),
        party: party.trim(),
        partyState: partyState.trim(),
        consignee: consignee.trim(),
        paymentMode,
        otherPaymentMethod: otherPaymentMethod.trim(),
        amountPaid,
        paymentDate,
        ...(inbound ? {} : invoiceDetails),
        lines: storedLines,
      }, movement);
    } catch (saveError) {
      setError(messageFromError(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalFrame
      title={movement ? `Edit ${openingStock ? "opening stock" : inbound ? "purchase" : "sale"}` : inbound ? "Record a purchase" : "Record a sale"}
      subtitle={movement ? "Update the bill total or paid/received amount. The amount still due recalculates automatically." : inbound ? "Enter the supplier, bill, products, and purchase amount." : "Enter the customer, bill, products, and sale amount."}
      onClose={onClose}
      wide
    >
      <form className="modal-form movement-form" onSubmit={submit}>
        <div className={`form-grid movement-parties-grid${!inbound && !openingStock ? " movement-parties-grid-sale" : ""}`}>
          <FormField label={openingStock ? "Opening note" : inbound ? "Supplier" : "Buyer (Bill to)"}>
            <input autoFocus value={party} onChange={(event) => setParty(event.target.value)} placeholder={openingStock ? "Opening balance" : inbound ? "Supplier name" : "Buyer name"} />
          </FormField>
          {!inbound && !openingStock && <FormField label="Consignee (Ship to)">
            <input value={consignee} onChange={(event) => setConsignee(event.target.value)} placeholder="Consignee name" />
          </FormField>}
          {!openingStock && <FormField label="Party state">
            <input value={partyState} onChange={(event) => setPartyState(event.target.value)} placeholder="e.g. Maharashtra" />
          </FormField>}
          <FormField label={openingStock ? "Reference" : inbound ? "Supplier bill / reference" : "Bill / invoice number"}>
            <input value={reference} onChange={(event) => setReference(event.target.value)} placeholder={openingStock ? "Opening stock" : inbound ? "e.g. supplier invoice number" : "e.g. INV-001"} />
          </FormField>
          <FormField label="Date" required>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </FormField>
        </div>

        {!openingStock && (
          <div className="payment-entry-fields">
            <FormField label="Mode/Terms of Payment">
              <select value={paymentMode} onChange={(event) => setPaymentMode(event.target.value as LocalPaymentMode)}>
                <option value="">Select payment mode</option>
                <option value="upi">UPI</option>
                <option value="cash">Cash</option>
                <option value="other">Other</option>
              </select>
            </FormField>
            {paymentMode === "other" && <FormField label="Other payment method" required>
              <input required value={otherPaymentMethod} onChange={(event) => setOtherPaymentMethod(event.target.value)} placeholder="Enter payment method" />
            </FormField>}
            <FormField label={movement
              ? inbound ? "Total paid so far" : "Total received so far"
              : inbound ? "Amount paid" : "Amount received"}>
              <input aria-label={movement
                ? inbound ? "Total paid so far" : "Total received so far"
                : inbound ? "Amount paid" : "Amount received"} inputMode="decimal" value={amountPaidDraft} onChange={updateAmountPaid} placeholder="0.00" />
            </FormField>
            <FormField label="Payment date">
              <input aria-label="Payment date" type="date" value={paymentDate} onChange={(event) => setPaymentDate(event.target.value)} />
            </FormField>
            <div className="payment-due-summary">
              <span>{inbound ? "Due to supplier" : "Due from buyer"}</span>
              <strong>{currency(dueAmount)}</strong>
            </div>
            {movement && <small className="payment-history-note">Changes to the paid total are recorded as dated payment entries.</small>}
          </div>
        )}

        {!inbound && !openingStock && (
          <section className="invoice-extra-section">
            <div className="invoice-extra-heading">
              <strong>Additional invoice details</strong>
              <span>Optional fields printed on the sales invoice.</span>
            </div>
            <div className="form-grid invoice-extra-fields">
              <FormField label="Original Invoice No.">
                <input value={invoiceDetails.originalInvoiceNo} onChange={(event) => updateInvoiceDetail("originalInvoiceNo", event.target.value)} />
              </FormField>
              <FormField label="Original Invoice Date">
                <input type="date" value={invoiceDetails.originalInvoiceDate} onChange={(event) => updateInvoiceDetail("originalInvoiceDate", event.target.value)} />
              </FormField>
              <FormField label="Other References">
                <input value={invoiceDetails.otherReferences} onChange={(event) => updateInvoiceDetail("otherReferences", event.target.value)} />
              </FormField>
              <FormField label="Buyer's Order No.">
                <input value={invoiceDetails.buyerOrderNo} onChange={(event) => updateInvoiceDetail("buyerOrderNo", event.target.value)} />
              </FormField>
              <FormField label="Dated">
                <input type="date" value={invoiceDetails.buyerOrderDate} onChange={(event) => updateInvoiceDetail("buyerOrderDate", event.target.value)} />
              </FormField>
              <FormField label="Dispatch Doc No.">
                <input value={invoiceDetails.dispatchDocNo} onChange={(event) => updateInvoiceDetail("dispatchDocNo", event.target.value)} />
              </FormField>
              <FormField label="Dispatched through">
                <input value={invoiceDetails.dispatchedThrough} onChange={(event) => updateInvoiceDetail("dispatchedThrough", event.target.value)} />
              </FormField>
              <FormField label="Destination">
                <input value={invoiceDetails.destination} onChange={(event) => updateInvoiceDetail("destination", event.target.value)} />
              </FormField>
              <FormField label="Terms of Delivery">
                <input value={invoiceDetails.termsOfDelivery} onChange={(event) => updateInvoiceDetail("termsOfDelivery", event.target.value)} />
              </FormField>
            </div>
          </section>
        )}

        <div className="line-items-heading">
          <div><strong>Products on this {openingStock ? "opening stock record" : inbound ? "purchase" : "sale"}</strong><span>Choose pieces or boxes; stock is always tracked in pieces.</span></div>
          <button className="text-button" type="button" onClick={() => {
            setLines((current) => [...current, { productId: "", quantity: 1, rate: 0, discount: 0, gstRate: inbound ? 0 : 18 }]);
            setLineNumberDrafts((current) => [...current, { quantity: "1", rate: "", discount: "0", gstRate: inbound ? "0" : "18" }]);
          }}>
            <Plus size={15} /> Add line
          </button>
        </div>

        <div className="line-items-table">
          <div className="line-items-labels">
            <span>SL. NO.</span><span>PRODUCT</span><span>QUANTITY</span><span>UNIT</span><span>PRICE / UNIT (₹)</span><span>DISCOUNT %</span><span>GST %</span><span>LINE TOTAL</span><span />
          </div>
          {lines.map((line, index) => {
            const selectedProduct = products.find((product) => product.id === line.productId);
            return (
              <div className="line-item-row" key={index}>
                <span className="line-serial-number">{index + 1}</span>
                <select className="line-product-select" required aria-label="Product" value={line.productId} onChange={(event) => selectProduct(index, event.target.value)}>
                  <option value="">Select product</option>
                  {products.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.name}{!inbound ? ` · ${product.stock} ${product.unit} available` : ""}
                    </option>
                  ))}
                </select>
                <label className="line-field"><span>Quantity</span>
                  <input aria-label="Quantity" type="text" inputMode="decimal" value={lineNumberDrafts[index].quantity} onChange={(event) => updateLineNumber(index, "quantity", event)} />
                </label>
                <select
                  className="line-unit-select"
                  aria-label="Quantity unit"
                  value={line.entryUnit ?? selectedProduct?.unit ?? ""}
                  disabled={!selectedProduct}
                  onChange={(event) => changeEntryUnit(index, event.target.value)}
                >
                  {selectedProduct ? (
                    <>
                      <option value={selectedProduct.unit}>{selectedProduct.unit}</option>
                      {selectedProduct.piecesPerBox && <option value="box">Box / carton</option>}
                    </>
                  ) : <option value="">Unit</option>}
                </select>
                <label className="line-field"><span>Price / {line.entryUnit ?? selectedProduct?.unit ?? "unit"} (₹)</span>
                  <input aria-label="Price per unit" type="text" inputMode="decimal" value={lineNumberDrafts[index].rate} onChange={(event) => updateLineNumber(index, "rate", event)} />
                </label>
                <label className="line-field"><span>Discount %</span>
                  <input aria-label="Discount percentage" type="text" inputMode="decimal" value={lineNumberDrafts[index].discount} onChange={(event) => updateLineNumber(index, "discount", event)} />
                </label>
                <label className="line-field"><span>GST %</span>
                  <input aria-label="GST percentage" type="text" inputMode="decimal" value={inbound ? lineNumberDrafts[index].gstRate : "18"} disabled={!inbound} onChange={(event) => updateLineNumber(index, "gstRate", event)} />
                </label>
                <strong className="line-amount">{currency(amountForLine(line))}</strong>
                <button className="remove-line" type="button" aria-label="Remove line" disabled={lines.length === 1} onClick={() => {
                  setLines((current) => current.filter((_, lineIndex) => lineIndex !== index));
                  setLineNumberDrafts((current) => current.filter((_, lineIndex) => lineIndex !== index));
                }}>
                  <X size={15} />
                </button>
                {selectedProduct && <span className="line-unit">
                  {selectedProduct.piecesPerBox
                    ? `1 box = ${selectedProduct.piecesPerBox} ${selectedProduct.unit}`
                    : selectedProduct.unit}
                  {" · "}{selectedProduct.hsn || "No HSN"}
                </span>}
              </div>
            );
          })}
        </div>

        <div className="movement-total">
          <div className="total-note">{inbound ? <TrendingUp size={16} /> : <TrendingDown size={16} />}
            <span>{movement ? "Saving corrections will update the record and stock." : inbound ? "These quantities will be added to stock." : "These quantities will be deducted from stock."}</span>
          </div>
          <div className="movement-total-values">
            <span>Subtotal {currency(totals.subtotal)}</span>
            <span>GST {currency(totals.gst)}</span>
            <strong>{currency(totals.total)}</strong>
          </div>
        </div>

        {error && <div className="form-error"><CircleAlert size={15} />{error}</div>}
        <div className="modal-footer">
          <button className="button button-outline" type="button" onClick={onClose}>Cancel</button>
          <button className="button button-primary" type="submit" disabled={saving}>
            <Check size={16} /> {movement ? "Update" : "Save"} {openingStock ? "opening stock" : inbound ? "purchase" : "sale"}
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

function BillModal({
  movement,
  products,
  settings,
  onClose,
  onEditSettings,
}: {
  movement: Movement;
  products: Product[];
  settings: BusinessSettings;
  onClose: () => void;
  onEditSettings: () => void;
}) {
  const inbound = movement.type === "in";
  const totals = calculateMovementTotals(movement.lines, movement.type);
  const amountWithGst = roundCurrency(totals.total);
  const roundedTotal = Math.round(amountWithGst);
  const roundOff = roundCurrency(roundedTotal - amountWithGst);
  const stateDetailsMissing = !settings.state.trim() || !movement.partyState?.trim();
  const referenceDetails = [
    { label: "Original Invoice No. & Date", value: [movement.originalInvoiceNo, movement.originalInvoiceDate ? formatInvoiceDate(movement.originalInvoiceDate) : ""].filter(Boolean).join(" · ") },
    { label: "Other References", value: movement.otherReferences },
    { label: "Buyer's Order No.", value: movement.buyerOrderNo },
    { label: "Buyer's Order Date", value: movement.buyerOrderDate ? formatInvoiceDate(movement.buyerOrderDate) : "" },
    { label: "Dispatch Doc No.", value: movement.dispatchDocNo },
    { label: "Dispatched through", value: movement.dispatchedThrough },
    { label: "Destination", value: movement.destination },
  ].filter((detail) => detail.value);

  return (
    <ModalFrame
      title={inbound ? "Purchase bill" : "Sales invoice"}
      subtitle="Review the bill, then print it or choose Save as PDF."
      onClose={onClose}
      wide
      printable
    >
      <div className="bill-modal-content">
        <div className="bill-toolbar">
          <button className="button button-outline" type="button" onClick={onEditSettings}>
            <Settings size={15} /> Seller details
          </button>
          <button className="button button-primary" type="button" onClick={() => window.print()}>
            <Printer size={15} /> Print / Save PDF
          </button>
        </div>
        <article className="bill-print-area">
          <div className="bill-invoice-banner">
            <strong>{inbound ? "PURCHASE BILL" : "TAX INVOICE"}</strong>
          </div>
          <section className="bill-seller">
            <strong>{settings.name || "Seller details not configured"}</strong>
            {settings.address && <p>{settings.address}</p>}
            {settings.gstin && <p>GSTIN: {settings.gstin}</p>}
            {settings.state && (
              <p>State: {settings.state}{settings.stateCode ? `, Code: ${settings.stateCode}` : ""}</p>
            )}
          </section>
          <div className="bill-parties-layout">
            <section className="bill-party-card">
              <strong>{inbound ? "Supplier:" : "Bill To:"}</strong>
              <span>{movement.party || "Not provided"}</span>
              {movement.partyState && <small>State: {movement.partyState}</small>}
              {!inbound && <small>Place of supply: {movement.partyState || "Not provided"}</small>}
            </section>
            <div className="bill-ship-column">
              <div className="bill-invoice-meta">
                <div>
                  <strong>{inbound ? "Bill No." : "Invoice No."}</strong>
                  <span>{movement.reference || movement.id.slice(0, 8).toUpperCase()}</span>
                </div>
                <div>
                  <strong>Date</strong>
                  <span>{formatInvoiceDate(movement.date)}</span>
                </div>
              </div>
              <section className="bill-party-card bill-ship-to-card">
                <strong>Ship To:</strong>
                <span>{movement.consignee || movement.party || "Not provided"}</span>
                {movement.partyState && <small>State: {movement.partyState}</small>}
              </section>
            </div>
          </div>
          {referenceDetails.length > 0 && (
            <section className="bill-reference-details" aria-label="Additional invoice details">
              {referenceDetails.map((detail) => (
                <div key={detail.label}><strong>{detail.label}</strong><span>{detail.value}</span></div>
              ))}
            </section>
          )}
          <div className="bill-table-wrap">
            <table className="bill-table">
              <thead><tr>
                <th>Sl<br />No.</th><th>Description of Goods</th><th>HSN/SAC</th>
                <th>Quantity</th><th>Rate</th><th>Amount</th>
              </tr></thead>
              <tbody>{movement.lines.map((line, index) => {
                const product = products.find((item) => item.id === line.productId);
                return (
                  <tr key={`${line.productId}-${index}`}>
                    <td data-label="Sl. No.">{index + 1}</td>
                    <td data-label="Description of Goods">
                      <strong>{product?.name ?? "Deleted product"}</strong>
                      {line.discount > 0 && <small>Discount: {line.discount}%</small>}
                    </td>
                    <td data-label="HSN/SAC">{product?.hsn || "—"}</td>
                    <td data-label="Quantity">{movementLineQuantity(line, product)}</td>
                    <td data-label="Rate">{currency(line.entryRate ?? line.rate)}</td>
                    <td data-label="Amount">{currency(taxableAmountForLine(line))}</td>
                  </tr>
                );
              })}</tbody>
              <tfoot>
                <tr><td colSpan={5}>Total</td><td>{currency(totals.subtotal)}</td></tr>
              </tfoot>
            </table>
          </div>
          {inbound && stateDetailsMissing && totals.gst > 0 && (
            <p className="bill-tax-note">Seller or party state is missing. GST is shown as a combined amount and is not split into CGST/SGST or IGST.</p>
          )}
          <div className="bill-bottom-layout">
            <section className="bill-bank-details">
              <strong>Bank Details</strong>
              <div><b>Bank Name:</b> Indian Overseas Bank</div>
              <div><b>Name:</b> Shree Khatu Shyam Enterprises</div>
              <div><b>Account No.:</b> 2761020000000311</div>
              <div><b>IFSC Code:</b> IOBA0002761</div>
              <div><b>Branch Name:</b> Fatuha</div>
            </section>
            <section className="bill-totals">
              <div><span>Gross amount</span><strong>{currency(totals.gross)}</strong></div>
              <div><span>Discount</span><strong>{currency(totals.discount)}</strong></div>
              <div><span>Taxable value</span><strong>{currency(totals.subtotal)}</strong></div>
              {inbound ? (
                <div><span>GST Total</span><strong>{currency(totals.gst)}</strong></div>
              ) : (
                <>
                  <div><span>CGST - 9%</span><strong>{currency(totals.cgst)}</strong></div>
                  <div><span>SGST - 9%</span><strong>{currency(totals.sgst)}</strong></div>
                </>
              )}
              <div className="bill-amount-with-gst"><span>Amount with GST</span><strong>{currency(amountWithGst)}</strong></div>
              <div className="bill-round-off"><span>Round off</span><strong>{roundOff > 0 ? "+" : ""}{currency(roundOff)}</strong></div>
              <div className="bill-grand-total"><span>Total Amount</span><strong>{currency(roundedTotal)}</strong></div>
            </section>
          </div>
          <div className="bill-total-in-words">
            <span>Total Amount (₹ - In Words):</span>
            <strong>{amountInWords(roundedTotal)}</strong>
          </div>
          <footer className="bill-signature">
            <span>For: {settings.name || "Business Name"}</span>
            <span>Authorised Signatory</span>
          </footer>
        </article>
        <div className="modal-footer bill-actions">
          <button className="button button-outline" type="button" onClick={onClose}>Close</button>
        </div>
      </div>
    </ModalFrame>
  );
}

function BillSettingsModal({
  settings,
  onClose,
  onSave,
}: {
  settings: BusinessSettings;
  onClose: () => void;
  onSave: (settings: BusinessSettings) => void;
}) {
  const [form, setForm] = useState(settings);
  const [error, setError] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    try {
      onSave(form);
    } catch (saveError) {
      setError(messageFromError(saveError));
    }
  }

  return (
    <ModalFrame title="Seller invoice details" subtitle="These details are saved on this device and added to printed bills." onClose={onClose}>
      <form className="modal-form" onSubmit={submit}>
        <FormField label="Seller / business name">
          <input autoFocus value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Business name" />
        </FormField>
        <FormField label="Business address">
          <textarea rows={3} value={form.address} onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))} placeholder="Street, city, PIN code" />
        </FormField>
        <div className="form-grid">
          <FormField label="GSTIN">
            <input value={form.gstin} onChange={(event) => setForm((current) => ({ ...current, gstin: event.target.value }))} placeholder="15-character GSTIN" />
          </FormField>
          <FormField label="Seller state">
            <input value={form.state} onChange={(event) => setForm((current) => ({ ...current, state: event.target.value }))} placeholder="e.g. Bihar" />
          </FormField>
        </div>
        <FormField label="Seller state code">
          <input
            inputMode="numeric"
            maxLength={2}
            value={form.stateCode}
            onChange={(event) => setForm((current) => ({ ...current, stateCode: event.target.value.replace(/\D/g, "") }))}
            placeholder="e.g. 10"
          />
        </FormField>
        {error && <div className="form-error"><CircleAlert size={15} />{error}</div>}
        <div className="modal-footer">
          <button className="button button-outline" type="button" onClick={onClose}>Cancel</button>
          <button className="button button-primary" type="submit"><Check size={16} /> Save details</button>
        </div>
      </form>
    </ModalFrame>
  );
}

function FormField({
  label,
  required = false,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="form-field">
      <span>{label}{required && <i> *</i>}</span>
      {children}
    </label>
  );
}

export default App;
