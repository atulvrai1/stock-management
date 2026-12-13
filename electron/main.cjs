const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("node:path");
const inventoryDb = require("./database.cjs");

let db;

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1050,
    minHeight: 700,
    backgroundColor: "#f7f8fa",
    title: "Stock Management",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    window.loadURL(devServerUrl);
  } else {
    window.loadFile(path.join(__dirname, "../dist/index.html"));
  }
}

function registerInventoryHandlers() {
  ipcMain.handle("stock:get-initial-state", () => ({
    data: inventoryDb.getData(db),
    config: inventoryDb.getConfig(db),
  }));
  ipcMain.handle("stock:add-product", (_event, product) => inventoryDb.addProduct(db, product));
  ipcMain.handle("stock:update-product", (_event, id, product) => inventoryDb.updateProduct(db, id, product));
  ipcMain.handle("stock:record-movement", (_event, type, entry) => inventoryDb.recordMovement(db, type, entry));
  ipcMain.handle("stock:update-movement", (_event, id, entry) => inventoryDb.updateMovement(db, id, entry));
  ipcMain.handle("stock:save-cloud-config", (_event, config) => inventoryDb.saveConfig(db, config));
  ipcMain.handle("stock:list-outbox", () => inventoryDb.listOutbox(db, true));
  ipcMain.handle("stock:mark-outbox", (_event, id, status, error) =>
    inventoryDb.markOutbox(db, id, status, error));
  ipcMain.handle("stock:replace-from-cloud", (_event, snapshot) =>
    inventoryDb.replaceFromCloud(db, snapshot));
  ipcMain.handle("stock:import-legacy-data", (_event, data) =>
    inventoryDb.importLegacyData(db, data));
}

app.whenReady().then(() => {
  db = inventoryDb.openDatabase(app.getPath("userData"));
  registerInventoryHandlers();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (db && db.open) db.close();
});
