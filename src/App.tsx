import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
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
type Page = "overview" | "products" | "in" | "out" | "history";
type Product = LocalProduct;
type MovementLine = LocalMovementLine;
type Movement = LocalMovement;
type SavedData = LocalInventoryData;

const emptyData: SavedData = { products: [], movements: [] };
const emptyCloudConfig: CloudConfig = { supabaseUrl: "", supabaseAnonKey: "", organizationId: "" };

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
      .select("id, name, hsn, unit, stock, min_stock, purchase_rate, sale_rate")
      .eq("organization_id", organizationId),
    client.from("stock_movements")
      .select("id, type, movement_date, reference, party, total")
      .eq("organization_id", organizationId)
      .order("movement_date", { ascending: false }),
    client.from("stock_movement_lines")
      .select("movement_id, product_id, quantity, rate, discount")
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
    });
    linesByMovement.set(row.movement_id, lines);
  }

  return {
    products: (productsResponse.data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      hsn: row.hsn,
      unit: row.unit,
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
      min_stock: product.minStock,
    }, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw error;
    return;
  }

  const movement = item.payload as Partial<Movement>;
  if (!movement.id || !movement.type || !movement.date || !movement.lines) {
    throw new Error("A queued stock movement has invalid data.");
  }
  const { error } = await client.rpc("record_stock_movement", {
    p_organization_id: organizationId,
    p_id: movement.id,
    p_type: movement.type,
    p_date: movement.date,
    p_reference: movement.reference ?? "",
    p_party: movement.party ?? "",
    p_lines: movement.lines.map((line) => ({
      product_id: line.productId,
      quantity: line.quantity,
      rate: line.rate,
      discount: line.discount,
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
  return line.quantity * line.rate * (1 - line.discount / 100);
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
  const [modal, setModal] = useState<"product" | MovementType | null>(null);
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
    setNotice(type === "in" ? "Purchase saved on this device." : "Sale saved on this device.");
    setActivePage("history");
    if (sessionEmail) void syncNow();
  }

  async function saveCloudConfig(config: CloudConfig) {
    const client = createSupabaseClient(config);
    const saved = await window.stockApi.saveCloudConfig(config);
    setCloudConfig(saved);
    setSupabase(client);
    setSyncState(client ? "signed-out" : "local");
    setSyncError("");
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
  const todaysPurchases = todaysMovements.filter((movement) => movement.type === "in");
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
  const visibleProducts = products.filter((product) =>
    `${product.name} ${product.hsn}`.toLowerCase().includes(search.toLowerCase()),
  );
  const visibleMovements = movements
    .filter((movement) => {
      const productNames = movement.lines
        .map(
          (line) => products.find((product) => product.id === line.productId)?.name,
        )
        .join(" ");
      return `${movement.reference} ${movement.party} ${productNames}`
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
    setModal(type);
  }

  const pageTitle: Record<Page, string> = {
    overview: "Overview",
    products: "Products",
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
            <button className="button button-outline settings-button" type="button" onClick={() => setSyncDialogOpen(true)}>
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
            />
          )}
          {activePage === "history" && (
            <HistoryPage
              movements={visibleMovements}
              products={products}
              search={search}
              onSearch={setSearch}
              onStockIn={() => openMovement("in")}
              onStockOut={() => openMovement("out")}
            />
          )}
          {(activePage === "in" || activePage === "out") && (
            <MovementLanding
              type={activePage}
              movements={movements.filter((movement) => movement.type === activePage)}
              products={products}
              onAdd={() => openMovement(activePage)}
            />
          )}
        </div>
      </main>

      {modal === "product" && (
        <ProductModal onClose={() => setModal(null)} onSave={addProduct} />
      )}
      {(modal === "in" || modal === "out") && (
        <MovementModal
          type={modal}
          products={products}
          onClose={() => setModal(null)}
          onSave={addMovement}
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
          foot={lowStock.length ? "At or below reorder level" : "No products need restocking"}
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
              <h2>Recent purchases and sales</h2>
              <p>Your latest stock entries</p>
            </div>
            <button className="text-button" type="button" onClick={onViewHistory}>
              View all <ArrowRight size={15} />
            </button>
          </div>
          {recent.length === 0 ? (
            <EmptyState
              icon={<ClipboardList size={21} />}
              title="No purchases or sales yet"
              message="Entries you record will appear here."
            />
          ) : (
            <MovementTable movements={recent} products={products} compact />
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
                    <strong>{product.stock} {product.unit} left</strong><span>Restock at {product.minStock} {product.unit}</span>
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
}: {
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onAdd: () => void;
}) {
  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">CATALOGUE</span>
          <h1>Products</h1>
          <p>Manage your items, units, and current stock levels.</p>
        </div>
        <button className="button button-primary" type="button" onClick={onAdd}>
          <Plus size={17} /> Add product
        </button>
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
            message={search ? "Try another product name or HSN code." : "Add your first product to start tracking stock."}
          />
        ) : (
          <div className="table-scroll">
            <table>
              <thead><tr>
                <th>PRODUCT</th><th>HSN / SAC</th><th>UNIT</th><th>AVAILABLE</th>
                <th>RESTOCK AT</th><th>PURCHASE PRICE</th><th>SALE PRICE</th>
              </tr></thead>
              <tbody>
                {products.map((product) => {
                  const isLow = product.stock <= product.minStock;
                  return (
                    <tr key={product.id}>
                      <td><div className="table-product">
                        <div className="product-avatar">{product.name.slice(0, 1).toUpperCase()}</div>
                        <div className="table-product-copy">
                          <strong>{product.name}</strong>
                          {product.syncStatus !== "synced" && (
                            <span className={`record-sync-state ${product.syncStatus}`}>{product.syncStatus === "conflict" ? "Needs review" : "Waiting to sync"}</span>
                          )}
                        </div>
                      </div></td>
                      <td className="muted-cell">{product.hsn || "—"}</td>
                      <td>{product.unit}</td>
                      <td><span className={`stock-pill${isLow ? " stock-low" : ""}`}>{product.stock} {product.unit}</span></td>
                      <td className="muted-cell">{product.minStock} {product.unit}</td>
                      <td>{currency(product.purchaseRate)}</td>
                      <td>{currency(product.saleRate)}</td>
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

function HistoryPage({
  movements,
  products,
  search,
  onSearch,
  onStockIn,
  onStockOut,
}: {
  movements: Movement[];
  products: Product[];
  search: string;
  onSearch: (value: string) => void;
  onStockIn: () => void;
  onStockOut: () => void;
}) {
  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <span className="eyebrow">YOUR RECORD BOOK</span>
          <h1>All purchase and sale records</h1>
          <p>Find each entry by bill number, supplier, customer, or product.</p>
        </div>
        <div className="heading-buttons">
          <button className="button button-outline" type="button" onClick={onStockIn}><ArrowDownLeft size={16} /> New purchase</button>
          <button className="button button-primary" type="button" onClick={onStockOut}><ArrowUpRight size={16} /> New sale</button>
        </div>
      </div>
      <section className="panel table-panel">
        <div className="table-toolbar">
          <div><h2>Purchase and sale ledger</h2><span className="table-count">{movements.length} entries</span></div>
          <SearchBox value={search} onChange={onSearch} placeholder="Search bill, person, or product..." />
        </div>
        {movements.length === 0 ? (
          <EmptyState
            icon={<ClipboardList size={21} />}
            title={search ? "No matching records" : "No purchases or sales recorded"}
            message={search ? "Try a different bill number, supplier, customer, or product." : "Your entries will appear here after you record a purchase or sale."}
          />
        ) : (
          <MovementTable movements={movements} products={products} />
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
}: {
  type: MovementType;
  movements: Movement[];
  products: Product[];
  onAdd: () => void;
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
        ) : <MovementTable movements={filtered} products={products} />}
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
  compact = false,
}: {
  movements: Movement[];
  products: Product[];
  compact?: boolean;
}) {
  return (
    <div className="table-scroll">
      <table>
        <thead><tr>
          <th>ENTRY</th><th>BILL / REF</th><th>SUPPLIER / CUSTOMER</th><th>DATE</th>
          <th>PRODUCTS</th><th className="align-right">AMOUNT</th>
        </tr></thead>
        <tbody>
          {movements.map((movement) => {
            const names = movement.lines
              .map((line) => products.find((product) => product.id === line.productId)?.name ?? "Deleted product")
              .filter((name, index, list) => list.indexOf(name) === index);
            return (
              <tr key={movement.id}>
                <td><span className={`movement-badge ${movement.type === "in" ? "badge-in" : "badge-out"}`}>
                  {movement.type === "in" ? <ArrowDownLeft size={13} /> : <ArrowUpRight size={13} />}
                  {movement.type === "in" ? "PURCHASE" : "SALE"}
                </span></td>
                <td className="reference-cell">
                  {movement.reference || "—"}
                  {movement.syncStatus !== "synced" && (
                    <span className={`record-sync-state ${movement.syncStatus}`}>{movement.syncStatus === "conflict" ? "Needs review" : "Waiting to sync"}</span>
                  )}
                </td>
                <td>{movement.party || "—"}</td>
                <td className="muted-cell">{formatDate(movement.date)}</td>
                <td><div className="items-cell"><strong>{names[0]}</strong>
                  {names.length > 1 && <span>+{names.length - 1} more</span>}</div>
                  {!compact && <span className="line-count">{movement.lines.length} line item{movement.lines.length === 1 ? "" : "s"}</span>}
                </td>
                <td className="align-right amount-cell">{currency(movement.total)}</td>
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
}: {
  title: string;
  subtitle: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className={`modal${wide ? " modal-wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="modal-title">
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
  const [minStock, setMinStock] = useState("0");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reorder = Number(minStock);
    if (!name.trim()) return setError("Enter a product name.");
    if (!unit.trim()) return setError("Enter a unit for this product.");
    if (!Number.isFinite(reorder) || reorder < 0) return setError("Reorder level must be zero or more.");
    setSaving(true);
    setError("");
    try {
      await onSave({ name: name.trim(), hsn: hsn.trim(), unit: unit.trim(), minStock: reorder, purchaseRate: 0, saleRate: 0 });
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
        <FormField label="Low-stock alert at">
          <div className="input-suffix">
            <input type="number" min="0" step="any" value={minStock} onChange={(event) => setMinStock(event.target.value)} />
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

function MovementModal({
  type,
  products,
  onClose,
  onSave,
}: {
  type: MovementType;
  products: Product[];
  onClose: () => void;
  onSave: (type: MovementType, entry: LocalMovementInput) => Promise<void>;
}) {
  const inbound = type === "in";
  const [date, setDate] = useState(todayLocal);
  const [reference, setReference] = useState("");
  const [party, setParty] = useState("");
  const [lines, setLines] = useState<MovementLine[]>([
    { productId: "", quantity: 1, rate: 0, discount: 0 },
  ]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const total = useMemo(
    () => lines.reduce((sum, line) => sum + amountForLine(line), 0),
    [lines],
  );

  function updateLine(index: number, patch: Partial<MovementLine>) {
    setLines((current) => current.map((line, lineIndex) =>
      lineIndex === index ? { ...line, ...patch } : line,
    ));
  }

  function selectProduct(index: number, productId: string) {
    const product = products.find((item) => item.id === productId);
    updateLine(index, {
      productId,
      rate: product ? (inbound ? product.purchaseRate : product.saleRate) : 0,
      discount: 0,
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!date) return setError("Choose an entry date.");
    if (lines.some((line) => !line.productId)) return setError("Choose a product for every line.");
    if (lines.some((line) => !Number.isFinite(line.quantity) || line.quantity <= 0)) {
      return setError("Every quantity must be greater than zero.");
    }
    if (lines.some((line) => !Number.isFinite(line.rate) || line.rate < 0)) {
      return setError("Rates must be zero or more.");
    }
    if (lines.some((line) => !Number.isFinite(line.discount) || line.discount < 0 || line.discount > 100)) {
      return setError("Discount must be between 0 and 100 percent.");
    }
    if (!inbound) {
      const requested = new Map<string, number>();
      for (const line of lines) {
        requested.set(line.productId, (requested.get(line.productId) ?? 0) + line.quantity);
      }
      const shortage = [...requested.entries()].find(([productId, quantity]) => {
        const product = products.find((item) => item.id === productId);
        return !product || quantity > product.stock;
      });
      if (shortage) {
        const product = products.find((item) => item.id === shortage[0]);
        return setError(`Not enough ${product?.name ?? "product"} in stock. Available: ${product?.stock ?? 0} ${product?.unit ?? "units"}.`);
      }
    }

    setSaving(true);
    setError("");
    try {
      await onSave(type, {
        date,
        reference: reference.trim(),
        party: party.trim(),
        lines: lines.map((line) => ({ ...line })),
      });
    } catch (saveError) {
      setError(messageFromError(saveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalFrame
      title={inbound ? "Record a purchase" : "Record a sale"}
      subtitle={inbound ? "Enter the supplier, bill, products, and purchase amount." : "Enter the customer, bill, products, and sale amount."}
      onClose={onClose}
      wide
    >
      <form className="modal-form movement-form" onSubmit={submit}>
        <div className="form-grid three-columns">
          <FormField label={inbound ? "Supplier" : "Customer"}>
            <input autoFocus value={party} onChange={(event) => setParty(event.target.value)} placeholder={inbound ? "Supplier name" : "Customer name"} />
          </FormField>
          <FormField label="Bill / invoice number">
            <input value={reference} onChange={(event) => setReference(event.target.value)} placeholder={inbound ? "e.g. BR/26-27/09" : "e.g. INV-001"} />
          </FormField>
          <FormField label="Date" required>
            <input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
          </FormField>
        </div>

        <div className="line-items-heading">
          <div><strong>Products on this {inbound ? "purchase" : "sale"}</strong><span>Enter quantity and price per item; totals calculate automatically.</span></div>
          <button className="text-button" type="button" onClick={() => setLines((current) => [...current, { productId: "", quantity: 1, rate: 0, discount: 0 }])}>
            <Plus size={15} /> Add line
          </button>
        </div>

        <div className="line-items-table">
          <div className="line-items-labels">
            <span>PRODUCT</span><span>QUANTITY</span><span>PRICE / UNIT (₹)</span><span>DISCOUNT %</span><span>LINE TOTAL</span><span />
          </div>
          {lines.map((line, index) => {
            const selectedProduct = products.find((product) => product.id === line.productId);
            return (
              <div className="line-item-row" key={index}>
                <select required aria-label="Product" value={line.productId} onChange={(event) => selectProduct(index, event.target.value)}>
                  <option value="">Select product</option>
                  {products.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.name}{!inbound ? ` · ${product.stock} ${product.unit} available` : ""}
                    </option>
                  ))}
                </select>
                <input aria-label="Quantity" type="number" min="0.001" step="any" value={line.quantity} onChange={(event) => updateLine(index, { quantity: Number(event.target.value) })} />
                <input aria-label="Price per unit" type="number" min="0" step="0.01" value={line.rate} onChange={(event) => updateLine(index, { rate: Number(event.target.value) })} />
                <input aria-label="Discount percentage" type="number" min="0" max="100" step="0.01" value={line.discount} onChange={(event) => updateLine(index, { discount: Number(event.target.value) })} />
                <strong className="line-amount">{currency(amountForLine(line))}</strong>
                <button className="remove-line" type="button" aria-label="Remove line" disabled={lines.length === 1} onClick={() => setLines((current) => current.filter((_, lineIndex) => lineIndex !== index))}>
                  <X size={15} />
                </button>
                {selectedProduct && <span className="line-unit">{selectedProduct.unit} · {selectedProduct.hsn || "No HSN"}</span>}
              </div>
            );
          })}
        </div>

        <div className="movement-total">
          <div className="total-note">{inbound ? <TrendingUp size={16} /> : <TrendingDown size={16} />}
            <span>{inbound ? "These quantities will be added to stock." : "These quantities will be deducted from stock."}</span>
          </div>
          <div><span>{inbound ? "Total purchase amount" : "Total sale amount"}</span><strong>{currency(total)}</strong></div>
        </div>

        {error && <div className="form-error"><CircleAlert size={15} />{error}</div>}
        <div className="modal-footer">
          <button className="button button-outline" type="button" onClick={onClose}>Cancel</button>
          <button className="button button-primary" type="submit" disabled={saving}>
            <Check size={16} /> Save {inbound ? "purchase" : "sale"}
          </button>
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
