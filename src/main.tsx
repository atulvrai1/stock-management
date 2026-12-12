import React from "react";
import ReactDOM from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import { registerSW } from "virtual:pwa-register";
import App from "./App";
import { createWebStockApi } from "./webDatabase";
import "./styles.css";

async function startApp() {
  const isDesktop = Boolean(window.stockApi);
  if (!isDesktop) {
    window.stockApi = await createWebStockApi();
    if (!Capacitor.isNativePlatform() && "serviceWorker" in navigator) {
      registerSW({ immediate: true });
    }
  }

  const root = document.getElementById("root");
  if (!root) throw new Error("The application root element was not found.");
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void startApp().catch((error: unknown) => {
  const root = document.getElementById("root");
  if (!root) return;
  const message = error instanceof Error ? error.message : "An unexpected error occurred.";
  root.textContent = `Could not initialize local inventory: ${message}`;
});
