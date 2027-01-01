const EventEmitter = require("events");
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const https = require("https");
const net = require("net");
const tls = require("tls");
const NodeMediaServer = require("node-media-server");
const { SrtlaSender } = require("./srtlaSender.cjs");

const FB_BRIDGE_PORT = 19350;
const FFMPEG_RELEASE_TAG = "b6.1.1";

function getManagedFfmpegPath(userDataDir) {
  if (!userDataDir) return null;
  const binName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  return path.join(userDataDir, "bin", binName);
}

function getFfmpegDownloadUrl() {
  const plat = process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (plat === "win32") {
    return `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}/ffmpeg-win32-x64`;
  }
  if (plat === "darwin") {
    return `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}/ffmpeg-darwin-${arch}`;
  }
  return `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_RELEASE_TAG}/ffmpeg-linux-${arch}`;
}

function downloadFileWithRedirects(url, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error("Too many redirects"));
    const client = url.startsWith("https://") ? https : http;
    const req = client.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadFileWithRedirects(res.headers.location, destPath, redirects + 1)
          .then(resolve)
          .catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const tmpPath = `${destPath}.part`;
      const out = fs.createWriteStream(tmpPath);
      res.pipe(out);
      out.on("finish", () => {
        out.close(() => {
          try {
            fs.renameSync(tmpPath, destPath);
            if (process.platform !== "win32") {
              fs.chmodSync(destPath, 0o755);
            }
            resolve(destPath);
          } catch (e) {
            reject(e);
          }
        });
      });
      out.on("error", (err) => {
        try { fs.unlinkSync(tmpPath); } catch {}
        reject(err);
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Download timed out"));
    });
  });
}

function resolveFfmpegPath(userDataDir) {
  const binName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  // 0. Check bundled app binary (e.g. macOS notarized libsrt-enabled FFmpeg inside Resources/bin/ffmpeg)
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, "bin", binName);
    if (fs.existsSync(bundled)) {
      return bundled;
    }
  }
  // 1. Check app-managed auto-downloaded binary (<userData>/bin/ffmpeg)
  const managed = getManagedFfmpegPath(userDataDir);
  if (managed && fs.existsSync(managed)) {
    return managed;
  }
  // 2. Check standard macOS Homebrew / Unix paths (Finder-launched GUI apps omit /opt/homebrew/bin from PATH)
  if (process.platform === "darwin") {
    for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
      if (fs.existsSync(p)) return p;
    }
  }
  // 3. Check system PATH (if user already installed ffmpeg)
  try {
    const whichCmd = process.platform === "win32" ? "where ffmpeg" : "which ffmpeg";
    const found = execSync(whichCmd, { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim()
      .split("\n")[0];
    if (found && fs.existsSync(found.trim())) {
      return found.trim();
    }
  } catch {
    // not in PATH
  }
  // 4. Dev-mode fallback (ffmpeg-static in devDependencies)
  try {
    const raw = require("ffmpeg-static");
    if (raw) {
      const unpacked = raw.replace("app.asar", "app.asar.unpacked");
      if (fs.existsSync(unpacked)) return unpacked;
      if (fs.existsSync(raw)) return raw;
    }
  } catch {
    // not bundled in production installer
  }
  return null;
}

function resolveSrtlaSendPath() {
  const binName = process.platform === "win32" ? "srtla_send.exe" : "srtla_send";
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "bin", binName) : "",
    path.join(__dirname, "..", "bin", binName),
    "/usr/local/bin/srtla_send",
    "/usr/bin/srtla_send",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    const whichCmd = process.platform === "win32" ? "where srtla_send" : "which srtla_send";
    const found = execSync(whichCmd, { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim()
      .split("\n")[0];
    if (found) return found;
  } catch {
    // not installed
  }
  return null;
}

function formatDestinationUrl(dest) {
  const key = (dest.streamKey || "").trim();
  let base = (dest.rtmpUrl || "").trim();
  if (!key || !base) return null;

  // Route Facebook / RTMPS through our built-in OpenSSL TLS bridge (replaces stunnel4)
  if (
    (dest.platform || "").toLowerCase() === "facebook" ||
    base.toLowerCase().includes("facebook.com") ||
    base.startsWith("rtmps://")
  ) {
    return `rtmp://127.0.0.1:${FB_BRIDGE_PORT}/rtmp/${key}`;
  }

  if (!base.endsWith("/")) base += "/";
  return `${base}${key}`;
}

class StreamEngine extends EventEmitter {
  constructor(getConfigFn, networkMonitor, userDataDir = null) {
    super();
    this.getConfig = getConfigFn;
    this.networkMonitor = networkMonitor;
    this.userDataDir = userDataDir;
    this.ffmpegPath = resolveFfmpegPath(userDataDir) || "ffmpeg";
    this.ffmpegReady = Boolean(resolveFfmpegPath(userDataDir));
    this.srtlaSendPath = "builtin-srtla"; // Pure Node.js cross-platform SRTLA sender (Win/Mac/Linux)
    this.srtlaSender = null;

    this.nms = null;
    this.rtmpsBridgeServer = null;
    this.isIngestLive = false;
    this.activeStreamPath = null;
    this.activeStreamKey = null;
    this.liveStartedAt = null;
    this.ingestSessionId = null;

    // destId -> { proc, targetUrl, bitrateMbps, status, error }
    this.forwarders = new Map();
    // Bonded mode processes (FFmpeg -> local SRT -> srtla_send)
    this.srtBridgeProc = null;
    this.srtBridgeStartTimer = null;
    this.srtlaProc = null;
    this.srtlaIpFile = path.join(os.tmpdir(), "multi-streams-srtla-ips.txt");
    this.bondedBitrateMbps = 0;
    this.srtlaPerIpMbps = {};
    this.srtlaPerIpBytes = {};
    this.srtlaHealthyIps = [];
    this.srtlaLastStatTime = Date.now();
    this.hadBondedSession = false;

    this.logs = [];
    this.statusTimer = null;
    this.cloudStatusTimer = null;
    this.relaySyncRetryTimer = null;
    this.cloudDestStatuses = {};
    this.cloudHoldActive = false;
    this.cloudHoldSecondsRemaining = 0;
    this.holdGraceUntil = 0;
    this.relayError = null;
    this.reportedDestErrors = new Map();
    this.lastDestSignatures = new Map();
    this.localDestErrors = new Map();
  }

  addLog(level, message) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toLocaleTimeString([], { hour12: false }),
      level,
      message,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 100) this.logs.pop();
    this.emit("log", entry);
  }

  startRtmpsBridge() {
    if (this.rtmpsBridgeServer) return;

    this.rtmpsBridgeServer = net.createServer((localSocket) => {
      const remoteTls = tls.connect({
        host: "live-api-s.facebook.com",
        port: 443,
        servername: "live-api-s.facebook.com",
        rejectUnauthorized: true,
      });

      localSocket.pipe(remoteTls);
      remoteTls.pipe(localSocket);

      const cleanup = () => {
        if (!localSocket.destroyed) localSocket.destroy();
        if (!remoteTls.destroyed) remoteTls.destroy();
      };

      localSocket.on("error", cleanup);
      remoteTls.on("error", cleanup);
      localSocket.on("close", cleanup);
      remoteTls.on("close", cleanup);
    });

    this.rtmpsBridgeServer.on("error", (err) => {
      this.addLog("warn", `Built-in Facebook RTMPS bridge notice: ${err.message}`);
    });

    this.rtmpsBridgeServer.listen(FB_BRIDGE_PORT, "127.0.0.1", () => {
      this.addLog("info", `Built-in Facebook RTMPS OpenSSL bridge ready on 127.0.0.1:${FB_BRIDGE_PORT}`);
    });
  }

  async ensureFfmpeg(onStatus) {
    const existing = resolveFfmpegPath(this.userDataDir);
    if (existing) {
      this.ffmpegPath = existing;
      this.ffmpegReady = true;
      return true;
    }
    const target = getManagedFfmpegPath(this.userDataDir);
    if (!target) return false;

    const url = getFfmpegDownloadUrl();
    if (onStatus) onStatus("downloading");
    this.addLog("info", "Downloading missing streaming dependency (FFmpeg)...");
    try {
      await downloadFileWithRedirects(url, target);
      this.ffmpegPath = target;
      this.ffmpegReady = true;
      this.addLog("info", "FFmpeg dependency installed and ready.");
      if (onStatus) onStatus("ready");
      return true;
    } catch (err) {
      this.addLog("error", `Could not download FFmpeg: ${err.message}`);
      if (onStatus) onStatus("error", err.message);
      return false;
    }
  }

  startIngestServer() {
    this.startRtmpsBridge();
    if (this.nms) return;

    const config = {
      logType: 1, // errors only
      rtmp: {
        port: 1935,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60,
      },
    };

    this.nms = new NodeMediaServer(config);

    this.nms.on("postPublish", (sessionOrId, maybeStreamPath) => {
      const id = typeof sessionOrId === "object" && sessionOrId ? sessionOrId.id : sessionOrId;
      const StreamPath =
        typeof sessionOrId === "object" && sessionOrId
          ? sessionOrId.streamPath || `/${sessionOrId.streamApp || "live"}/${sessionOrId.streamName || "stream"}`
          : maybeStreamPath || "/live/stream";

      // Eliminate node-media-server v4's 30-second post-disconnect grace delay so clicking
      // "Stop Streaming" in OBS stops Multi-Streams cleanly right away (no false 0.0 Mbps drop alert),
      // while AWS automatically holds YouTube/Facebook with the "We'll be right back" slate!
      if (sessionOrId && typeof sessionOrId === "object" && sessionOrId.broadcast) {
        sessionOrId.broadcast.publishGraceMs = 0;
      }

      const key = (StreamPath || "").split("/").pop() || "stream";
      this.ingestSessionId = id;
      this.activeStreamPath = StreamPath;
      this.activeStreamKey = key;
      this.isIngestLive = true;
      this.liveStartedAt = Date.now();
      this.cloudHoldActive = false;
      this.cloudHoldSecondsRemaining = 0;
      this.holdGraceUntil = 0;
      this.cloudDestStatuses = {};
      this.reportedDestErrors.clear();
      this.lastDestSignatures.clear();
      this.localDestErrors.clear();

      this.addLog("info", `Encoder connected on rtmp://127.0.0.1${StreamPath}`);
      this.syncOutputs();
      this.startCloudStatusPolling();
      this.emitState();
    });

    this.nms.on("donePublish", (sessionOrId, maybeStreamPath) => {
      const id = typeof sessionOrId === "object" && sessionOrId ? sessionOrId.id : sessionOrId;
      const StreamPath =
        typeof sessionOrId === "object" && sessionOrId
          ? sessionOrId.streamPath || "/live/stream"
          : maybeStreamPath;

      if (this.ingestSessionId && id && this.ingestSessionId !== id) return;
      this.isIngestLive = false;
      this.activeStreamPath = null;
      this.activeStreamKey = null;
      this.liveStartedAt = null;
      this.ingestSessionId = null;
      this.bondedBitrateMbps = 0;
      this.cloudDestStatuses = {};
      this.reportedDestErrors.clear();
      this.lastDestSignatures.clear();
      this.localDestErrors.clear();

      this.addLog("info", `Encoder stopped (${StreamPath || "live"})`);
      this.stopAllForwarders();
      this.stopBondedPipeline();
      this.emitState();

      // Keep polling AWS briefly (~14s) so we catch MediaMTX + 5s grace flipping into pause-slate holdMode (~7s after SRT stops)
      const cfg = this.getConfig();
      if (cfg.mode === "bonded" && cfg.relay?.host && cfg.pauseSlate?.enabled !== false && (cfg.destinations || []).some((d) => d.enabled)) {
        this.holdGraceUntil = Date.now() + 14000;
        this.startCloudStatusPolling();
        setTimeout(() => this.pollCloudStatus(), 7500);
      } else {
        this.holdGraceUntil = 0;
        this.stopCloudStatusPolling();
      }
    });

    try {
      this.nms.run();
      this.addLog("info", "Local RTMP ingest server listening on rtmp://127.0.0.1:1935/live");
    } catch (err) {
      this.addLog("error", `Failed to start local RTMP server: ${err.message}`);
    }

    this.statusTimer = setInterval(() => {
      this.emitState();
    }, 1000);
  }

  stopAll() {
    this.stopAllForwarders();
    this.stopBondedPipeline();
    this.stopCloudStatusPolling();
    if (this.relaySyncRetryTimer) {
      clearTimeout(this.relaySyncRetryTimer);
      this.relaySyncRetryTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.nms) {
      try {
        this.nms.stop();
      } catch {
        // ignore
      }
      this.nms = null;
    }
    if (this.rtmpsBridgeServer) {
      try {
        this.rtmpsBridgeServer.close();
      } catch {
        // ignore
      }
      this.rtmpsBridgeServer = null;
    }
  }

  /**
   * Clean async shutdown used on app quit: tells AWS to stop any live or
   * "We'll be right back" holding session immediately so Facebook/YouTube stream
   * keys are released before the app exits.
   */
  async stopAllAsync() {
    const cfg = this.getConfig();
    const needsCloudStop = Boolean(
      cfg?.relay?.host && (this.isIngestLive || this.cloudHoldActive || this.hadBondedSession)
    );
    const healthyFallbackIp = this.srtlaHealthyIps[0] || null;
    this.isIngestLive = false;
    this.cloudHoldActive = false;
    this.hadBondedSession = false;
    this.stopAll();
    if (needsCloudStop) {
      await Promise.race([
        this.syncBondedRelayDestinations({ ...cfg, stopSession: true }, healthyFallbackIp),
        new Promise((r) => setTimeout(r, 2200)),
      ]);
    }
  }

  /**
   * Stops outgoing broadcast (drops active OBS ingest session or kills forwarders).
   */
  stopBroadcast() {
    const cfg = this.getConfig();
    this.stopAllForwarders();
    this.stopBondedPipeline();
    this.stopCloudStatusPolling();
    if (this.relaySyncRetryTimer) {
      clearTimeout(this.relaySyncRetryTimer);
      this.relaySyncRetryTimer = null;
    }
    this.isIngestLive = false;
    this.activeStreamPath = null;
    this.activeStreamKey = null;
    this.liveStartedAt = null;
    this.ingestSessionId = null;
    this.bondedBitrateMbps = 0;
    this.srtlaPerIpMbps = {};
    this.srtlaPerIpBytes = {};
    this.srtlaHealthyIps = [];
    this.hadBondedSession = false;
    this.cloudDestStatuses = {};
    this.cloudHoldActive = false;
    this.cloudHoldSecondsRemaining = 0;
    this.holdGraceUntil = 0;
    this.relayError = null;
    this.reportedDestErrors.clear();
    this.lastDestSignatures.clear();
    this.localDestErrors.clear();
    if (cfg.relay?.host) {
      this.syncBondedRelayDestinations({ ...cfg, stopSession: true });
    }
    this.addLog("info", "Broadcast stopped by operator.");
    this.emitState();
  }

  /**
   * Synchronizes outgoing streams with current config (supports mid-stream toggling!).
   */
  syncOutputs() {
    const cfg = this.getConfig();
    if (!this.isIngestLive || !this.activeStreamPath) {
      this.stopAllForwarders();
      this.stopBondedPipeline();
      return;
    }

    if (cfg.mode === "bonded") {
      this.stopAllForwarders();
      // Immediately clear cached error state for any destination whose key/URL/toggle changed
      const activeIds = new Set();
      for (const dest of cfg.destinations || []) {
        activeIds.add(dest.id);
        const sig = `${dest.enabled ? "1" : "0"}|${(dest.rtmpUrl || "").trim()}|${(dest.streamKey || "").trim()}`;
        if (this.lastDestSignatures.get(dest.id) !== sig) {
          this.lastDestSignatures.set(dest.id, sig);
          delete this.cloudDestStatuses[dest.id];
          this.reportedDestErrors.delete(dest.id);
        }
      }
      for (const id of Array.from(this.lastDestSignatures.keys())) {
        if (!activeIds.has(id)) {
          this.lastDestSignatures.delete(id);
          delete this.cloudDestStatuses[id];
          this.reportedDestErrors.delete(id);
        }
      }
      this.syncBondedRelayDestinations(cfg);
      this.ensureBondedPipeline(cfg);
    } else {
      this.stopBondedPipeline();
      this.syncLocalForwarders(cfg);
    }

    this.emitState();
  }

  syncLocalForwarders(cfg) {
    const enabledMap = new Map();
    for (const dest of cfg.destinations || []) {
      if (dest.enabled) {
        const targetUrl = formatDestinationUrl(dest);
        if (targetUrl) {
          enabledMap.set(dest.id, { dest, targetUrl });
        }
      }
    }

    // 1. Stop removed/disabled/changed forwarders and clear stale local errors on edit/toggle
    for (const [destId, errInfo] of Array.from(this.localDestErrors.entries())) {
      const expected = enabledMap.get(destId);
      if (!expected || expected.targetUrl !== errInfo.targetUrl) {
        this.localDestErrors.delete(destId);
        this.reportedDestErrors.delete(destId);
      }
    }
    for (const [destId, info] of this.forwarders.entries()) {
      const expected = enabledMap.get(destId);
      if (!expected || expected.targetUrl !== info.targetUrl) {
        this.stopForwarder(destId);
      }
    }

    // 2. Start missing enabled forwarders (zero interruption to existing ones or OBS!)
    const sourceUrl = `rtmp://127.0.0.1:1935${this.activeStreamPath}`;
    for (const [destId, { dest, targetUrl }] of enabledMap.entries()) {
      if (!this.forwarders.has(destId) && !this.localDestErrors.has(destId)) {
        this.startForwarder(dest, sourceUrl, targetUrl);
      }
    }
  }

  startForwarder(dest, sourceUrl, targetUrl) {
    const args = [
      "-nostdin",
      "-i",
      sourceUrl,
      "-c",
      "copy",
      "-flvflags",
      "no_duration_filesize",
      "-f",
      "flv",
      targetUrl,
    ];

    const proc = spawn(this.ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });

    const entry = {
      proc,
      destId: dest.id,
      name: dest.name || dest.platform,
      platform: dest.platform,
      streamKey: dest.streamKey || "",
      targetUrl,
      status: "connecting",
      bitrateMbps: 0,
      error: null,
      startedAt: Date.now(),
      stderrTail: "",
    };

    this.forwarders.set(dest.id, entry);
    this.addLog("info", `Starting ${entry.name}...`);

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      entry.stderrTail = (entry.stderrTail + text).slice(-2500);
      const match = text.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
      if (match) {
        const kbps = parseFloat(match[1]);
        if (!Number.isNaN(kbps)) {
          entry.bitrateMbps = Number((kbps / 1000).toFixed(2));
          if (entry.status !== "live") {
            entry.status = "live";
            this.localDestErrors.delete(dest.id);
            this.reportedDestErrors.delete(dest.id);
            this.addLog("info", `${entry.name} is now LIVE (${entry.bitrateMbps} Mbps)`);
          }
        }
      }
    });

    proc.on("exit", (code) => {
      if (this.forwarders.get(dest.id)?.proc === proc) {
        this.forwarders.delete(dest.id);
        if (code !== 0 && code !== null && this.isIngestLive) {
          const lower = entry.stderrTail.toLowerCase();
          const runtimeMs = Date.now() - entry.startedAt;
          const isLocalInputErr =
            lower.includes("error opening input") ||
            lower.includes("rtmp://127.0.0.1:1935");
          if (!isLocalInputErr) {
            const isUnreachable =
              lower.includes("failed to resolve hostname") ||
              lower.includes("connection refused") ||
              lower.includes("timed out");
            const errorCode = isUnreachable ? "unreachable" : "invalid_stream_key";
            const errorMsg = isUnreachable
              ? `Could not reach ${entry.name} server — check the RTMP URL.`
              : `This stream key is wrong — ${entry.name} rejected the stream. Click Edit to check your key.`;
            if (runtimeMs < 10000 || lower.includes("input/output error") || lower.includes("rejected") || lower.includes("badname") || isUnreachable) {
              this.localDestErrors.set(dest.id, {
                targetUrl: entry.targetUrl,
                errorCode,
                error: errorMsg,
              });
              const sig = `${errorCode}:${entry.streamKey}`;
              if (this.reportedDestErrors.get(dest.id) !== sig) {
                this.reportedDestErrors.set(dest.id, sig);
                this.emit("dest-error", {
                  destId: dest.id,
                  name: entry.name,
                  platform: entry.platform,
                  errorCode,
                  error: errorMsg,
                });
              }
            }
          }
          this.addLog("error", `${entry.name} disconnected (exit code ${code})`);
        }
        this.emitState();
      }
    });

    proc.on("error", (err) => {
      entry.status = "error";
      entry.error = err.message;
      this.addLog("error", `${entry.name} error: ${err.message}`);
      this.emitState();
    });
  }

  stopForwarder(destId) {
    const entry = this.forwarders.get(destId);
    if (!entry) return;
    this.forwarders.delete(destId);
    try {
      entry.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.addLog("info", `Stopped ${entry.name}`);
  }

  stopAllForwarders() {
    for (const destId of Array.from(this.forwarders.keys())) {
      this.stopForwarder(destId);
    }
  }

  /**
   * Method A (Bonded Mode): Writes active local IPs to srtla_ips.txt and runs
   * FFmpeg (RTMP -> local SRT) + srtla_send (splits SRT across all enabled NICs to Cloud Relay).
   */
  updateBondedIps() {
    const snap = this.networkMonitor.getSnapshot();
    const enabled = snap.links.filter((l) => l.enabled && l.ip);
    const activeIps = enabled.map((l) => l.ip);
    const ipCapMap = {};
    for (const l of enabled) {
      if (l.capMbps && l.capMbps > 0) {
        ipCapMap[l.ip] = l.capMbps;
      }
    }
    try {
      if (this.srtlaSender) {
        this.srtlaSender.setLinkCaps(ipCapMap);
        this.srtlaSender.updateIps(activeIps);
      }
    } catch {
      // ignore
    }
  }

  ensureBondedPipeline(cfg) {
    if (!cfg.relay?.host) {
      this.addLog("error", "Bonded Mode requires a Cloud Relay host in Settings.");
      return;
    }

    const snap = this.networkMonitor.getSnapshot();
    const enabled = snap.links.filter((l) => l.enabled && l.ip);
    const activeIps = enabled.map((l) => l.ip);
    const ipCapMap = {};
    for (const l of enabled) {
      if (l.capMbps && l.capMbps > 0) {
        ipCapMap[l.ip] = l.capMbps;
      }
    }

    const sourceUrl = `rtmp://127.0.0.1:1935${this.activeStreamPath}`;
    const localSrtPort = 6000;

    if (!this.srtlaSender) {
      this.srtlaSender = new SrtlaSender({
        localPort: localSrtPort,
        remoteHost: cfg.relay.host,
        remotePort: cfg.relay.srtlaPort || 5000,
      });

      this.srtlaSender.on("log", (level, message) => {
        this.addLog(level, message);
      });

      this.srtlaSender.on("stats", ({ perIpBytes, perIpMbps, healthyIps, totalMbps }) => {
        this.srtlaPerIpMbps = perIpMbps;
        this.srtlaHealthyIps = Array.isArray(healthyIps) ? healthyIps : [];
        for (const [ip, b] of Object.entries(perIpBytes)) {
          this.srtlaPerIpBytes[ip] = (this.srtlaPerIpBytes[ip] || 0) + b;
        }
        if (totalMbps > 0) {
          this.bondedBitrateMbps = totalMbps;
        }
      });

      this.srtlaSender.setLinkCaps(ipCapMap);
      this.srtlaSender.start(activeIps);
      this.hadBondedSession = true;
      this.addLog(
        "info",
        `SRTLA bonding active -> ${cfg.relay.host}:${cfg.relay.srtlaPort || 5000} (${activeIps.length} link(s))`
      );
    } else {
      this.srtlaSender.setLinkCaps(ipCapMap);
      this.srtlaSender.updateIps(activeIps);
    }

    const spawnSrtBridge = () => {
      if (!this.isIngestLive || this.srtBridgeProc || !this.srtlaSender) return;
      if (this.srtBridgeStartTimer) {
        clearTimeout(this.srtBridgeStartTimer);
        this.srtBridgeStartTimer = null;
      }
      const clientPath = (cfg.clientId || "live").replace(/[^a-zA-Z0-9_-]/g, "");
      // CRITICAL: FFmpeg SRT latency is in MICROSECONDS (3000000 = 3.0s real ARQ buffer!),
      // giving plenty of cushion for seamless <1s multi-link failover over international RTT,
      // and pkt_size=1316 (7x188B MPEG-TS) prevents UDP fragmentation & PES parsing corruption.
      const targetSrt = `srt://127.0.0.1:${localSrtPort}?mode=caller&latency=3000000&rcvlatency=3000000&peerlatency=3000000&pkt_size=1316&connect_timeout=8000&streamid=publish:${clientPath}`;

      this.srtBridgeProc = spawn(
        this.ffmpegPath,
        [
          "-nostdin",
          "-i",
          sourceUrl,
          "-c",
          "copy",
          "-mpegts_flags",
          "+resend_headers",
          "-f",
          "mpegts",
          targetSrt,
        ],
        { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
      );

      this.srtBridgeProc.stderr.on("data", (chunk) => {
        const match = chunk.toString().match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
        if (match) {
          const kbps = parseFloat(match[1]);
          if (!Number.isNaN(kbps)) {
            this.bondedBitrateMbps = Number((kbps / 1000).toFixed(2));
          }
        }
      });

      this.srtBridgeProc.on("exit", () => {
        this.srtBridgeProc = null;
        this.bondedBitrateMbps = 0;
        // Auto-recover SRT bridge if OBS is still live
        if (this.isIngestLive) {
          setTimeout(() => {
            if (this.isIngestLive && !this.srtBridgeProc) {
              this.ensureBondedPipeline(this.getConfig());
            }
          }, 1500);
        }
      });
    };

    if (!this.srtBridgeProc) {
      if (this.srtlaSender.hasConnected) {
        spawnSrtBridge();
      } else if (!this.srtBridgeStartTimer) {
        // Wait for first SRTLA REG3 (~400-600ms) so FFmpeg's very first SRT handshake succeeds cleanly
        // (with a 2.5s fallback in case connectivity arrives shortly after)
        this.srtlaSender.once("connected", (healthyIp) => {
          if (healthyIp && !this.srtlaHealthyIps.includes(healthyIp)) {
            this.srtlaHealthyIps = [healthyIp, ...this.srtlaHealthyIps];
          }
          spawnSrtBridge();
          if (this.isIngestLive && this.relayError) {
            this.syncBondedRelayDestinations(this.getConfig(), healthyIp);
          }
          if (this.isIngestLive) {
            this.pollCloudStatus(healthyIp);
          }
        });
        this.srtBridgeStartTimer = setTimeout(spawnSrtBridge, 2500);
      }
    }
  }

  stopBondedPipeline() {
    if (this.srtBridgeStartTimer) {
      clearTimeout(this.srtBridgeStartTimer);
      this.srtBridgeStartTimer = null;
    }
    if (this.srtBridgeProc) {
      try {
        this.srtBridgeProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.srtBridgeProc = null;
    }
    if (this.srtlaSender) {
      try {
        this.srtlaSender.stop();
      } catch {
        // ignore
      }
      this.srtlaSender = null;
    }
    if (this.srtlaProc) {
      try {
        this.srtlaProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.srtlaProc = null;
    }
    this.bondedBitrateMbps = 0;
    this.srtlaPerIpMbps = {};
    this.srtlaPerIpBytes = {};
    this.srtlaHealthyIps = [];
  }

  /**
   * Returns an adapter IP already proven to reach our AWS Cloud Relay:
   * 1. Live healthy SRTLA link IP (actively receiving ACKs from AWS right now), or
   * 2. Fastest idle-probed enabled link that reached AWS /api/speedtest.
   * Pinning Relay HTTP control calls to this IP FIRST prevents an 8-second hang
   * if a plugged-in no-data adapter hijacks Windows/macOS's default gateway!
   */
  getPreferredHealthyIp() {
    if (this.srtlaHealthyIps && this.srtlaHealthyIps.length > 0) {
      return this.srtlaHealthyIps[0];
    }
    if (this.networkMonitor) {
      try {
        const snap = this.networkMonitor.getSnapshot();
        const links = snap.links || [];
        const verified = links.find(
          (l) => l.enabled && l.ip && l.status !== "dropped" && l.reachable === true
        );
        if (verified) return verified.ip;
        const ready = links.find((l) => l.enabled && l.ip && l.status !== "dropped");
        if (ready) return ready.ip;
      } catch {
        // ignore
      }
    }
    return null;
  }

  syncBondedRelayDestinations(cfg, explicitLocalIp = null) {
    if (!cfg.relay?.host) return Promise.resolve(false);
    const payload = JSON.stringify({
      clientId: cfg.clientId || "live",
      destinations: cfg.destinations || [],
      pauseSlate: cfg.pauseSlate || { enabled: false },
      streamKey: this.activeStreamKey || cfg.streamKey || "stream",
      ...(cfg.stopSession ? { stopSession: true } : {}),
    });

    const attempt = (localAddress) =>
      new Promise((resolve) => {
        const req = http.request(
          {
            hostname: cfg.relay.host,
            port: cfg.relay.apiPort || 8090,
            path: "/api/sync-router",
            method: "POST",
            ...(localAddress ? { localAddress } : {}),
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
              ...(cfg.relay.apiToken
                ? { Authorization: `Bearer ${cfg.relay.apiToken}` }
                : {}),
            },
            timeout: 8000,
          },
          (res) => {
            res.resume();
            if (res.statusCode && res.statusCode < 300) {
              this.relayError = null;
              this.addLog("info", "Synced destinations to Cloud Bonding Relay.");
              if (this.isIngestLive && !cfg.stopSession) {
                setTimeout(() => this.pollCloudStatus(), 900);
                setTimeout(() => this.pollCloudStatus(), 2500);
              }
              this.emitState();
              resolve(true);
            } else {
              resolve(false);
            }
          }
        );
        req.on("timeout", () => req.destroy(new Error("Request timed out")));
        req.on("error", () => resolve(false));
        req.write(payload);
        req.end();
      });

    return (async () => {
      // Try a proven healthy adapter IP FIRST (so a plugged-in no-data router/USB
      // hijacking the OS default gateway NEVER causes an 8s delay or "Connecting..." stall!),
      // then fall back to OS default route (or any newly-healthy SRTLA link).
      const primaryIp = explicitLocalIp || this.getPreferredHealthyIp();
      let ok = await attempt(primaryIp);
      if (!ok) {
        const secondaryIp = primaryIp ? null : this.getPreferredHealthyIp();
        if (secondaryIp !== primaryIp) {
          ok = await attempt(secondaryIp);
        }
      }
      if (!ok && this.isIngestLive && !cfg.stopSession) {
        this.addLog("warn", "Cloud Relay unreachable — retrying...");
        this.relayError = "Could not reach Cloud Relay to sync destinations — retrying...";
        this.scheduleRelaySyncRetry();
        this.emitState();
      }
      return ok;
    })();
  }

  scheduleRelaySyncRetry() {
    if (this.relaySyncRetryTimer || !this.isIngestLive) return;
    this.relaySyncRetryTimer = setTimeout(() => {
      this.relaySyncRetryTimer = null;
      if (this.isIngestLive) {
        this.syncBondedRelayDestinations(this.getConfig());
      }
    }, 5000);
  }

  startCloudStatusPolling() {
    if (this.cloudStatusTimer) return;
    this.pollCloudStatus();
    this.cloudStatusTimer = setInterval(() => {
      if (!this.isIngestLive && !this.cloudHoldActive && Date.now() > this.holdGraceUntil) {
        this.stopCloudStatusPolling();
        return;
      }
      this.pollCloudStatus();
    }, 2000);
  }

  stopCloudStatusPolling() {
    if (this.cloudStatusTimer) {
      clearInterval(this.cloudStatusTimer);
      this.cloudStatusTimer = null;
    }
  }

  pollCloudStatus(localAddress = null, isFallback = false) {
    const cfg = this.getConfig();
    if (cfg.mode !== "bonded" || !cfg.relay?.host) return;
    const cid = encodeURIComponent(cfg.clientId || "live");
    const chosenIp = isFallback ? localAddress : (localAddress || this.getPreferredHealthyIp());
    const req = http.get(
      {
        hostname: cfg.relay.host,
        port: cfg.relay.apiPort || 8090,
        path: `/api/status?clientId=${cid}`,
        ...(chosenIp ? { localAddress: chosenIp } : {}),
        headers: cfg.relay.apiToken
          ? { Authorization: `Bearer ${cfg.relay.apiToken}` }
          : {},
        timeout: 7000,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          if (res.statusCode !== 200) return;
          try {
            const parsed = JSON.parse(raw);
            if (!parsed?.ok) return;
            this.relayError = null;
            this.cloudHoldActive = Boolean(parsed.holdMode && !this.isIngestLive);
            this.cloudHoldSecondsRemaining = Number(parsed.holdSecondsRemaining || 0);
            const nextStatuses = parsed.destinations || {};
            this.cloudDestStatuses = nextStatuses;

            // Emit desktop alert once when a destination fails (e.g., wrong stream key)
            for (const dest of cfg.destinations || []) {
              if (!dest.enabled) {
                this.reportedDestErrors.delete(dest.id);
                continue;
              }
              const st = nextStatuses[dest.id];
              if (st && st.status === "error" && st.error) {
                const sig = `${st.errorCode || "err"}:${dest.streamKey}`;
                if (this.reportedDestErrors.get(dest.id) !== sig) {
                  this.reportedDestErrors.set(dest.id, sig);
                  this.addLog("error", `${dest.name}: ${st.error}`);
                  this.emit("dest-error", {
                    destId: dest.id,
                    name: dest.name || dest.platform,
                    platform: dest.platform,
                    errorCode: st.errorCode || "invalid_stream_key",
                    error: st.error,
                  });
                }
              } else if (st && st.status === "live") {
                this.reportedDestErrors.delete(dest.id);
              }
            }

            if (!this.isIngestLive && !this.cloudHoldActive && Date.now() > this.holdGraceUntil) {
              this.stopCloudStatusPolling();
            }
            this.emitState();
          } catch {
            // ignore parse failure
          }
        });
      }
    );
    const tryFallback = () => {
      if (isFallback) return;
      if (chosenIp) {
        // Pinned IP failed -> fall back to OS default route
        this.pollCloudStatus(null, true);
      } else {
        const healthy = this.getPreferredHealthyIp();
        if (healthy) {
          this.pollCloudStatus(healthy, true);
        }
      }
    };
    req.on("timeout", () => {
      req.destroy();
      tryFallback();
    });
    req.on("error", tryFallback);
  }

  getState() {
    const cfg = this.getConfig();
    const destStatuses = {};
    let totalSendingMbps = 0;

    if (cfg.mode === "bonded" && this.isIngestLive) {
      const netTotal = this.networkMonitor ? this.networkMonitor.getSnapshot().totalMbps : 0;
      // Match the exact sum of carrying links so Link1 + Link2 + Link3 == top bar SENDING
      totalSendingMbps = netTotal > 0 ? netTotal : this.bondedBitrateMbps;
      for (const dest of cfg.destinations || []) {
        if (dest.enabled) {
          const cloudSt = this.cloudDestStatuses[dest.id];
          if (cloudSt) {
            destStatuses[dest.id] = {
              status: cloudSt.status || "connecting",
              bitrateMbps: cloudSt.status === "live" ? totalSendingMbps : 0,
              errorCode: cloudSt.errorCode || null,
              error: cloudSt.error || null,
            };
          } else if (!(dest.streamKey || "").trim()) {
            destStatuses[dest.id] = {
              status: "error",
              bitrateMbps: 0,
              errorCode: "invalid_stream_key",
              error: `Stream key is missing for ${dest.name || dest.platform}.`,
            };
          } else {
            destStatuses[dest.id] = {
              status: "connecting",
              bitrateMbps: 0,
              errorCode: null,
              error: null,
            };
          }
        }
      }
    } else {
      for (const [destId, info] of this.forwarders.entries()) {
        destStatuses[destId] = {
          status: info.status,
          bitrateMbps: info.bitrateMbps,
          errorCode: null,
          error: info.error,
        };
        totalSendingMbps = Math.max(totalSendingMbps, info.bitrateMbps);
      }
      if (this.isIngestLive) {
        for (const [destId, errInfo] of this.localDestErrors.entries()) {
          if (!destStatuses[destId]) {
            destStatuses[destId] = {
              status: "error",
              bitrateMbps: 0,
              errorCode: errInfo.errorCode,
              error: errInfo.error,
            };
          }
        }
      }
    }

    const durationSeconds =
      this.isIngestLive && this.liveStartedAt
        ? Math.floor((Date.now() - this.liveStartedAt) / 1000)
        : 0;

    return {
      isLive: this.isIngestLive,
      mode: cfg.mode,
      durationSeconds,
      sendingMbps: Number(totalSendingMbps.toFixed(1)),
      activeStreamKey: this.activeStreamKey || cfg.streamKey || "stream",
      ingestUrl: "rtmp://127.0.0.1/live",
      srtlaAvailable: Boolean(this.srtlaSendPath),
      srtlaPerIpMbps: this.srtlaPerIpMbps,
      srtlaPerIpBytes: this.srtlaPerIpBytes,
      srtlaHealthyIps: this.srtlaHealthyIps,
      cloudHoldActive: this.cloudHoldActive,
      cloudHoldSecondsRemaining: this.cloudHoldSecondsRemaining,
      relayError: this.relayError,
      destinationStatuses: destStatuses,
      logs: this.logs.slice(0, 30),
    };
  }

  emitState() {
    this.emit("state", this.getState());
  }
}

module.exports = { StreamEngine };
