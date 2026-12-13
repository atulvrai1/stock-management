const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("stockApi", {
  getInitialState: () => ipcRenderer.invoke("stock:get-initial-state"),
  addProduct: (product) => ipcRenderer.invoke("stock:add-product", product),
  updateProduct: (id, product) => ipcRenderer.invoke("stock:update-product", id, product),
  recordMovement: (type, entry) => ipcRenderer.invoke("stock:record-movement", type, entry),
  updateMovement: (id, entry) => ipcRenderer.invoke("stock:update-movement", id, entry),
  saveCloudConfig: (config) => ipcRenderer.invoke("stock:save-cloud-config", config),
  listOutbox: () => ipcRenderer.invoke("stock:list-outbox"),
  markOutbox: (id, status, error) => ipcRenderer.invoke("stock:mark-outbox", id, status, error),
  replaceFromCloud: (snapshot) => ipcRenderer.invoke("stock:replace-from-cloud", snapshot),
  importLegacyData: (data) => ipcRenderer.invoke("stock:import-legacy-data", data),
});
