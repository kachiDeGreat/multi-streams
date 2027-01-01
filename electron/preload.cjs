const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("multiStreamsAPI", {
  getInitialState: () => ipcRenderer.invoke("app:getInitialState"),
  updateConfig: (patch) => ipcRenderer.invoke("config:update", patch),
  saveDestinations: (destinations) => ipcRenderer.invoke("destinations:saveAll", destinations),
  toggleLink: (linkId, enabled) => ipcRenderer.invoke("links:toggle", linkId, enabled),
  renameLink: (linkId, customName) => ipcRenderer.invoke("links:rename", linkId, customName),
  setLinkCap: (linkId, capMbps) => ipcRenderer.invoke("links:setCap", linkId, capMbps),
  resetLinkUsage: () => ipcRenderer.invoke("links:resetUsage"),
  stopBroadcast: () => ipcRenderer.invoke("stream:stop"),
  pickSlateFile: () => ipcRenderer.invoke("slate:pickFile"),
  testRelay: (relayCfg) => ipcRenderer.invoke("relay:test", relayCfg),
  getReports: () => ipcRenderer.invoke("reports:list"),
  deleteReport: (id) => ipcRenderer.invoke("reports:delete", id),

  onReportCreated: (callback) => {
    const listener = (_evt, report) => callback(report);
    ipcRenderer.on("report:created", listener);
    return () => ipcRenderer.removeListener("report:created", listener);
  },

  onNetworkUpdate: (callback) => {
    const listener = (_evt, snapshot) => callback(snapshot);
    ipcRenderer.on("network:update", listener);
    return () => ipcRenderer.removeListener("network:update", listener);
  },

  onEngineState: (callback) => {
    const listener = (_evt, state) => callback(state);
    ipcRenderer.on("engine:state", listener);
    return () => ipcRenderer.removeListener("engine:state", listener);
  },

  onAlert: (callback) => {
    const listener = (_evt, alert) => callback(alert);
    ipcRenderer.on("app:alert", listener);
    return () => ipcRenderer.removeListener("app:alert", listener);
  },
});
