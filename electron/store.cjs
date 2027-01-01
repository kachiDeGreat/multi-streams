const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { app } = require("electron");

function generateClientId() {
  return "ms_" + crypto.randomBytes(6).toString("hex");
}

const DEFAULT_CONFIG = {
  clientId: "",
  organizationName: "Multi-Streams",
  streamKey: "stream",
  mode: "bonded", // Method A baked in automatically under the hood
  preventSleep: true,
  relay: {
    host: "16.170.180.150",
    srtlaPort: 5000,
    apiPort: 8090,
    apiToken: "ms_live_9f4c2a8e7b1d6035a9c4e2f8b1d07a3c",
  },
  pauseSlate: {
    enabled: true,
    mode: "standard", // "standard" | "custom"
    filePath: "",
    fileName: "",
  },
  disabledLinkIds: [],
  linkNames: {},
  linkCaps: {},
  destinations: [],
};

function getConfigPath() {
  const userDataDir = app.getPath("userData");
  return path.join(userDataDir, "multi-streams-config.json");
}

function loadConfig() {
  const configPath = getConfigPath();
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf-8");
      const parsed = JSON.parse(raw);
      const loaded = {
        ...DEFAULT_CONFIG,
        ...parsed,
        clientId: parsed.clientId || generateClientId(),
        mode: "bonded",
        relay: {
          ...DEFAULT_CONFIG.relay,
          ...(parsed.relay || {}),
          host: (parsed.relay && parsed.relay.host) || DEFAULT_CONFIG.relay.host,
          apiToken: (parsed.relay && parsed.relay.apiToken) || DEFAULT_CONFIG.relay.apiToken,
        },
        pauseSlate: { ...DEFAULT_CONFIG.pauseSlate, ...(parsed.pauseSlate || {}) },
        destinations: Array.isArray(parsed.destinations)
          ? parsed.destinations
          : DEFAULT_CONFIG.destinations,
        disabledLinkIds: Array.isArray(parsed.disabledLinkIds)
          ? parsed.disabledLinkIds
          : [],
        linkNames:
          parsed.linkNames && typeof parsed.linkNames === "object"
            ? parsed.linkNames
            : {},
        linkCaps:
          parsed.linkCaps && typeof parsed.linkCaps === "object"
            ? parsed.linkCaps
            : {},
      };
      if (!parsed.clientId) {
        saveConfig(loaded);
      }
      return loaded;
    }
  } catch (err) {
    console.error("[Store] Failed to load config, using defaults:", err.message);
  }
  const fresh = { ...structuredClone(DEFAULT_CONFIG), clientId: generateClientId() };
  saveConfig(fresh);
  return fresh;
}

function saveConfig(config) {
  const configPath = getConfigPath();
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
    return true;
  } catch (err) {
    console.error("[Store] Failed to save config:", err.message);
    return false;
  }
}

function getReportsPath() {
  const userDataDir = app.getPath("userData");
  return path.join(userDataDir, "stream-reports.json");
}

function loadReports() {
  const reportsPath = getReportsPath();
  try {
    if (fs.existsSync(reportsPath)) {
      const parsed = JSON.parse(fs.readFileSync(reportsPath, "utf-8"));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.error("[Store] Failed to load reports:", err.message);
  }
  return [];
}

function saveReport(report) {
  const reportsPath = getReportsPath();
  try {
    const existing = loadReports().filter((r) => r.id !== report.id);
    const updated = [report, ...existing].slice(0, 30);
    fs.mkdirSync(path.dirname(reportsPath), { recursive: true });
    fs.writeFileSync(reportsPath, JSON.stringify(updated, null, 2), "utf-8");
    return updated;
  } catch (err) {
    console.error("[Store] Failed to save report:", err.message);
    return [];
  }
}

function deleteReport(id) {
  const reportsPath = getReportsPath();
  try {
    const updated = loadReports().filter((r) => r.id !== id);
    fs.mkdirSync(path.dirname(reportsPath), { recursive: true });
    fs.writeFileSync(reportsPath, JSON.stringify(updated, null, 2), "utf-8");
    return updated;
  } catch (err) {
    console.error("[Store] Failed to delete report:", err.message);
    return [];
  }
}

module.exports = {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  loadReports,
  saveReport,
  deleteReport,
};
