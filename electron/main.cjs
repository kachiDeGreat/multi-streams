const { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { loadConfig, saveConfig } = require("./store.cjs");
const { NetworkMonitor } = require("./networkMonitor.cjs");
const { StreamEngine } = require("./streamEngine.cjs");

let mainWindow = null;
let config = null;
let networkMonitor = null;
let streamEngine = null;
let sleepBlockerId = null;
let prevEnabledLinkIds = new Set();
let lastAlertTimes = {};
let baselineStreamMbps = 0;
let lowBitrateTicks = 0;

function sendDesktopAlert(key, title, body, severity = "warn", cooldownMs = 20000) {
  const now = Date.now();
  if (lastAlertTimes[key] && now - lastAlertTimes[key] < cooldownMs) return;
  lastAlertTimes[key] = now;

  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, urgency: severity === "error" ? "critical" : "normal" }).show();
    }
  } catch {
    // ignore
  }
  sendToRenderer("app:alert", { id: `${key}-${now}`, title, body, severity });
}

function updateSleepBlocker(isLive) {
  const shouldBlock = isLive && config?.preventSleep !== false;
  if (shouldBlock && sleepBlockerId === null) {
    sleepBlockerId = powerSaveBlocker.start("prevent-display-sleep");
  } else if (!shouldBlock && sleepBlockerId !== null) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 820,
    minHeight: 540,
    backgroundColor: "#000000",
    title: "Multi-Streams",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

app.whenReady().then(() => {
  config = loadConfig();

  networkMonitor = new NetworkMonitor();
  networkMonitor.setDisabledIds(config.disabledLinkIds || []);

  streamEngine = new StreamEngine(() => config, networkMonitor);

  // Feed real srtla_send per-IP stream stats into NetworkMonitor
  networkMonitor.setStreamStatsProvider(() => {
    const st = streamEngine.getState();
    return {
      isLive: st.isLive,
      streamMbps: st.sendingMbps,
      perIpMbps: st.srtlaPerIpMbps || {},
      perIpBytes: st.srtlaPerIpBytes || {},
    };
  });

  networkMonitor.on("update", (snapshot) => {
    sendToRenderer("network:update", snapshot);

    const enabledLinks = snapshot.links.filter((l) => l.enabled);
    const currIds = new Set(enabledLinks.map((l) => l.id));
    const linkNameMap = new Map(snapshot.links.map((l) => [l.id, l.displayName]));
    const isLive = streamEngine.isIngestLive;

    // 1. All internet disconnected
    if (prevEnabledLinkIds.size > 0 && currIds.size === 0) {
      sendDesktopAlert(
        "all-links-down",
        "All Internet Disconnected!",
        isLive
          ? "All network links dropped while live! Check your LAN, Wi-Fi, or USB cables."
          : "No active internet connections detected on this PC.",
        "error",
        8000
      );
    } else if (prevEnabledLinkIds.size === 0 && currIds.size > 0 && Object.keys(lastAlertTimes).length > 0) {
      // 2. Internet restored after total disconnect
      const names = Array.from(currIds).map((id) => linkNameMap.get(id) || id);
      sendDesktopAlert(
        "internet-restored",
        "Internet Restored",
        `${names.join(", ")} is back online.`,
        "success",
        8000
      );
    } else {
      // 3. Individual link dropped or reconnected
      const dropped = Array.from(prevEnabledLinkIds).filter((id) => !currIds.has(id));
      const added = Array.from(currIds).filter((id) => !prevEnabledLinkIds.has(id));

      if (dropped.length > 0 && prevEnabledLinkIds.size > 0) {
        sendDesktopAlert(
          `link-drop-${dropped.join(",")}`,
          "Internet Link Disconnected",
          isLive
            ? `${dropped.join(", ")} dropped. ${currIds.size} remaining link(s) carrying your stream.`
            : `${dropped.join(", ")} disconnected.`,
          "warn",
          8000
        );
      }

      if (added.length > 0 && prevEnabledLinkIds.size > 0) {
        const addedNames = added.map((id) => linkNameMap.get(id) || id);
        sendDesktopAlert(
          `link-up-${added.join(",")}`,
          "Internet Link Connected",
          `${addedNames.join(", ")} is online and ready (${currIds.size} active links).`,
          "success",
          8000
        );
      }
    }

    // 4. Severe upload stall alert while live (only fires if speed collapses < 0.5 Mbps for 8+ sec)
    if (!isLive) {
      baselineStreamMbps = 0;
      lowBitrateTicks = 0;
    } else if (currIds.size > 0) {
      if (snapshot.totalMbps > baselineStreamMbps) {
        baselineStreamMbps = snapshot.totalMbps;
      }
      if (baselineStreamMbps >= 1.5 && snapshot.totalMbps < 0.5) {
        lowBitrateTicks++;
        if (lowBitrateTicks >= 8) {
          sendDesktopAlert(
            "low-bitrate",
            "Stream Upload Critically Low",
            `Upload dropped to ${snapshot.totalMbps.toFixed(1)} Mbps. Check your internet connections.`,
            "warn",
            60000
          );
          lowBitrateTicks = 0;
        }
      } else {
        lowBitrateTicks = 0;
      }
    }

    prevEnabledLinkIds = currIds;

    if (config.mode === "bonded" && isLive) {
      streamEngine.updateBondedIps();
    }
  });

  streamEngine.on("state", (state) => {
    updateSleepBlocker(state.isLive);
    sendToRenderer("engine:state", state);
  });

  networkMonitor.start();
  streamEngine.startIngestServer();

  // IPC Handlers
  ipcMain.handle("app:getInitialState", () => ({
    config,
    engine: streamEngine.getState(),
    network: networkMonitor.getSnapshot(),
    version: app.getVersion() || "1.0.0",
    platform: process.platform,
  }));

  ipcMain.handle("config:update", (_evt, patch) => {
    config = {
      ...config,
      ...patch,
      relay: patch.relay ? { ...config.relay, ...patch.relay } : config.relay,
      pauseSlate: patch.pauseSlate
        ? { ...config.pauseSlate, ...patch.pauseSlate }
        : config.pauseSlate,
    };
    saveConfig(config);
    networkMonitor.setDisabledIds(config.disabledLinkIds || []);
    streamEngine.syncOutputs();
    return config;
  });

  ipcMain.handle("destinations:saveAll", (_evt, destinations) => {
    config = { ...config, destinations };
    saveConfig(config);
    streamEngine.syncOutputs();
    return { config, engine: streamEngine.getState() };
  });

  ipcMain.handle("links:toggle", (_evt, linkId, enabled) => {
    const disabled = new Set(config.disabledLinkIds || []);
    if (enabled) {
      disabled.delete(linkId);
    } else {
      disabled.add(linkId);
    }
    config = { ...config, disabledLinkIds: Array.from(disabled) };
    saveConfig(config);
    networkMonitor.setDisabledIds(config.disabledLinkIds);
    if (config.mode === "bonded" && streamEngine.isIngestLive) {
      streamEngine.updateBondedIps();
    }
    return networkMonitor.getSnapshot();
  });

  ipcMain.handle("links:resetUsage", () => {
    networkMonitor.resetUsage();
    return networkMonitor.getSnapshot();
  });

  ipcMain.handle("stream:stop", () => {
    streamEngine.stopBroadcast();
    return streamEngine.getState();
  });

  ipcMain.handle("slate:pickFile", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Select Pause Holding Video",
      properties: ["openFile"],
      filters: [
        { name: "Video Files", extensions: ["mp4", "mov", "mkv", "webm"] },
      ],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const filePath = result.filePaths[0];
    const fileName = path.basename(filePath);

    // Upload the selected holding video directly to AWS Cloud Relay so it plays even if laptop turns off
    if (config?.relay?.host) {
      await new Promise((resolve) => {
        try {
          const stat = fs.statSync(filePath);
          const req = http.request(
            {
              hostname: config.relay.host,
              port: config.relay.apiPort || 8090,
              path: "/api/slate",
              method: "POST",
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": stat.size,
              },
              timeout: 120000,
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(true));
            }
          );
          req.on("error", () => resolve(false));
          fs.createReadStream(filePath).pipe(req);
        } catch {
          resolve(false);
        }
      });
    }

    config = {
      ...config,
      pauseSlate: {
        enabled: true,
        mode: "custom",
        filePath,
        fileName,
      },
    };
    saveConfig(config);
    streamEngine.syncBondedRelayDestinations(config);
    return config.pauseSlate;
  });

  ipcMain.handle("relay:test", (_evt, relayCfg) => {
    return new Promise((resolve) => {
      if (!relayCfg?.host) {
        return resolve({ ok: false, message: "Enter a Cloud Relay IP or domain first." });
      }
      const req = http.get(
        {
          hostname: relayCfg.host,
          port: relayCfg.apiPort || 8090,
          path: "/api/health",
          timeout: 3500,
        },
        (res) => {
          res.resume();
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            message:
              res.statusCode < 300
                ? `Connected to Cloud Relay (${relayCfg.host})`
                : `Relay returned HTTP ${res.statusCode}`,
          });
        }
      );
      req.on("error", (err) => {
        resolve({ ok: false, message: `Could not reach ${relayCfg.host}: ${err.message}` });
      });
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, message: "Connection timed out." });
      });
    });
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  updateSleepBlocker(false);
  if (networkMonitor) networkMonitor.stop();
  if (streamEngine) streamEngine.stopAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
