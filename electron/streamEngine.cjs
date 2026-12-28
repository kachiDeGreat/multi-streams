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
  // 1. Check app-managed auto-downloaded binary (<userData>/bin/ffmpeg)
  const managed = getManagedFfmpegPath(userDataDir);
  if (managed && fs.existsSync(managed)) {
    return managed;
  }
  // 2. Check system PATH (if user already installed ffmpeg)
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
  // 3. Dev-mode fallback (ffmpeg-static in devDependencies)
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
    this.srtlaSendPath = resolveSrtlaSendPath();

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
    this.srtlaProc = null;
    this.srtlaIpFile = path.join(os.tmpdir(), "multi-streams-srtla-ips.txt");
    this.bondedBitrateMbps = 0;
    this.srtlaPerIpMbps = {};
    this.srtlaPerIpBytes = {};
    this.srtlaLastStatTime = Date.now();

    this.logs = [];
    this.statusTimer = null;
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

      const key = (StreamPath || "").split("/").pop() || "stream";
      this.ingestSessionId = id;
      this.activeStreamPath = StreamPath;
      this.activeStreamKey = key;
      this.isIngestLive = true;
      this.liveStartedAt = Date.now();

      this.addLog("info", `Encoder connected on rtmp://127.0.0.1${StreamPath}`);
      this.syncOutputs();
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

      this.addLog("warn", `Encoder disconnected (${StreamPath || "live"})`);
      this.stopAllForwarders();
      this.stopBondedPipeline();
      this.emitState();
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
   * Stops outgoing broadcast (drops active OBS ingest session or kills forwarders).
   */
  stopBroadcast() {
    const cfg = this.getConfig();
    this.stopAllForwarders();
    this.stopBondedPipeline();
    this.isIngestLive = false;
    this.activeStreamPath = null;
    this.streamStartedAt = null;
    this.bondedBitrateMbps = 0;
    this.srtlaPerIpMbps = {};
    this.srtlaPerIpBytes = {};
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

    // 1. Stop removed/disabled/changed forwarders
    for (const [destId, info] of this.forwarders.entries()) {
      const expected = enabledMap.get(destId);
      if (!expected || expected.targetUrl !== info.targetUrl) {
        this.stopForwarder(destId);
      }
    }

    // 2. Start missing enabled forwarders (zero interruption to existing ones or OBS!)
    const sourceUrl = `rtmp://127.0.0.1:1935${this.activeStreamPath}`;
    for (const [destId, { dest, targetUrl }] of enabledMap.entries()) {
      if (!this.forwarders.has(destId)) {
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
    });

    const entry = {
      proc,
      destId: dest.id,
      name: dest.name || dest.platform,
      targetUrl,
      status: "connecting",
      bitrateMbps: 0,
      error: null,
    };

    this.forwarders.set(dest.id, entry);
    this.addLog("info", `Starting ${entry.name}...`);

    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      const match = text.match(/bitrate=\s*([\d.]+)\s*kbits\/s/i);
      if (match) {
        const kbps = parseFloat(match[1]);
        if (!Number.isNaN(kbps)) {
          entry.bitrateMbps = Number((kbps / 1000).toFixed(2));
          if (entry.status !== "live") {
            entry.status = "live";
            this.addLog("info", `${entry.name} is now LIVE (${entry.bitrateMbps} Mbps)`);
          }
        }
      }
    });

    proc.on("exit", (code) => {
      if (this.forwarders.get(dest.id)?.proc === proc) {
        this.forwarders.delete(dest.id);
        if (code !== 0 && code !== null && this.isIngestLive) {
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
    const activeIps = snap.links.filter((l) => l.enabled && l.ip).map((l) => l.ip);
    try {
      fs.writeFileSync(this.srtlaIpFile, activeIps.join("\n") + "\n", "utf-8");
      if (this.srtlaProc && process.platform !== "win32") {
        // srtla_send reloads IP list on SIGHUP
        this.srtlaProc.kill("SIGHUP");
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

    this.updateBondedIps();

    const sourceUrl = `rtmp://127.0.0.1:1935${this.activeStreamPath}`;
    const localSrtPort = 6000;

    if (this.srtlaSendPath && !this.srtlaProc) {
      this.srtlaProc = spawn(
        this.srtlaSendPath,
        [
          String(localSrtPort),
          cfg.relay.host,
          String(cfg.relay.srtlaPort || 5000),
          this.srtlaIpFile,
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      this.srtlaLastStatTime = Date.now();
      let stdoutBuf = "";
      this.srtlaProc.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("SRTLA_STATS ")) {
            try {
              const now = Date.now();
              const dtSec = Math.max(0.25, (now - this.srtlaLastStatTime) / 1000);
              this.srtlaLastStatTime = now;
              const byteMap = JSON.parse(line.slice("SRTLA_STATS ".length));
              const nextMbps = {};
              let sumMbps = 0;
              for (const [ip, bytes] of Object.entries(byteMap)) {
                const b = Number(bytes) || 0;
                const mbps = Number(((b * 8) / (dtSec * 1_000_000)).toFixed(2));
                nextMbps[ip] = mbps;
                sumMbps += mbps;
                this.srtlaPerIpBytes[ip] = (this.srtlaPerIpBytes[ip] || 0) + b;
              }
              this.srtlaPerIpMbps = nextMbps;
              this.bondedBitrateMbps = Number(sumMbps.toFixed(2));
            } catch {
              // ignore malformed stats line
            }
          }
        }
      });
      this.addLog(
        "info",
        `SRTLA bonding active -> ${cfg.relay.host}:${cfg.relay.srtlaPort || 5000}`
      );
      this.srtlaProc.on("exit", () => {
        this.srtlaProc = null;
        this.srtlaPerIpMbps = {};
      });
    }

    if (!this.srtBridgeProc) {
      const clientPath = (cfg.clientId || "live").replace(/[^a-zA-Z0-9_-]/g, "");
      const targetSrt = this.srtlaSendPath
        ? `srt://127.0.0.1:${localSrtPort}?mode=caller&latency=1000&streamid=publish:${clientPath}`
        : `srt://${cfg.relay.host}:${cfg.relay.srtlaPort || 5000}?mode=caller&latency=1000&streamid=publish:${clientPath}`;

      this.srtBridgeProc = spawn(
        this.ffmpegPath,
        [
          "-nostdin",
          "-i",
          sourceUrl,
          "-c",
          "copy",
          "-f",
          "mpegts",
          targetSrt,
        ],
        { stdio: ["ignore", "ignore", "pipe"] }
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
    }
  }

  stopBondedPipeline() {
    if (this.srtBridgeProc) {
      try {
        this.srtBridgeProc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.srtBridgeProc = null;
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
  }

  syncBondedRelayDestinations(cfg) {
    if (!cfg.relay?.host) return;
    const payload = JSON.stringify({
      clientId: cfg.clientId || "live",
      destinations: cfg.destinations || [],
      pauseSlate: cfg.pauseSlate || { enabled: false },
      streamKey: this.activeStreamKey || cfg.streamKey || "stream",
      ...(cfg.stopSession ? { stopSession: true } : {}),
    });

    const req = http.request(
      {
        hostname: cfg.relay.host,
        port: cfg.relay.apiPort || 8090,
        path: "/api/sync-router",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...(cfg.relay.apiToken
            ? { Authorization: `Bearer ${cfg.relay.apiToken}` }
            : {}),
        },
        timeout: 4000,
      },
      (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 300) {
          this.addLog("info", "Synced destinations to Cloud Bonding Relay.");
        }
      }
    );
    req.on("error", (err) => {
      this.addLog("warn", `Cloud Relay unreachable: ${err.message}`);
    });
    req.write(payload);
    req.end();
  }

  getState() {
    const cfg = this.getConfig();
    const destStatuses = {};
    let totalSendingMbps = 0;

    if (cfg.mode === "bonded" && this.isIngestLive) {
      const netTotal = this.networkMonitor ? this.networkMonitor.getSnapshot().totalMbps : 0;
      totalSendingMbps = this.bondedBitrateMbps > 0 ? this.bondedBitrateMbps : netTotal;
      for (const dest of cfg.destinations || []) {
        if (dest.enabled) {
          destStatuses[dest.id] = {
            status: "live",
            bitrateMbps: totalSendingMbps,
          };
        }
      }
    } else {
      for (const [destId, info] of this.forwarders.entries()) {
        destStatuses[destId] = {
          status: info.status,
          bitrateMbps: info.bitrateMbps,
          error: info.error,
        };
        totalSendingMbps = Math.max(totalSendingMbps, info.bitrateMbps);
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
      destinationStatuses: destStatuses,
      logs: this.logs.slice(0, 30),
    };
  }

  emitState() {
    this.emit("state", this.getState());
  }
}

module.exports = { StreamEngine };
