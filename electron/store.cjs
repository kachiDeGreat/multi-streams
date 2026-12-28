const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const DEFAULT_CONFIG = {
  organizationName: "Multi-Streams",
  streamKey: "stream",
  mode: "bonded", // Method A baked in automatically under the hood
  preventSleep: true,
  relay: {
    host: "16.170.180.150",
    srtlaPort: 5000,
    apiPort: 8090,
    apiToken: "",
  },
  pauseSlate: {
    enabled: true,
    mode: "standard", // "standard" | "custom"
    filePath: "",
    fileName: "",
  },
  disabledLinkIds: [],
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
      return {
        ...DEFAULT_CONFIG,
        ...parsed,
        mode: "bonded",
        relay: {
          ...DEFAULT_CONFIG.relay,
          ...(parsed.relay || {}),
          host: (parsed.relay && parsed.relay.host) || DEFAULT_CONFIG.relay.host,
        },
        pauseSlate: { ...DEFAULT_CONFIG.pauseSlate, ...(parsed.pauseSlate || {}) },
        destinations: Array.isArray(parsed.destinations)
          ? parsed.destinations
          : DEFAULT_CONFIG.destinations,
        disabledLinkIds: Array.isArray(parsed.disabledLinkIds)
          ? parsed.disabledLinkIds
          : [],
      };
    }
  } catch (err) {
    console.error("[Store] Failed to load config, using defaults:", err.message);
  }
  return structuredClone(DEFAULT_CONFIG);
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

module.exports = {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
};
