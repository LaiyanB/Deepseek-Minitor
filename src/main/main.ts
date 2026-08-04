import { app, BrowserWindow, Menu, Notification, Tray, globalShortcut, ipcMain, nativeImage } from "electron";
import type { Server } from "node:http";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { ConfigStore, type AppSettings } from "./core/config-store";
import { createMonitorStats } from "./core/monitor-stats";
import { applyMonitorClickThroughLock } from "./core/monitor-window-lock";
import { createDefaultPricing, type PricingConfig } from "./core/pricing";
import { tryAutoStartProxy } from "./core/startup";
import { tryPickPort } from "./core/port-picker";
import { isTrackedUsageEvent, summarizeUsage, UsageStore, type UsageEvent, type UsageStoreLike } from "./core/usage-store";
import { createProxyServer } from "./proxy/proxy-server";
import { initLogger, logError } from "./core/log";
import { runDiagnostics, runDiagnosticsStream } from "./core/diagnostics";
import { runCollectors, getCollectorStatus } from "./collectors/index";

interface ProxyState {
  running: boolean;
  port: number;
  url: string;
}

let mainWindow: BrowserWindow | null = null;
let monitorWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let proxyServer: Server | null = null;
let settings: AppSettings;
let pricing: PricingConfig;
let configStore: ConfigStore;
let usageStore: UsageStore;
let notifyingStore: UsageStoreLike;
let budgetNotificationSent = false;
let isQuitting = false;
let proxyError: string | null = null;
let monitorTemporarilyInteractive = false;
const isSmokeTest = process.argv.includes("--smoke-test");
const hasSingleInstanceLock = isSmokeTest || app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showWindow();
  });

  void app.whenReady().then(async () => {
    app.setAppUserModelId("com.deepseek.usage-monitor");
    const userData = app.getPath("userData");
    initLogger(process.cwd());
    configStore = new ConfigStore({
      pricingPath: join(userData, "pricing.json"),
      settingsPath: join(userData, "settings.json")
    });
    usageStore = new UsageStore(join(userData, "usage.json"));
    notifyingStore = createNotifyingStore(usageStore);
    settings = await configStore.loadSettings();
    pricing = await configStore.loadPricing();

    if (isSmokeTest) {
      settings = { ...settings, proxyPort: 0, notificationsEnabled: false, autoStartProxy: true };
    }

    registerIpc();

    await tryAutoStartProxy(settings.autoStartProxy, () => startProxy(), (error) => {
      logError("Auto-start proxy failed", error);
      proxyError = `代理启动失败：端口 ${settings.proxyPort} 不可用`;
      createSnapshot();
      updateTrayMenu();
    });

    if (isSmokeTest) {
      await stopProxy();
      app.exit(0);
      return;
    }

    createTray();
    createWindow();
    registerShortcuts();
  }).catch((error) => {
    logError("App initialization failed", error);
  });
}

app.on("window-all-closed", () => {});

app.on("before-quit", async () => {
  globalShortcut.unregisterAll();
  await stopProxy();
});

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 920,
    minHeight: 620,
    title: "DeepSeek Usage Monitor",
    icon: join(__dirname, "..", "..", "..", "assets", "deepseek-usage-monitor.ico"),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  void mainWindow.loadFile(join(__dirname, "..", "renderer", "index.html"));
  mainWindow.on("close", () => {
    if (!isQuitting) {
      isQuitting = true;
      app.quit();
    }
  });
}

function createMonitorWindow(): void {
  monitorWindow = new BrowserWindow({
    width: 560,
    height: 620,
    minWidth: 430,
    minHeight: 420,
    title: "DeepSeek Monitor",
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  monitorWindow.setAlwaysOnTop(true, "screen-saver");
  applyMonitorInteractionState();
  monitorWindow.loadFile(join(__dirname, "..", "renderer", "monitor.html")).catch(() => {
    // load failure handled silently — window still shows
  });
  monitorWindow.on("closed", () => {
    monitorWindow = null;
    monitorTemporarilyInteractive = false;
    updateTrayMenu();
  });
}

function createTray(): void {
  tray = new Tray(createTrayImage());
  tray.setToolTip("DeepSeek Usage Monitor");
  updateTrayMenu();
}

function updateTrayMenu(): void {
  const proxy = getProxyState();
  const template = [
    {
    label: proxy.running ? `Proxy running: ${proxy.url}` : "Proxy stopped",
      enabled: false
    },
    {
      label: settings.language === "zh-CN" ? "打开仪表盘" : "Open dashboard",
      click: () => showWindow()
    },
    {
      label: monitorWindow
        ? settings.language === "zh-CN"
          ? "隐藏监视模式"
          : "Hide monitor mode"
        : settings.language === "zh-CN"
          ? "显示监视模式"
          : "Show monitor mode",
      click: () => toggleMonitorWindow()
    },
    {
      label: settings.monitorClickThroughLocked
        ? settings.language === "zh-CN"
          ? "\u89e3\u9501\u76d1\u89c6\u5668\u70b9\u51fb"
          : "Unlock monitor clicks"
        : settings.language === "zh-CN"
          ? "\u9501\u5b9a\u76d1\u89c6\u5668\u70b9\u51fb"
          : "Lock monitor clicks",
      enabled: Boolean(monitorWindow),
      click: () => {
        void setMonitorClickThroughLocked(!settings.monitorClickThroughLocked);
      }
    },
    {
      label: proxy.running
        ? settings.language === "zh-CN"
          ? "暂停代理"
          : "Pause proxy"
        : settings.language === "zh-CN"
          ? "启动代理"
          : "Start proxy",
      click: () => {
        if (proxy.running) {
          void stopProxy();
        } else {
          startProxy().catch((error) => {
            proxyError = proxyError ?? `代理启动失败：端口 ${settings.proxyPort} 不可用`;
            if (Notification.isSupported()) {
              new Notification({
                title: "DeepSeek Usage Monitor",
                body: proxyError ?? String(error)
              }).show();
            }
            updateTrayMenu();
            broadcastSnapshot();
          });
        }
      }
    },
    { type: "separator" as const },
    {
      label: settings.language === "zh-CN" ? "退出" : "Quit",
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ];

  tray?.setContextMenu(Menu.buildFromTemplate(template));
}

function registerShortcuts(): void {
  globalShortcut.register("CommandOrControl+Alt+D", () => {
    toggleMonitorWindow();
  });
  globalShortcut.register("CommandOrControl+Alt+L", () => {
    if (!monitorWindow) {
      return;
    }

    void setMonitorClickThroughLocked(!settings.monitorClickThroughLocked);
  });
}

function showWindow(): void {
  if (!mainWindow) {
    createWindow();
  }

  mainWindow?.show();
  mainWindow?.focus();
}

function toggleMonitorWindow(): void {
  if (monitorWindow) {
    monitorWindow.close();
    return;
  }

  createMonitorWindow();
  updateTrayMenu();
}

function registerIpc(): void {
  ipcMain.handle("snapshot:get", async () => createSnapshot());
  ipcMain.handle("diagnostics:run", async (event) => {
    const provider = settings.providers[0];
    const baseUrl = provider?.baseUrl ?? "https://api.deepseek.com";
    const apiKey = provider?.apiKey ?? "";
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await runDiagnosticsStream(baseUrl, apiKey, (step) => {
      win?.webContents.send("diagnostics:step", step);
    });
    win?.webContents.send("diagnostics:complete", result);
    return result;
  });
  ipcMain.handle("collect:run", async () => {
    try {
      const status = await runCollectors(usageStore);
      broadcastSnapshot();
      updateTrayMenu();
      return { status, snapshot: await createSnapshot() };
    } catch (error) {
      logError("Collect run failed", error);
      throw error;
    }
  });
  ipcMain.handle("collect:status", async () => {
    try {
      return await getCollectorStatus();
    } catch {
      return { reasonix: { available: false, count: 0 }, opencode: { available: false, count: 0 }, hermes: { available: false, count: 0 } };
    }
  });
  ipcMain.handle("proxy:start", async () => {
    try {
      return await startProxy();
    } catch (error) {
      proxyError = `代理启动失败：端口 ${settings.proxyPort} 不可用`;
      logError("IPC proxy:start failed", error);
      return createSnapshot();
    }
  });
  ipcMain.handle("proxy:stop", async () => stopProxy());
  ipcMain.handle("monitor:toggle", async () => {
    toggleMonitorWindow();
    return createSnapshot();
  });
  ipcMain.handle("monitor:hide", async () => {
    monitorWindow?.close();
    return createSnapshot();
  });
  ipcMain.handle("monitor:set-click-through-lock", async (_event, locked: boolean) => {
    return setMonitorClickThroughLocked(Boolean(locked));
  });
  ipcMain.handle("monitor:set-temporary-interaction", async (_event, interactive: boolean) => {
    monitorTemporarilyInteractive = Boolean(interactive) && settings.monitorClickThroughLocked;
    applyMonitorInteractionState();
  });
  ipcMain.handle("settings:save", async (_event, nextSettings: AppSettings) => {
    const wasRunning = Boolean(proxyServer?.listening);

    if (wasRunning) {
      await stopProxy();
    }

    proxyError = null;
    settings = nextSettings;

    if (wasRunning) {
      try {
        await startProxy(nextSettings.proxyPort);
      } catch (error) {
        proxyError = `代理重启失败：端口 ${nextSettings.proxyPort} 不可用`;
        logError("Settings save — proxy restart failed", error);
      }
    }

    await configStore.saveSettings(settings);
    applyMonitorInteractionState();
    broadcastSnapshot();
    return createSnapshot();
  });
  ipcMain.handle("pricing:save", async (_event, nextPricing: PricingConfig) => {
    pricing = nextPricing;
    await configStore.savePricing(pricing);
    return createSnapshot();
  });
  ipcMain.handle("usage:clear-history", async () => {
    await usageStore.clear();
    budgetNotificationSent = false;
    broadcastSnapshot();
    return createSnapshot();
  });
}

async function createSnapshot() {
  const events = await usageStore.list();
  const recentEvents = events.filter(isTrackedUsageEvent).reverse().slice(0, 200);

  return {
    proxy: getProxyState(),
    settings,
    pricing,
    proxyError,
    summary: summarizeUsage(events),
    monitor: createMonitorStats(events),
    events: recentEvents
  };
}

async function startProxy(tryPort = settings.proxyPort): Promise<ProxyState> {
  if (proxyServer?.listening) {
    return getProxyState();
  }

  // Clean up any orphaned server from a previous failed listen
  proxyServer = null;

  // Step 1: find an available port
  const picked = await tryPickPort(tryPort);
  if (picked.port === 0) {
    proxyError = picked.message;
    updateTrayMenu();
    broadcastSnapshot();
    return getProxyState();
  }

  // Step 2: listen on the picked port
  proxyServer = createProxyServer({
    providers: settings.providers,
    store: notifyingStore,
    pricing,
    language: settings.language
  });

  try {
    await new Promise<void>((resolve, reject) => {
      proxyServer?.once("error", (err) => {
        proxyServer = null;
        reject(err);
      });
      proxyServer?.listen(picked.port, "0.0.0.0", () => resolve());
    });
  } catch {
    // Unexpected error (permissions, network stack issue, etc.)
    proxyServer = null;
    proxyError = `无法在端口 ${picked.port} 上启动代理：端口不可用或权限不足`;
    updateTrayMenu();
    broadcastSnapshot();
    return getProxyState();
  }

  // Step 3: sync settings if port changed, and report
  if (picked.message) {
    proxyError = picked.message;
    if (picked.port !== settings.proxyPort) {
      settings.proxyPort = picked.port;
      void configStore.saveSettings(settings);
    }
  } else {
    proxyError = null;
  }

  updateTrayMenu();
  broadcastSnapshot();
  return getProxyState();
}

async function stopProxy(): Promise<ProxyState> {
  proxyError = null;
  const server = proxyServer;
  proxyServer = null;

  if (server?.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  updateTrayMenu();
  broadcastSnapshot();
  return getProxyState();
}

function getLanIp(): string {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        return net.address;
      }
    }
  }
  return "127.0.0.1";
}

function getProxyState(): ProxyState {
  const address = proxyServer?.address();
  const port = typeof address === "object" && address ? address.port : settings?.proxyPort ?? 8716;

  return {
    running: Boolean(proxyServer?.listening),
    port,
    url: `http://${getLanIp()}:${port}`
  };
}

function createNotifyingStore(store: UsageStore): UsageStoreLike {
  return {
    async record(event: UsageEvent): Promise<void> {
      await store.record(event);
      await maybeNotify(event);
      updateTrayMenu();
      broadcastSnapshot();
    },
    list: () => store.list(),
    clear: () => store.clear()
  };
}

async function setMonitorClickThroughLocked(locked: boolean) {
  settings = {
    ...settings,
    monitorClickThroughLocked: locked
  };
  monitorTemporarilyInteractive = false;
  await configStore.saveSettings(settings);
  applyMonitorInteractionState();
  updateTrayMenu();
  broadcastSnapshot();
  return createSnapshot();
}

function applyMonitorInteractionState(): void {
  applyMonitorClickThroughLock(monitorWindow, settings.monitorClickThroughLocked, monitorTemporarilyInteractive);
}

async function maybeNotify(event: UsageEvent): Promise<void> {
  if (!settings.notificationsEnabled || !Notification.isSupported()) {
    return;
  }

  if (event.statusCode >= 400 || event.errorType) {
    new Notification({
      title: settings.language === "zh-CN" ? "DeepSeek 请求失败" : "DeepSeek request failed",
      body:
        settings.language === "zh-CN"
          ? `${event.model} 返回 ${event.statusCode}`
          : `${event.model} returned ${event.statusCode}`
    }).show();
    return;
  }

  if ((event.cost?.costCny ?? 0) >= Math.max(settings.dailyBudgetCny * 0.25, 1)) {
    new Notification({
      title: settings.language === "zh-CN" ? "DeepSeek 单次请求偏贵" : "High-cost DeepSeek request",
      body:
        settings.language === "zh-CN"
          ? `${event.model} 消耗 ¥${event.cost?.costCny.toFixed(4)}`
          : `${event.model} used ¥${event.cost?.costCny.toFixed(4)}`
    }).show();
  }

  const summary = summarizeUsage(await usageStore.list());
  if (!budgetNotificationSent && summary.todayCostCny >= settings.dailyBudgetCny * 0.8) {
    budgetNotificationSent = true;
    new Notification({
      title: settings.language === "zh-CN" ? "DeepSeek 预算提醒" : "DeepSeek budget threshold",
      body:
        settings.language === "zh-CN"
          ? `今日：¥${summary.todayCostCny.toFixed(2)} / ¥${settings.dailyBudgetCny.toFixed(2)}`
          : `Today: ¥${summary.todayCostCny.toFixed(2)} / ¥${settings.dailyBudgetCny.toFixed(2)}`
    }).show();
  }
}

function broadcastSnapshot(): void {
  void createSnapshot().then((snapshot) => {
    if (mainWindow?.webContents) {
      mainWindow?.webContents.send("snapshot:updated", snapshot);
    }

    if (monitorWindow?.webContents) {
      monitorWindow?.webContents.send("snapshot:updated", snapshot);
    }
  });
}

function createTrayImage() {
  const svg = encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <rect width="32" height="32" rx="7" fill="#11231f"/>
      <path d="M8 22h4V10H8v12Zm6 0h4V7h-4v15Zm6 0h4V14h-4v8Z" fill="#7dd3a8"/>
    </svg>
  `);
  return nativeImage.createFromDataURL(`data:image/svg+xml;charset=utf-8,${svg}`);
}
