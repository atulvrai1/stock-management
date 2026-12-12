type StockMovementType = "in" | "out";
type LocalSyncStatus = "pending" | "synced" | "conflict";

type CloudConfig = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  organizationId: string;
};

type LocalProduct = {
  id: string;
  name: string;
  hsn: string;
  unit: string;
  piecesPerBox?: number | null;
  gstRate?: number;
  stock: number;
  minStock: number;
  purchaseRate: number;
  saleRate: number;
  syncStatus: LocalSyncStatus;
};

type LocalMovementLine = {
  productId: string;
  quantity: number;
  rate: number;
  discount: number;
  gstRate?: number;
  entryQuantity?: number;
  entryUnit?: string;
  entryRate?: number;
};

type LocalMovement = {
  id: string;
  type: StockMovementType;
  date: string;
  reference: string;
  party: string;
  partyState?: string;
  total: number;
  syncStatus: LocalSyncStatus;
  lines: LocalMovementLine[];
};

type LocalInventoryData = {
  products: LocalProduct[];
  movements: LocalMovement[];
};

type LocalProductInput = Omit<LocalProduct, "id" | "stock" | "syncStatus">;
type LocalMovementInput = Omit<LocalMovement, "id" | "type" | "total" | "syncStatus">;

type LocalOutboxItem = {
  id: number;
  operation: "product" | "movement";
  entityId: string;
  payload: Record<string, unknown>;
  status: "pending" | "conflict";
  error: string | null;
  createdAt: string;
};

type CloudSnapshot = {
  products: LocalProduct[];
  movements: LocalMovement[];
};

type StockApi = {
  getInitialState: () => Promise<{ data: LocalInventoryData; config: CloudConfig }>;
  addProduct: (product: LocalProductInput) => Promise<LocalInventoryData>;
  recordMovement: (type: StockMovementType, entry: LocalMovementInput) => Promise<LocalInventoryData>;
  updateMovement: (id: string, entry: LocalMovementInput) => Promise<LocalInventoryData>;
  saveCloudConfig: (config: CloudConfig) => Promise<CloudConfig>;
  listOutbox: () => Promise<LocalOutboxItem[]>;
  markOutbox: (id: number, status: LocalSyncStatus, error?: string | null) => Promise<LocalInventoryData>;
  replaceFromCloud: (snapshot: CloudSnapshot) => Promise<LocalInventoryData>;
  importLegacyData: (data: unknown) => Promise<LocalInventoryData>;
};

interface Window {
  stockApi: StockApi;
}
