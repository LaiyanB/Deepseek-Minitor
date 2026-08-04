import { contextBridge, ipcRenderer } from "electron";
import type { AppSettings } from "./core/config-store";
import type { PricingConfig } from "./core/pricing";

contextBridge.exposeInMainWorld("deepseekMonitor", {
  getSnapshot: () => ipcRenderer.invoke("snapshot:get"),
  runDiagnostics: () => ipcRenderer.invoke("diagnostics:run"),
  startProxy: () => ipcRenderer.invoke("proxy:start"),
  stopProxy: () => ipcRenderer.invoke("proxy:stop"),
  toggleMonitor: () => ipcRenderer.invoke("monitor:toggle"),
  hideMonitor: () => ipcRenderer.invoke("monitor:hide"),
  setMonitorClickThroughLocked: (locked: boolean) => ipcRenderer.invoke("monitor:set-click-through-lock", locked),
  setMonitorTemporaryInteraction: (interactive: boolean) =>
    ipcRenderer.invoke("monitor:set-temporary-interaction", interactive),
  saveSettings: (settings: AppSettings) => ipcRenderer.invoke("settings:save", settings),
  savePricing: (pricing: PricingConfig) => ipcRenderer.invoke("pricing:save", pricing),
  clearHistory: () => ipcRenderer.invoke("usage:clear-history"),
  runCollectors: () => ipcRenderer.invoke("collect:run"),
  getCollectorStatus: () => ipcRenderer.invoke("collect:status"),
  onSnapshotUpdated: (callback: (snapshot: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: unknown) => callback(snapshot);
    ipcRenderer.on("snapshot:updated", listener);
    return () => ipcRenderer.removeListener("snapshot:updated", listener);
  },
  onDiagnosticsStep: (callback: (step: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, step: unknown) => callback(step);
    ipcRenderer.on("diagnostics:step", listener);
    return () => ipcRenderer.removeListener("diagnostics:step", listener);
  },
  onDiagnosticsComplete: (callback: (result: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, result: unknown) => callback(result);
    ipcRenderer.on("diagnostics:complete", listener);
    return () => ipcRenderer.removeListener("diagnostics:complete", listener);
  }
});
