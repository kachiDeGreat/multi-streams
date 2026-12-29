const os = require("os");
const fs = require("fs");
const https = require("https");
const { exec } = require("child_process");
const EventEmitter = require("events");

/**
 * Lightweight upload probe bound explicitly to a specific local adapter IP
 * (bypasses OS default route so Wi-Fi, LAN, and USB are each measured individually).
 */
const PROBE_BYTES = 128 * 1024; // 128 KB (~0.125 MB) per probe — fast even on slow links
const PROBE_BUFFER = Buffer.alloc(PROBE_BYTES, 0x41);

function probeAdapterUploadMbps(localIp) {
  return new Promise((resolve) => {
    const startNs = process.hrtime.bigint();
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    try {
      const req = https.request(
        {
          hostname: "speed.cloudflare.com",
          port: 443,
          path: "/__up",
          method: "POST",
          localAddress: localIp,
          timeout: 6000,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": PROBE_BYTES,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            const elapsedSec = Number(process.hrtime.bigint() - startNs) / 1e9;
            if (elapsedSec > 0.01) {
              const mbps = Number(((PROBE_BYTES * 8) / (elapsedSec * 1_000_000)).toFixed(2));
              finish(mbps);
            } else {
              finish(0);
            }
          });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        finish(0);
      });
      req.on("error", () => finish(0));
      req.write(PROBE_BUFFER);
      req.end();
    } catch {
      finish(0);
    }
  });
}

/**
 * Classifies an OS network interface name into a human-friendly type & label
 * (LAN cable, Wi-Fi, Phone by USB, USB dongle, MiFi).
 */
function classifyInterface(name, hint = "") {
  const lower = `${name} ${hint}`.toLowerCase();

  if (
    lower.includes("wi-fi") ||
    lower.includes("wifi") ||
    lower.includes("airport") ||
    lower.includes("wlan") ||
    name.toLowerCase().startsWith("wl")
  ) {
    return { type: "wifi", label: "Wi-Fi" };
  }

  if (
    lower.includes("iphone") ||
    lower.includes("android") ||
    lower.includes("rndis") ||
    lower.includes("tether") ||
    name.toLowerCase().startsWith("usb")
  ) {
    return { type: "phone_usb", label: "Phone by USB" };
  }

  if (
    lower.includes("ethernet") ||
    lower.includes("lan") ||
    lower.includes("thunderbolt bridge") ||
    name.toLowerCase().startsWith("eth") ||
    name.toLowerCase().startsWith("enp") ||
    name.toLowerCase().startsWith("eno") ||
    name.toLowerCase().startsWith("ens") ||
    name.toLowerCase().startsWith("enx")
  ) {
    return { type: "ethernet", label: "LAN cable" };
  }

  if (
    lower.includes("wwan") ||
    lower.includes("cellular") ||
    lower.includes("mobile") ||
    lower.includes("modem") ||
    lower.includes("ppp") ||
    lower.includes("mifi")
  ) {
    return { type: "usb_dongle", label: "USB dongle" };
  }

  return { type: "other", label: hint || name };
}

function isVirtualOrIgnored(name) {
  const lower = name.toLowerCase();
  return (
    lower === "lo" ||
    lower === "lo0" ||
    lower.startsWith("loopback") ||
    lower.startsWith("docker") ||
    lower.startsWith("br-") ||
    lower.startsWith("veth") ||
    lower.startsWith("virbr") ||
    lower.startsWith("vmnet") ||
    lower.startsWith("vbox") ||
    lower.startsWith("vethernet") ||
    lower.startsWith("awdl") ||
    lower.startsWith("llw") ||
    lower.startsWith("utun") ||
    lower.startsWith("anpi") ||
    lower.startsWith("bridge") ||
    lower.startsWith("gif") ||
    lower.startsWith("stf") ||
    lower === "ap1" ||
    lower.includes("virtual") ||
    lower.includes("wsl") ||
    lower.includes("hyper-v") ||
    lower.includes("tailscale") ||
    lower.includes("local area connection*") ||
    lower.includes("isatap") ||
    lower.includes("teredo") ||
    lower.startsWith("tun") ||
    lower.startsWith("tap")
  );
}

/**
 * Reads human-friendly network connection names (Wi-Fi SSID / LAN connection name)
 * per OS interface so we show real network names instead of raw IP addresses.
 */
function readConnectionNamesMap() {
  return new Promise((resolve) => {
    if (process.platform === "linux") {
      exec("nmcli -t -f DEVICE,CONNECTION device status", { timeout: 1500 }, (err, stdout) => {
        if (err || !stdout) return resolve({});
        const map = {};
        for (const line of stdout.split("\n")) {
          const idx = line.indexOf(":");
          if (idx > 0) {
            const dev = line.slice(0, idx).trim();
            const connName = line.slice(idx + 1).trim();
            if (dev && connName && connName !== "--") {
              map[dev] = connName;
            }
          }
        }
        resolve(map);
      });
      return;
    }

    if (process.platform === "win32") {
      exec(
        'powershell -NoProfile -Command "Get-NetConnectionProfile | Select-Object InterfaceAlias,Name | ConvertTo-Json -Compress"',
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) return resolve({});
          try {
            const parsed = JSON.parse(stdout);
            const items = Array.isArray(parsed) ? parsed : [parsed];
            const map = {};
            for (const item of items) {
              if (item?.InterfaceAlias && item?.Name) {
                map[item.InterfaceAlias] = item.Name;
              }
            }
            resolve(map);
          } catch {
            resolve({});
          }
        }
      );
      return;
    }

    if (process.platform === "darwin") {
      exec("networksetup -listallhardwareports", { timeout: 3000 }, (err, stdout) => {
        if (err || !stdout) return resolve({});
        const map = {};
        let currentPort = "";
        for (const line of stdout.split("\n")) {
          const portMatch = line.match(/^Hardware Port:\s*(.+)$/);
          if (portMatch) {
            currentPort = portMatch[1].trim();
          }
          const devMatch = line.match(/^Device:\s*(.+)$/);
          if (devMatch && currentPort) {
            map[devMatch[1].trim()] = currentPort;
            currentPort = "";
          }
        }
        resolve(map);
      });
      return;
    }

    resolve({});
  });
}

/**
 * Reads TX (upload) bytes per interface on Linux (/proc/net/dev) or Windows (PowerShell).
 */
function readTxBytesMap() {
  return new Promise((resolve) => {
    const platform = process.platform;

    if (platform === "linux") {
      try {
        const content = fs.readFileSync("/proc/net/dev", "utf-8");
        const lines = content.split("\n").slice(2);
        const map = {};
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const [ifaceRaw, rest] = trimmed.split(":");
          if (!rest) continue;
          const iface = ifaceRaw.trim();
          const cols = rest.trim().split(/\s+/);
          // Column 8 (0-indexed) in /proc/net/dev is TX bytes
          const txBytes = parseInt(cols[8], 10);
          if (!Number.isNaN(txBytes)) {
            map[iface] = txBytes;
          }
        }
        resolve(map);
      } catch {
        resolve({});
      }
      return;
    }

    if (platform === "win32") {
      // Do NOT spawn PowerShell every second on Windows (causes 1500ms timeouts & CPU spikes).
      // Live stream traffic comes directly from our built-in SrtlaSender; idle speed comes from probeAdapterUploadMbps.
      resolve({});
      return;
    }

    resolve({});
  });
}

class NetworkMonitor extends EventEmitter {
  constructor() {
    super();
    this.timer = null;
    this.probeTimer = null;
    this.prevBytes = {};
    this.prevTime = Date.now();
    this.usedBytesMap = {};
    this.prevSrtlaBytesMap = {};
    this.probedMbpsMap = {}; // adapterId -> last measured upload capacity (Mbps)
    this.connNamesMap = {};
    this.probingSet = new Set();
    this.disabledIds = new Set();
    this.links = [];
    this.history90s = []; // 1 sample/sec, max 90
    this.history15m = []; // 1 sample/10sec, max 90
    this.tickCount = 0;
    this.getStreamStats = () => ({ isLive: false, streamMbps: 0, perLinkStreamMbps: null });
  }

  setStreamStatsProvider(fn) {
    this.getStreamStats = fn;
  }

  setDisabledIds(ids) {
    this.disabledIds = new Set(ids || []);
    this.poll();
  }

  resetUsage() {
    this.usedBytesMap = {};
    this.poll();
  }

  start() {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), 1000);
    // Automatically re-probe each connected adapter every 8 seconds when idle
    this.probeTimer = setInterval(() => this.probeAllIdleLinks(), 8000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  async probeLink(linkId, ip) {
    if (!ip || this.probingSet.has(linkId)) return;
    this.probingSet.add(linkId);
    try {
      const mbps = await probeAdapterUploadMbps(ip);
      if (mbps > 0) {
        this.probedMbpsMap[linkId] = mbps;
      }
    } finally {
      this.probingSet.delete(linkId);
    }
  }

  probeAllIdleLinks() {
    const streamStats = this.getStreamStats ? this.getStreamStats() : { isLive: false };
    if (streamStats.isLive) return; // Don't probe while actively streaming
    for (const link of this.links) {
      if (link.enabled && link.ip) {
        this.probeLink(link.id, link.ip);
      }
    }
  }

  async poll() {
    const now = Date.now();
    const dtSec = Math.max(0.2, (now - this.prevTime) / 1000);
    const txMap = await readTxBytesMap();
    if (this.tickCount % 15 === 0) {
      this.connNamesMap = await readConnectionNamesMap();
    }
    const osIfaces = os.networkInterfaces();
    const streamStats = this.getStreamStats
      ? this.getStreamStats()
      : { isLive: false, streamMbps: 0, perLinkStreamMbps: null };

    // When a live stream ends: auto-reset stream usage to 0.0 MB and immediately
    // re-probe idle speeds so network speed never dips to 0.0.
    const justStopped = Boolean(this.wasLive && !streamStats.isLive);
    if (justStopped) {
      this.usedBytesMap = {};
      this.prevSrtlaBytesMap = {};
    }
    this.wasLive = Boolean(streamStats.isLive);

    const detected = [];
    let usbCounter = 0;

    for (const [name, addrs] of Object.entries(osIfaces)) {
      if (!addrs || isVirtualOrIgnored(name)) continue;

      const ipv4 = addrs.find((a) => a.family === "IPv4" && !a.internal);
      if (!ipv4) continue;

      const cls = classifyInterface(name, this.connNamesMap[name] || "");
      let displayName = cls.label;
      if (cls.type === "phone_usb" || cls.type === "usb_dongle") {
        usbCounter++;
        displayName = `${cls.label} ${usbCounter > 1 ? usbCounter : ""}`.trim();
      }
      const networkName = this.connNamesMap[name] || displayName;

      // Measure REAL per-adapter upload speed & bytes from OS TX counters
      const curBytes = txMap[name] ?? 0;
      const prevBytes = this.prevBytes[name];
      let liveLinkMbps = 0;
      let deltaBytes = 0;
      if (typeof prevBytes === "number" && curBytes >= prevBytes) {
        deltaBytes = curBytes - prevBytes;
        liveLinkMbps = Number(((deltaBytes * 8) / (dtSec * 1_000_000)).toFixed(2));
      }
      this.prevBytes[name] = curBytes;

      const enabled = !this.disabledIds.has(name);

      // Probe available capacity automatically when idle (and re-probe whenever an adapter's IP changes)
      if (enabled && !streamStats.isLive) {
        const ipChanged = this.lastIpMap && this.lastIpMap[name] && this.lastIpMap[name] !== ipv4.address;
        if (!this.lastIpMap) this.lastIpMap = {};
        this.lastIpMap[name] = ipv4.address;
        if (this.probedMbpsMap[name] === undefined || this.probedMbpsMap[name] === 0 || ipChanged) {
          this.probeLink(name, ipv4.address);
        }
      }

      // While LIVE: prefer exact real per-IP stats from srtla_send when available!
      const srtlaIpMbps =
        streamStats.perIpMbps && typeof streamStats.perIpMbps[ipv4.address] === "number"
          ? streamStats.perIpMbps[ipv4.address]
          : null;
      const srtlaIpBytes =
        streamStats.perIpBytes && typeof streamStats.perIpBytes[ipv4.address] === "number"
          ? streamStats.perIpBytes[ipv4.address]
          : null;

      const usageKey = `${name}:${networkName}`;
      if (enabled && streamStats.isLive) {
        if (srtlaIpBytes !== null) {
          // Track per-SSID/network delta so switching Wi-Fi networks starts fresh at 0.0 MB
          const prevSrtla = this.prevSrtlaBytesMap[ipv4.address] ?? srtlaIpBytes;
          const srtlaDelta = srtlaIpBytes >= prevSrtla ? srtlaIpBytes - prevSrtla : srtlaIpBytes;
          this.prevSrtlaBytesMap[ipv4.address] = srtlaIpBytes;
          this.usedBytesMap[usageKey] = (this.usedBytesMap[usageKey] || 0) + srtlaDelta;
        } else if (deltaBytes > 0) {
          this.usedBytesMap[usageKey] = (this.usedBytesMap[usageKey] || 0) + deltaBytes;
        }
      }

      const measuredUploadMbps =
        !enabled
          ? 0
          : streamStats.isLive
          ? srtlaIpMbps !== null
            ? srtlaIpMbps
            : liveLinkMbps
          : this.probedMbpsMap[name] > 0
          ? this.probedMbpsMap[name]
          : this.lastLiveMbpsMap?.[name] || liveLinkMbps;

      if (enabled && streamStats.isLive && measuredUploadMbps > 0) {
        if (!this.lastLiveMbpsMap) this.lastLiveMbpsMap = {};
        this.lastLiveMbpsMap[name] = measuredUploadMbps;
      }

      detected.push({
        id: name,
        name,
        displayName,
        networkName,
        type: cls.type,
        ip: ipv4.address,
        enabled,
        status: !enabled ? "disabled" : streamStats.isLive ? "carrying" : "ready",
        uploadMbps: measuredUploadMbps,
        usedBytes: this.usedBytesMap[usageKey] || 0,
        sharePercent: 0,
      });
    }

    this.prevTime = now;

    const enabledLinks = detected.filter((l) => l.enabled);
    const totalMbps = enabledLinks.reduce((sum, l) => sum + l.uploadMbps, 0);

    for (const link of detected) {
      if (!link.enabled || !streamStats.isLive) {
        link.sharePercent = 0;
      } else if (totalMbps > 0.01) {
        link.sharePercent = Math.round((link.uploadMbps / totalMbps) * 100);
      }
    }

    this.links = detected;

    if (justStopped) {
      this.probeAllIdleLinks();
    }

    // Record history point for the stacked area chart
    const perLinkMbps = {};
    for (const link of detected) {
      if (link.enabled) {
        perLinkMbps[link.id] = link.uploadMbps;
      }
    }
    const point = {
      timestamp: now,
      totalMbps: Number(totalMbps.toFixed(2)),
      perLinkMbps,
    };

    this.history90s.push(point);
    if (this.history90s.length > 90) {
      this.history90s.shift();
    }

    this.tickCount++;
    if (this.tickCount % 10 === 1) {
      this.history15m.push(point);
      if (this.history15m.length > 90) {
        this.history15m.shift();
      }
    }

    const totalUsedBytes = detected.reduce((sum, l) => sum + (l.usedBytes || 0), 0);

    this.emit("update", {
      links: this.links,
      totalMbps: Number(totalMbps.toFixed(2)),
      totalUsedBytes,
      history90s: this.history90s,
      history15m: this.history15m,
    });
  }

  getSnapshot() {
    const enabledLinks = this.links.filter((l) => l.enabled);
    const totalMbps = Number(
      enabledLinks.reduce((sum, l) => sum + l.uploadMbps, 0).toFixed(2)
    );
    const totalUsedBytes = this.links.reduce((sum, l) => sum + (l.usedBytes || 0), 0);
    return {
      links: this.links,
      totalMbps,
      totalUsedBytes,
      history90s: this.history90s,
      history15m: this.history15m,
    };
  }
}

module.exports = { NetworkMonitor };
