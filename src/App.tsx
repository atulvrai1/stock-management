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

type MovementType = StockMovementType;
type Page = "overview" | "products" | "availability" | "in" | "out" | "history";
type Product = LocalProduct;
type MovementLine = LocalMovementLine;
type Movement = LocalMovement;
type SavedData = LocalInventoryData;

const emptyData: SavedData = { products: [], movements: [] };
const emptyCloudConfig: CloudConfig = { supabaseUrl: "", supabaseAnonKey: "", organizationId: "" };
type BusinessSettings = { name: string; address: string; gstin: string; state: string };
const emptyBusinessSettings: BusinessSettings = { name: "", address: "", gstin: "", state: "" };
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
  ) {
    throw new Error("Saved seller invoice details are invalid. Re-enter them in invoice settings.");
  }
  return { name: value.name, address: value.address, gstin: value.gstin, state: value.state };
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
      .select("id, type, movement_date, reference, party, party_state, total")
      .eq("organization_id", organizationId)
      .order("movement_date", { ascending: false }),
    client.from("stock_movement_lines")
      .select("movement_id, product_id, quantity, rate, discount, gst_rate, entry_quantity, entry_unit, entry_rate")
      .eq("organization_id", organizationId),
  ]);
  if (productsResponse.error) throw productsResponse.error;
  if (movementsResponse.error) throw movementsResponse.error;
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

async function sendOutboxItem(
  client: SupabaseClient,
  organizationId: string,
  item: LocalOutboxItem,
): Promise<void> {
  if (item.operation === "product") {
    const product = item.payload as Partial<Product>;
    const { error } = await client.from("products").upsert({
      id: product.id,
      organization_id: organizationId,
      name: product.name,
      hsn: product.hsn ?? "",
      unit: product.unit,
      pieces_per_box: product.piecesPerBox ?? null,
      gst_rate: product.gstRate ?? 0,
      min_stock: product.minStock,
    }, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw error;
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
}

function currency(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(value);
}

function amountForLine(line: MovementLine): number {
  return taxableAmountForLine(line) + gstAmountForLine(line);
}

function taxableAmountForLine(line: MovementLine): number {
  return line.quantity * line.rate * (1 - line.discount / 100);
}

function gstAmountForLine(line: MovementLine): number {
  return taxableAmountForLine(line) * (line.gstRate ?? 0) / 100;
}

function normalizeNumericDraft(value: string): string {
  return value.replace(/^0+(?=\d)/, "").replace(/^0+(?=\.)/, "0");
}

function calculateMovementTotals(lines: MovementLine[]) {
  const subtotal = lines.reduce((sum, line) => sum + taxableAmountForLine(line), 0);
  const gst = lines.reduce((sum, line) => sum + gstAmountForLine(line), 0);
  return { subtotal, gst, total: subtotal + gst };
}

function splitGst(amount: number, sellerState: string, partyState: string) {
  if (!sellerState.trim() || !partyState.trim()) {
    return { cgst: 0, sgst: 0, igst: 0, combined: amount };
  }
  if (sellerState.trim().toLocaleLowerCase() === partyState.trim().toLocaleLowerCase()) {
    return { cgst: amount / 2, sgst: amount / 2, igst: 0, combined: 0 };
  }
  return { cgst: 0, sgst: 0, igst: amount, combined: 0 };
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
    };
    if (normalized.gstin && !/^[0-9A-Z]{15}$/.test(normalized.gstin)) {
      throw new Error("GSTIN must contain 15 letters or numbers.");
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
              onAddProduct={() => setModal("product")}
              onStockIn={() => openMovement("in")}
              onStockOut={() => openMovement("out")}
              onViewProducts={() => setActivePage("products")}
              onViewHistory={() => setActivePage("history")}
            />
          )}
          {activePage === "products" && (
            <ProductsPage
              products={visibleProducts}
              search={search}
              onSearch={setSearch}
              onAdd={() => setModal("product")}
              onStockAvailability={() => setActivePage("availability")}
              onViewHistory={setHistoryProduct}
            />
          )}
          {activePage === "availability" && <StockAvailabilityPage products={products} />}
          {activePage === "history" && (
            <HistoryPage
              movements={visibleMovements}
              products={products}
              search={search}
              onSearch={setSearch}
              onStockIn={() => openMovement("in")}
              onStockOut={() => openMovement("out")}
              onEdit={startEditingMovement}
              onPrintBill={setBillMovement}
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
        <ProductModal onClose={() => setModal(null)} onSave={addProduct} />
      )}
      {modal === "bulk" && (
        <BulkOpeningModal
          products={products}
          movements={movements}
          onClose={() => setModal(null)}
          onAddProduct={() => setModal("product")}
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
  onViewHistory,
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
  onViewHistory: () => void;
}) {
  const recent = [...movements]
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
    .slice(0, 5);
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

      <section className="quick-actions">
        <div className="quick-copy">
          <div className="quick-icon"><ArrowRight size={18} /></div>
          <div>
            <strong>Update your stock</strong>
            <p>A purchase adds stock. A sale removes stock.</p>
          </div>
        </div>
        <div className="quick-buttons">
          <button type="button" className="button button-soft-green" onClick={onStockIn}>
            <ArrowDownLeft size={16} /> Record purchase
          </button>
          <button type="button" className="button button-soft-blue" onClick={onStockOut}>
            <ArrowUpRight size={16} /> Record sale
          </button>
        </div>
      </section>

      <div className="overview-grid">
        <section className="panel recent-panel">
          <div className="panel-heading">
            <div>
              <h2>Recent stock activity</h2>
              <p>Your latest stock entries</p>
            </div>
            <button className="text-button" type="button" onClick={onViewHistory}>
              View all <ArrowRight size={15} />
            </button>
          </div>
          {recent.length === 0 ? (
            <EmptyState
              icon={<ClipboardList size={21} />}
              title="No stock entries yet"
              message="Purchases, sales, and opening stock will appear here."
            />
          ) : (
            <MovementTable movements={recent} products={products} />
          )}
        </section>

        <section className="panel low-stock-panel">
          <div className="panel-heading">
            <div>
              <h2>Restock reminders</h2>
              <p>Products at or below their reorder level</p>
            </div>
            <button className="icon-button" type="button" onClick={onViewProducts} aria-label="View products">
              <ArrowRight size={17} />
            </button>
          </div>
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
        </section>
      </div>
    </>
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
  onStockAvailability,
  onViewHistory,
}: {
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onAdd: () => void;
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
                <th>PRODUCT</th><th>HSN / SAC</th><th>UNIT</th><th>AVAILABLE</th>
                <th>RESTOCK AT</th><th>PURCHASE PRICE</th><th>SALE PRICE</th><th>HISTORY</th>
              </tr></thead>
              <tbody>
                {products.map((product) => {
                  const isLow = product.stock <= product.minStock;
                  return (
                    <tr key={product.id}>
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
                      <td className="product-history-cell" data-label="HISTORY">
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
          <div><h2>Available stock</h2><span className="table-count">{products.length} items</span></div>
        </div>
        {products.length === 0 ? (
          <EmptyState
            icon={<Boxes size={21} />}
            title="No products to show"
            message="Add products to see their remaining quantities here."
          />
        ) : (
          <div className="table-scroll availability-table-scroll">
            <table className="availability-table">
              <thead><tr><th>PRODUCT</th><th>HSN / SAC</th><th>UNIT</th><th>REMAINING</th><th>STATUS</th></tr></thead>
              <tbody>{products.map((product) => (
                <tr key={product.id}>
                  <td className="product-name-cell" data-label="PRODUCT"><strong>{product.name}</strong></td>
                  <td className="muted-cell" data-label="HSN / SAC">{product.hsn || "—"}</td>
                  <td data-label="UNIT">{product.unit}</td>
                  <td className="availability-quantity" data-label="REMAINING">{product.stock} {product.unit}</td>
                  <td data-label="STATUS">
                    <span className={`stock-pill${product.stock <= 0 ? " stock-empty" : product.stock <= product.minStock ? " stock-low" : ""}`}>
                      {product.stock <= 0 ? "Out of stock" : product.stock <= product.minStock ? "Low stock" : "Available"}
                    </span>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function HistoryPage({
  movements,
  products,
  search,
  onSearch,
  onStockIn,
  onStockOut,
  onEdit,
  onPrintBill,
}: {
  movements: Movement[];
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onStockIn: () => void;
  onStockOut: () => void;
  onEdit: (movement: Movement) => void;
  onPrintBill: (movement: Movement) => void;
}) {
  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">YOUR RECORD BOOK</span>
          <h1>All stock records</h1>
          <p>Check each item and date, and correct purchase, sale, or opening-stock mistakes.</p>
        </div>
        <div className="heading-buttons">
          <button className="button button-outline" type="button" onClick={onStockIn}><ArrowDownLeft size={16} /> New purchase</button>
          <button className="button button-primary" type="button" onClick={onStockOut}><ArrowUpRight size={16} /> New sale</button>
        </div>
      </div>
      <section className="panel table-panel">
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
      </section>
    </>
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
          <th>ENTRY</th><th>BILL / REF</th><th>SUPPLIER / CUSTOMER / SOURCE</th><th>DATE</th>
          <th>ITEMS · QUANTITY</th><th className="align-right">AMOUNT</th>
          {(onEdit || onPrintBill) && <th className="record-actions-heading">ACTION</th>}
        </tr></thead>
        <tbody>
          {movements.map((movement) => {
            const openingStock = isOpeningStockMovement(movement);
            const visibleLines = movement.lines.filter(
              (line) => !filterProductId || line.productId === filterProductId,
            );
            const visibleTotal = filterProductId
              ? visibleLines.reduce((sum, line) => sum + amountForLine(line), 0)
              : movement.total;
            return (
              <tr key={movement.id}>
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
                    {!openingStock && onPrintBill && <button
                      className="icon-button record-bill-button"
                      type="button"
                      aria-label={`Print ${movement.type === "in" ? "purchase bill" : "sales invoice"} ${movement.reference || formatDate(movement.date)}`}
                      title="Print bill or save as PDF"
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
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (product: LocalProductInput) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [hsn, setHsn] = useState("");
  const [unit, setUnit] = useState("pcs");
  const [piecesPerBox, setPiecesPerBox] = useState("");
  const [minStock, setMinStock] = useState("");
  const [gstRate, setGstRate] = useState("");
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
        purchaseRate: 0,
        saleRate: 0,
      });
    } catch (saveError) {
      setError(messageFromError(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalFrame title="Add a product" subtitle="Set up an item before recording its stock." onClose={onClose}>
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
          <button className="button button-primary" type="submit" disabled={saving}><Plus size={16} /> Add product</button>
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
  const [lines, setLines] = useState<MovementLine[]>(movement
    ? movement.lines.map((line) => {
      const product = products.find((item) => item.id === line.productId);
      return {
        ...line,
        quantity: line.entryQuantity ?? line.quantity,
        rate: line.entryRate ?? line.rate,
        entryUnit: line.entryUnit ?? product?.unit,
      };
    })
    : [{ productId: "", quantity: 1, rate: 0, discount: 0, gstRate: 0 }]);
  const [lineNumberDrafts, setLineNumberDrafts] = useState(() => movement
    ? movement.lines.map((line) => ({
      quantity: String(line.entryQuantity ?? line.quantity),
      rate: String(line.entryRate ?? line.rate),
      discount: String(line.discount),
      gstRate: String(line.gstRate ?? 0),
    }))
    : [{ quantity: "1", rate: "", discount: "0", gstRate: "0" }]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const totals = useMemo(
    () => calculateMovementTotals(lines),
    [lines],
  );

  function updateLine(index: number, patch: Partial<MovementLine>) {
    setLines((current) => current.map((line, lineIndex) =>
      lineIndex === index ? { ...line, ...patch } : line,
    ));
  }

  function updateLineNumber(index: number, field: "quantity" | "rate" | "discount" | "gstRate", event: ChangeEvent<HTMLInputElement>) {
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
    const gstRate = product?.gstRate ?? 0;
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
      subtitle={movement ? "Correct the date, products, or quantities in this stock record." : inbound ? "Enter the supplier, bill, products, and purchase amount." : "Enter the customer, bill, products, and sale amount."}
      onClose={onClose}
      wide
    >
      <form className="modal-form movement-form" onSubmit={submit}>
        <div className="form-grid movement-parties-grid">
          <FormField label={openingStock ? "Opening note" : inbound ? "Supplier" : "Customer"}>
            <input autoFocus value={party} onChange={(event) => setParty(event.target.value)} placeholder={openingStock ? "Opening balance" : inbound ? "Supplier name" : "Customer name"} />
          </FormField>
          {!openingStock && <FormField label="Party state">
            <input value={partyState} onChange={(event) => setPartyState(event.target.value)} placeholder="e.g. Maharashtra" />
          </FormField>}
          <FormField label={openingStock ? "Reference" : "Bill / invoice number"}>
            <input value={reference} onChange={(event) => setReference(event.target.value)} placeholder={openingStock ? "Opening stock" : inbound ? "e.g. BR/26-27/09" : "e.g. INV-001"} />
          </FormField>
          <FormField label="Date" required>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </FormField>
        </div>

        <div className="line-items-heading">
          <div><strong>Products on this {openingStock ? "opening stock record" : inbound ? "purchase" : "sale"}</strong><span>Choose pieces or boxes; stock is always tracked in pieces.</span></div>
          <button className="text-button" type="button" onClick={() => {
            setLines((current) => [...current, { productId: "", quantity: 1, rate: 0, discount: 0, gstRate: 0 }]);
            setLineNumberDrafts((current) => [...current, { quantity: "1", rate: "", discount: "0", gstRate: "0" }]);
          }}>
            <Plus size={15} /> Add line
          </button>
        </div>

        <div className="line-items-table">
          <div className="line-items-labels">
            <span>PRODUCT</span><span>QUANTITY</span><span>UNIT</span><span>PRICE / UNIT (₹)</span><span>DISCOUNT %</span><span>GST %</span><span>LINE TOTAL</span><span />
          </div>
          {lines.map((line, index) => {
            const selectedProduct = products.find((product) => product.id === line.productId);
            return (
              <div className="line-item-row" key={index}>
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
                  <input aria-label="GST percentage" type="text" inputMode="decimal" value={lineNumberDrafts[index].gstRate} onChange={(event) => updateLineNumber(index, "gstRate", event)} />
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
  const taxTotals = movement.lines.reduce((totals, line) => {
    const split = splitGst(gstAmountForLine(line), settings.state, movement.partyState ?? "");
    return {
      cgst: totals.cgst + split.cgst,
      sgst: totals.sgst + split.sgst,
      igst: totals.igst + split.igst,
      combined: totals.combined + split.combined,
    };
  }, { cgst: 0, sgst: 0, igst: 0, combined: 0 });
  const totals = calculateMovementTotals(movement.lines);
  const stateDetailsMissing = !settings.state.trim() || !movement.partyState?.trim();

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
          <header className="bill-header">
            <div>
              <span className="eyebrow">{inbound ? "PURCHASE BILL" : "TAX INVOICE"}</span>
              <h1>{inbound ? "Purchase Bill" : "Sales Invoice"}</h1>
              <strong>{settings.name || "Seller details not configured"}</strong>
              {settings.address && <p>{settings.address}</p>}
              {settings.gstin && <p>GSTIN: {settings.gstin}</p>}
              {settings.state && <p>State: {settings.state}</p>}
            </div>
            <div className="bill-metadata">
              <span><strong>Bill no.</strong>{movement.reference || movement.id.slice(0, 8).toUpperCase()}</span>
              <span><strong>Date</strong>{formatDate(movement.date)}</span>
            </div>
          </header>
          <section className="bill-party">
            <div><strong>{inbound ? "Supplier" : "Bill to"}</strong><span>{movement.party || "Not provided"}</span></div>
            <div><strong>Party state</strong><span>{movement.partyState || "Not provided"}</span></div>
          </section>
          <div className="bill-table-wrap">
            <table className="bill-table">
              <thead><tr>
                <th>#</th><th>Item / HSN</th><th>Qty</th><th>Rate</th><th>Disc.</th>
                <th>Taxable</th><th>GST</th><th>Tax</th><th>Total</th>
              </tr></thead>
              <tbody>{movement.lines.map((line, index) => {
                const product = products.find((item) => item.id === line.productId);
                return (
                  <tr key={`${line.productId}-${index}`}>
                    <td data-label="#">{index + 1}</td>
                    <td data-label="Item / HSN"><strong>{product?.name ?? "Deleted product"}</strong><small>HSN/SAC: {product?.hsn || "—"}</small></td>
                    <td data-label="Quantity">{movementLineQuantity(line, product)}</td>
                    <td data-label="Rate">{currency(line.entryRate ?? line.rate)}</td>
                    <td data-label="Discount">{line.discount}%</td>
                    <td data-label="Taxable">{currency(taxableAmountForLine(line))}</td>
                    <td data-label="GST">{line.gstRate ?? 0}%</td>
                    <td data-label="Tax">{currency(gstAmountForLine(line))}</td>
                    <td data-label="Total">{currency(amountForLine(line))}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
          {stateDetailsMissing && totals.gst > 0 && (
            <p className="bill-tax-note">Seller or party state is missing. GST is shown as a combined amount and is not split into CGST/SGST or IGST.</p>
          )}
          <section className="bill-totals">
            <div><span>Taxable value</span><strong>{currency(totals.subtotal)}</strong></div>
            {taxTotals.cgst > 0 && <div><span>CGST</span><strong>{currency(taxTotals.cgst)}</strong></div>}
            {taxTotals.sgst > 0 && <div><span>SGST</span><strong>{currency(taxTotals.sgst)}</strong></div>}
            {taxTotals.igst > 0 && <div><span>IGST</span><strong>{currency(taxTotals.igst)}</strong></div>}
            {taxTotals.combined > 0 && <div><span>GST</span><strong>{currency(taxTotals.combined)}</strong></div>}
            <div className="bill-grand-total"><span>Grand total</span><strong>{currency(totals.total)}</strong></div>
          </section>
          <footer className="bill-footer">
            <span>Generated from Stockwise inventory records.</span>
            <span>{settings.name ? `For ${settings.name}` : "Seller signature"}</span>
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
            <input value={form.state} onChange={(event) => setForm((current) => ({ ...current, state: event.target.value }))} placeholder="e.g. Maharashtra" />
          </FormField>
        </div>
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
