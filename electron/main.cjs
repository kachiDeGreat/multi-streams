const { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { loadConfig, saveConfig, loadReports, saveReport, deleteReport } = require("./store.cjs");
const { NetworkMonitor } = require("./networkMonitor.cjs");
const { StreamEngine } = require("./streamEngine.cjs");

let mainWindow = null;
let splashWindow = null;
let splashStartedAt = 0;
let config = null;
let networkMonitor = null;
let streamEngine = null;
let sleepBlockerId = null;
let prevEnabledLinkIds = new Set();
let lastAlertTimes = {};
let baselineStreamMbps = 0;
let lowBitrateTicks = 0;
let activeSession = null;

function downsampleTimeline(samples, targetLen = 60) {
  if (!samples || samples.length === 0) return [];
  if (samples.length <= targetLen) return samples.map((v) => Number(v.toFixed(2)));
  const out = [];
  const step = samples.length / targetLen;
  for (let i = 0; i < targetLen; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    const slice = samples.slice(start, end);
    const awayCount = slice.filter((v) => v < 0).length;
    if (awayCount > slice.length / 2) {
      out.push(-1);
    } else {
      const valid = slice.filter((v) => v >= 0);
      const avg = valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : 0;
      out.push(Number(avg.toFixed(2)));
    }
  }
  return out;
}

function finalizeActiveSession() {
  if (!activeSession) return;
  const session = activeSession;
  activeSession = null;
  if (session.totalTicks < 5) return; // Skip tiny <5s blips

  const endedAt = Date.now();
  const linkReports = Object.values(session.links).map((lk) => ({
    id: lk.id,
    displayName: lk.displayName,
    networkName: lk.networkName,
    type: lk.type,
    usedBytes: lk.usedBytes,
    awaySeconds: lk.awaySeconds,
    samples: downsampleTimeline(lk.samples, 60),
  }));

  const destReports = Object.values(session.destinations).map((d) => ({
    id: d.id,
    name: d.name,
    platform: d.platform,
    videoFormat: d.videoFormat || "landscape",
    liveSeconds: d.liveSeconds,
  }));

  const report = {
    id: session.id,
    startedAt: session.startedAt,
    endedAt,
    durationSeconds: Math.max(1, Math.round((endedAt - session.startedAt) / 1000)),
    organizationName: session.organizationName || "Multi-Streams",
    hadDrops: session.maxConsecutiveZeroTicks >= 6,
    totalUsedBytes: linkReports.reduce((sum, l) => sum + (l.usedBytes || 0), 0),
    links: linkReports,
    destinations: destReports,
  };

  saveReport(report);
  // Sync tiny JSON report to AWS Cloud Relay scoped by clientId
  if (config?.relay?.host) {
    try {
      const cid = encodeURIComponent(config.clientId || "live");
      const payload = JSON.stringify({ ...report, clientId: config.clientId || "live" });
      const req = http.request({
        hostname: config.relay.host,
        port: config.relay.apiPort || 8090,
        path: `/api/reports?clientId=${cid}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...(config.relay.apiToken
            ? { Authorization: `Bearer ${config.relay.apiToken}` }
            : {}),
        },
        timeout: 4000,
      });
      req.on("error", () => {});
      req.write(payload);
      req.end();
    } catch {
      // ignore offline
    }
  }
  sendToRenderer("report:created", report);
}

function fetchCloudReports() {
  return new Promise((resolve) => {
    if (!config?.relay?.host) return resolve(loadReports());
    const cid = encodeURIComponent(config.clientId || "live");
    const req = http.get(
      {
        hostname: config.relay.host,
        port: config.relay.apiPort || 8090,
        path: `/api/reports?clientId=${cid}`,
        headers: config.relay.apiToken
          ? { Authorization: `Bearer ${config.relay.apiToken}` }
          : {},
        timeout: 3000,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (Array.isArray(parsed.reports) && parsed.reports.length > 0) {
              return resolve(parsed.reports);
            }
          } catch {
            // fallback
          }
          resolve(loadReports());
        });
      }
    );
    req.on("error", () => resolve(loadReports()));
    req.on("timeout", () => {
      req.destroy();
      resolve(loadReports());
    });
  });
}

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

function createSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) return splashWindow;
  splashStartedAt = Date.now();
  splashWindow = new BrowserWindow({
    width: 660,
    height: 380,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    frame: false,
    center: true,
    show: false,
    alwaysOnTop: true,
    backgroundColor: "#0a0a0b",
    title: "Multi-Streams",
    icon: path.join(__dirname, process.platform === "win32" ? "icon.ico" : "icon.png"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  splashWindow.loadFile(path.join(__dirname, "splash.html"));
  splashWindow.once("ready-to-show", () => {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
    }
  });
  splashWindow.on("closed", () => {
    splashWindow = null;
  });

  return splashWindow;
}

function createWindow(withSplash = false) {
  const MIN_SPLASH_MS = 1200;
  let revealed = false;

  if (withSplash && (!splashWindow || splashWindow.isDestroyed())) {
    createSplashWindow();
  }

  mainWindow = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 820,
    minHeight: 540,
    show: !withSplash,
    backgroundColor: "#000000",
    title: "Multi-Streams",
    icon: path.join(__dirname, process.platform === "win32" ? "icon.ico" : "icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const revealMainWindow = () => {
    if (revealed) return;
    revealed = true;
    const elapsed = splashStartedAt ? Date.now() - splashStartedAt : MIN_SPLASH_MS;
    const remaining = withSplash ? Math.max(0, MIN_SPLASH_MS - elapsed) : 0;
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.close();
      }
    }, remaining);
  };

  if (withSplash) {
    mainWindow.once("ready-to-show", revealMainWindow);
    setTimeout(revealMainWindow, 8000);
  }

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
  createSplashWindow();
  config = loadConfig();

  networkMonitor = new NetworkMonitor();
  networkMonitor.setRelayConfig(config.relay);
  networkMonitor.setDisabledIds(config.disabledLinkIds || []);
  networkMonitor.setCustomNames(config.linkNames || {});
  networkMonitor.setLinkCaps(config.linkCaps || {});

  streamEngine = new StreamEngine(() => config, networkMonitor, app.getPath("userData"));

  // Auto-check FFmpeg dependency on startup; silently download once if missing
  streamEngine.ensureFfmpeg((status, errMsg) => {
    if (status === "downloading") {
      sendDesktopAlert(
        "ffmpeg-download",
        "Downloading Missing Dependency",
        "Downloading FFmpeg streaming engine (one-time setup)...",
        "warn",
        1000
      );
    } else if (status === "ready") {
      sendDesktopAlert(
        "ffmpeg-ready",
        "Streaming Engine Ready",
        "FFmpeg installed successfully — you are ready to go live!",
        "success",
        1000
      );
    } else if (status === "error") {
      sendDesktopAlert(
        "ffmpeg-missing",
        "FFmpeg Required",
        `Could not auto-download FFmpeg (${errMsg}). Please connect to the internet or install FFmpeg manually.`,
        "error",
        1000
      );
    }
  });

  // Feed real srtla_send per-IP stream stats into NetworkMonitor
  networkMonitor.setStreamStatsProvider(() => {
    const st = streamEngine.getState();
    return {
      isLive: st.isLive,
      mode: st.mode,
      durationSeconds: st.durationSeconds || 0,
      streamMbps: st.sendingMbps,
      perIpMbps: st.srtlaPerIpMbps || {},
      perIpBytes: st.srtlaPerIpBytes || {},
      healthyIps: st.srtlaHealthyIps || [],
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
      if (activeSession) {
        finalizeActiveSession();
      }
      baselineStreamMbps = 0;
      lowBitrateTicks = 0;
    } else {
      // Record broadcast session for automatic Stream Report
      if (!activeSession) {
        activeSession = {
          id: `rep-${Date.now()}`,
          startedAt: Date.now(),
          organizationName: config.organizationName || "Multi-Streams",
          totalTicks: 0,
          consecutiveZeroTicks: 0,
          maxConsecutiveZeroTicks: 0,
          links: {},
          destinations: {},
        };
      }
      activeSession.totalTicks++;
      if (activeSession.totalTicks > 5 && snapshot.totalMbps < 0.05) {
        activeSession.consecutiveZeroTicks++;
        if (activeSession.consecutiveZeroTicks > activeSession.maxConsecutiveZeroTicks) {
          activeSession.maxConsecutiveZeroTicks = activeSession.consecutiveZeroTicks;
        }
      } else {
        activeSession.consecutiveZeroTicks = 0;
      }

      const liveLinkMap = new Map(snapshot.links.filter((l) => l.enabled).map((l) => [l.id, l]));
      for (const [id, link] of liveLinkMap.entries()) {
        if (!activeSession.links[id]) {
          // Backfill earlier ticks as away (-1) if plugged in mid-stream
          const priorAway = Math.max(0, activeSession.totalTicks - 1);
          activeSession.links[id] = {
            id: link.id,
            displayName: link.displayName,
            networkName: link.networkName,
            type: link.type,
            usedBytes: 0,
            awaySeconds: priorAway,
            samples: new Array(priorAway).fill(-1),
          };
        }
        const entry = activeSession.links[id];
        entry.networkName = link.networkName;
        if (link.usedBytes > entry.usedBytes) entry.usedBytes = link.usedBytes;
        entry.samples.push(link.uploadMbps);
      }
      // Mark previously seen links that are currently disconnected as away (-1)
      for (const [id, entry] of Object.entries(activeSession.links)) {
        if (!liveLinkMap.has(id)) {
          entry.awaySeconds++;
          entry.samples.push(-1);
        }
      }

      // Track active destinations
      for (const dest of config.destinations || []) {
        if (dest.enabled) {
          if (!activeSession.destinations[dest.id]) {
            activeSession.destinations[dest.id] = {
              id: dest.id,
              name: dest.name,
              platform: dest.platform,
              videoFormat: dest.videoFormat || "landscape",
              liveSeconds: 0,
            };
          }
          activeSession.destinations[dest.id].liveSeconds++;
        }
      }

      if (currIds.size > 0) {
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

  streamEngine.on("dest-error", ({ destId, name, errorCode, error }) => {
    const title =
      errorCode === "invalid_stream_key"
        ? `${name}: Wrong Stream Key`
        : `${name}: Destination Error`;
    sendDesktopAlert(`dest-err-${destId}`, title, error, "error", 15000);
  });

  networkMonitor.start();
  streamEngine.startIngestServer();

  // IPC Handlers
  ipcMain.handle("app:getInitialState", async () => ({
    config,
    engine: streamEngine.getState(),
    network: networkMonitor.getSnapshot(),
    reports: await fetchCloudReports(),
    version: app.getVersion() || "1.1.0",
    platform: process.platform,
  }));

  ipcMain.handle("reports:list", () => fetchCloudReports());
  ipcMain.handle("reports:delete", (_evt, id) => {
    if (config?.relay?.host) {
      try {
        const cid = encodeURIComponent(config.clientId || "live");
        const req = http.request({
          hostname: config.relay.host,
          port: config.relay.apiPort || 8090,
          path: `/api/reports/${encodeURIComponent(id)}?clientId=${cid}`,
          method: "DELETE",
          headers: config.relay.apiToken
            ? { Authorization: `Bearer ${config.relay.apiToken}` }
            : {},
          timeout: 3000,
        });
        req.on("error", () => {});
        req.end();
      } catch {
        // ignore
      }
    }
    return deleteReport(id);
  });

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
    networkMonitor.setRelayConfig(config.relay);
    networkMonitor.setDisabledIds(config.disabledLinkIds || []);
    networkMonitor.setCustomNames(config.linkNames || {});
    networkMonitor.setLinkCaps(config.linkCaps || {});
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

  ipcMain.handle("links:rename", (_evt, linkId, customName) => {
    const nextNames = { ...(config.linkNames || {}) };
    const clean = String(customName || "").trim().slice(0, 32);
    if (clean) {
      nextNames[linkId] = clean;
    } else {
      delete nextNames[linkId];
    }
    config = { ...config, linkNames: nextNames };
    saveConfig(config);
    networkMonitor.setCustomNames(nextNames);
    return { config, network: networkMonitor.getSnapshot() };
  });

  ipcMain.handle("links:setCap", (_evt, linkId, capValue) => {
    const disabled = new Set(config.disabledLinkIds || []);
    const nextCaps = { ...(config.linkCaps || {}) };
    if (capValue === "off") {
      disabled.add(linkId);
    } else {
      disabled.delete(linkId);
      const num = Number(capValue);
      if (Number.isFinite(num) && num > 0) {
        nextCaps[linkId] = num;
      } else {
        delete nextCaps[linkId];
      }
    }
    config = {
      ...config,
      disabledLinkIds: Array.from(disabled),
      linkCaps: nextCaps,
    };
    saveConfig(config);
    networkMonitor.setDisabledIds(config.disabledLinkIds);
    networkMonitor.setLinkCaps(nextCaps);
    if (config.mode === "bonded" && streamEngine.isIngestLive) {
      streamEngine.updateBondedIps();
    }
    return { config, network: networkMonitor.getSnapshot() };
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
              path: `/api/slate?clientId=${encodeURIComponent(config.clientId || "live")}`,
              method: "POST",
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": stat.size,
                ...(config.relay.apiToken
                  ? { Authorization: `Bearer ${config.relay.apiToken}` }
                  : {}),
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

  createWindow(true);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(false);
  });
});

let isQuittingCleanly = false;
app.on("before-quit", (e) => {
  updateSleepBlocker(false);
  if (networkMonitor) networkMonitor.stop();
  if (streamEngine && !isQuittingCleanly) {
    isQuittingCleanly = true;
    e.preventDefault();
    streamEngine.stopAllAsync().finally(() => {
      app.quit();
    });
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
