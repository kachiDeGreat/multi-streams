const dgram = require("dgram");
const crypto = require("crypto");
const EventEmitter = require("events");

// SRTLA & SRT Wire Constants (100% compatible with BELABOX srtla_rec)
const SRT_TYPE_ACK = 0x8002;
const SRT_TYPE_NAK = 0x8003;

const SRTLA_TYPE_KEEPALIVE = 0x9000;
const SRTLA_TYPE_ACK = 0x9100;
const SRTLA_TYPE_REG1 = 0x9200;
const SRTLA_TYPE_REG2 = 0x9201;
const SRTLA_TYPE_REG3 = 0x9202;
const SRTLA_TYPE_REG_ERR = 0x9210;
const SRTLA_TYPE_REG_NGP = 0x9211;
const SRTLA_TYPE_REG_NAK = 0x9212;
const SRT_TYPE_HANDSHAKE = 0x8000;

const SRTLA_ID_LEN = 256;
const PKT_LOG_SZ = 512;

const CONN_TIMEOUT_MS = 5000;
const ACTIVE_SILENCE_MS = 1000; // Instant failover when a link stops ACKing while another link is alive
const REG_TIMEOUT_MS = 1500;
const IDLE_KEEPALIVE_MS = 1000;
const SILENT_KEEPALIVE_MS = 1500;
const REBIND_FAILED_TICKS = 15;

const WINDOW_MIN = 1;
const WINDOW_DEF = 20;
const WINDOW_MAX = 60;
const WINDOW_MULT = 1000;
const WINDOW_TENTATIVE_DECR = 150; // Soft tentative drop on SRT_NAK (refunded if SRTLA_ACK arrives!)
const WINDOW_CONFIRMED_DECR = 650; // Additional drop if packet truly never gets SRTLA_ACK (>600ms)
const NAK_CONFIRM_MS = 600; // Covers RTT delta + 10-pkt SRTLA_ACK batching on slow-ramping/N-link setups
const LATE_ACK_REFUND_MS = 2000; // Refund even a late-arriving SRTLA_ACK if packet wasn't truly lost
const WINDOW_INCR = 40;

/**
 * Pure Node.js Cross-Platform SRTLA Bonding Sender (Windows, macOS, Linux).
 * Listens for local SRT packets from FFmpeg on 127.0.0.1:<localPort> and bonds
 * them across all connected network adapters (Wi-Fi, LAN, USB, Phone) up to
 * the AWS Cloud Relay's srtla_rec (UDP <remotePort>).
 */
class SrtlaSender extends EventEmitter {
  constructor({ localPort, remoteHost, remotePort }) {
    super();
    this.localPort = localPort;
    this.remoteHost = remoteHost;
    this.remotePort = remotePort;

    this.srtlaId = crypto.randomBytes(SRTLA_ID_LEN);
    this.listenSocket = null;
    this.srtClientInfo = null; // { address, port } of local FFmpeg SRT caller

    // ip -> conn object
    this.conns = new Map();
    this.ipCaps = new Map(); // ip -> max Mbps cap (0/absent = NO CAP)
    this.pendingReg2Conn = null;
    this.pendingRegTimeout = 0;
    this.activeConnections = 0;
    this.hasConnected = false;

    this.housekeepingTimer = null;
    this.lastStatsTime = Date.now();
    this.lastHsKey = null;
    this.lastHsAt = 0;
    this.running = false;
  }

  start(initialIps = []) {
    if (this.running) return;
    this.running = true;
    this.lastStatsTime = Date.now();

    this.listenSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });

    this.listenSocket.on("message", (msg, rinfo) => {
      this.srtClientInfo = { address: rinfo.address, port: rinfo.port };
      this.handleSrtData(msg);
    });

    this.listenSocket.on("error", (err) => {
      this.emit("log", "error", `SRTLA local listener error: ${err.message}`);
    });

    this.listenSocket.bind(this.localPort, "127.0.0.1", () => {
      try {
        this.listenSocket.setRecvBufferSize(4 * 1024 * 1024);
        this.listenSocket.setSendBufferSize(4 * 1024 * 1024);
      } catch {
        // OS may cap socket buffer size — safe to ignore
      }
    });

    this.updateIps(initialIps);

    this.housekeepingTimer = setInterval(() => this.housekeeping(), 1000);
  }

  stop() {
    this.running = false;
    if (this.housekeepingTimer) {
      clearInterval(this.housekeepingTimer);
      this.housekeepingTimer = null;
    }
    for (const conn of this.conns.values()) {
      this.closeConn(conn);
    }
    this.conns.clear();
    if (this.listenSocket) {
      try {
        this.listenSocket.close();
      } catch {
        // ignore
      }
      this.listenSocket = null;
    }
    this.srtClientInfo = null;
    this.pendingReg2Conn = null;
    this.activeConnections = 0;
    this.lastHsKey = null;
    this.lastHsAt = 0;
  }

  /**
   * Dynamically add/remove bound network adapter IPs mid-stream (zero drops, works on Windows/Mac/Linux).
   */
  updateIps(ipList = []) {
    if (!this.running) return;
    const nextSet = new Set(ipList.filter(Boolean));

    // Remove IPs that are no longer active/enabled
    for (const [ip, conn] of this.conns.entries()) {
      if (!nextSet.has(ip)) {
        if (this.pendingReg2Conn === conn) {
          this.pendingReg2Conn = null;
        }
        this.closeConn(conn);
        this.conns.delete(ip);
        this.emit("log", "info", `SRTLA removed link ${ip}`);
      }
    }

    // Add newly connected/enabled IPs
    for (const ip of nextSet) {
      if (!this.conns.has(ip)) {
        this.addConn(ip);
      }
    }
  }

  /**
   * Sets optional per-IP max bandwidth caps in Mbps (0 or null = NO CAP).
   * Safe soft-cap: never drops the stream if all uncapped links fail.
   */
  setLinkCaps(ipCapMap = {}) {
    this.ipCaps.clear();
    const now = Date.now();
    for (const [ip, rawCap] of Object.entries(ipCapMap || {})) {
      const cap = Number(rawCap);
      if (ip && Number.isFinite(cap) && cap > 0) {
        this.ipCaps.set(ip, cap);
      }
    }
    for (const c of this.conns.values()) {
      const nextCap = this.ipCaps.get(c.ip) || 0;
      if (c.capMbps !== nextCap) {
        c.capMbps = nextCap;
        c.lastCapRefillAt = now;
        c.capTokensBytes = nextCap > 0 ? ((nextCap * 1_000_000) / 8) * 0.15 : 0;
      }
    }
  }

  addConn(ip) {
    const conn = {
      ip,
      socket: null,
      bound: false,
      lastRcvd: 0,
      lastSent: 0,
      inFlightPkts: 0,
      window: WINDOW_DEF * WINDOW_MULT,
      pktIdx: 0,
      pktLog: new Int32Array(PKT_LOG_SZ).fill(-1),
      bytesSent: 0, // reset every 1s for accurate delta stats
      intervalBytes: 0, // decayed by /2 every 1s for balanced load distribution
      failedTicks: 0, // consecutive 1s ticks without response (used to rebind fresh UDP port for recharged SIMs)
      lastRealNakAt: 0, // last time a CONFIRMED (un-ACKed) packet loss occurred on this link
      nakPending: new Map(), // sn -> { penalty, at } awaiting SRTLA_ACK to distinguish jitter vs real loss
      nakConfirmed: new Map(), // sn -> { penalty, at } recent confirmed NAKs (refundable if late SRTLA_ACK arrives)
      capMbps: this.ipCaps.get(ip) || 0,
      capTokensBytes: this.ipCaps.get(ip) ? ((this.ipCaps.get(ip) * 1_000_000) / 8) * 0.15 : 0,
      lastCapRefillAt: Date.now(),
    };

    this.conns.set(ip, conn);
    this.openConnSocket(conn);
    this.emit("log", "info", `SRTLA added link ${ip}`);
  }

  openConnSocket(conn) {
    if (conn.socket) {
      try {
        conn.socket.close();
      } catch {
        // ignore
      }
      conn.socket = null;
      conn.bound = false;
    }

    const sock = dgram.createSocket("udp4");
    conn.socket = sock;

    sock.on("message", (msg) => {
      this.handleSrtlaData(conn, msg);
    });

    sock.on("error", () => {
      conn.lastRcvd = 0;
      conn.bound = false;
    });

    sock.bind({ address: conn.ip, port: 0 }, () => {
      conn.bound = true;
      try {
        sock.setSendBufferSize(4 * 1024 * 1024);
        sock.setRecvBufferSize(4 * 1024 * 1024);
      } catch {
        // ignore
      }
      // Immediately initiate registration handshake
      this.sendReg2(conn);
    });
  }

  closeConn(conn) {
    conn.bound = false;
    if (conn.socket) {
      try {
        conn.socket.close();
      } catch {
        // ignore
      }
      conn.socket = null;
    }
  }

  sendRaw(conn, buf) {
    if (!conn.socket || !conn.bound) return false;
    try {
      conn.socket.send(buf, this.remotePort, this.remoteHost, (err) => {
        if (err) {
          conn.lastRcvd = 0;
        }
      });
      return true;
    } catch {
      conn.lastRcvd = 0;
      return false;
    }
  }

  sendReg1(conn) {
    const buf = Buffer.allocUnsafe(2 + SRTLA_ID_LEN);
    buf.writeUInt16BE(SRTLA_TYPE_REG1, 0);
    this.srtlaId.copy(buf, 2);
    return this.sendRaw(conn, buf);
  }

  sendReg2(conn) {
    const buf = Buffer.allocUnsafe(2 + SRTLA_ID_LEN);
    buf.writeUInt16BE(SRTLA_TYPE_REG2, 0);
    this.srtlaId.copy(buf, 2);
    return this.sendRaw(conn, buf);
  }

  sendKeepalive(conn) {
    const buf = Buffer.allocUnsafe(2);
    buf.writeUInt16BE(SRTLA_TYPE_KEEPALIVE, 0);
    this.sendRaw(conn, buf);
  }

  isTimedOut(conn, now) {
    return conn.lastRcvd === 0 || now - conn.lastRcvd > CONN_TIMEOUT_MS;
  }

  /**
   * Returns list of local adapter IPs that are currently registered and receiving ACKs from AWS.
   */
  getHealthyIps() {
    const now = Date.now();
    const out = [];
    for (const c of this.conns.values()) {
      if (c.bound && !this.isTimedOut(c, now)) {
        out.push(c.ip);
      }
    }
    return out;
  }

  /**
   * True congestion-aware bonding scheduler (matching BELABOX SRTLA / StreamVies):
   * - Splits traffic cleanly across all healthy links proportionally to live capacity.
   * - Instantly diverts 100% of traffic away from any silently-stalled link (>1s without
   *   ACKs while packets are in flight) as long as another link is actively responding,
   *   finishing failover well inside the 3s SRT ARQ buffer with zero stream chopping!
   */
  selectConn() {
    const now = Date.now();
    let hasResponsivePeer = false;
    for (const c of this.conns.values()) {
      if (c.bound && !this.isTimedOut(c, now) && now - c.lastRcvd <= ACTIVE_SILENCE_MS) {
        hasResponsivePeer = true;
        break;
      }
    }

    let best = null;
    let maxScore = -1;
    let bestCappedFallback = null;
    let maxFallbackScore = -1;

    for (const c of this.conns.values()) {
      if (!c.bound || this.isTimedOut(c, now)) continue;
      // Fast silent-failure bypass: AWS sends SRT_ACK/keepalives continuously to every
      // alive link (<50ms). If a link has gone silent for >1s while another link is actively
      // responding, bypass it completely (even if the surviving link has a user speed cap!).
      if (hasResponsivePeer && now - c.lastRcvd > ACTIVE_SILENCE_MS) {
        continue;
      }

      // Smooth token-bucket refill for links with a user-chosen Mbps CAP (zero overhead when NO CAP)
      let capExhausted = false;
      if (c.capMbps > 0) {
        const capBps = (c.capMbps * 1_000_000) / 8;
        const dtCap = Math.max(0, (now - (c.lastCapRefillAt || now)) / 1000);
        c.lastCapRefillAt = now;
        c.capTokensBytes = Math.min(capBps * 0.25, (c.capTokensBytes || 0) + capBps * dtCap);
        if (c.capTokensBytes < 1316) {
          capExhausted = true;
        }
      }

      const win = Math.max(c.window, WINDOW_MIN * WINDOW_MULT);
      // Congestion-aware proportional sharing: two healthy links split traffic cleanly,
      // while a lossy link backs off immediately until NAKs stop.
      const effectiveLoad = c.inFlightPkts + (c.intervalBytes / 1316) * 0.35 + 1;
      const score = win / effectiveLoad;

      if (capExhausted) {
        if (score > maxFallbackScore) {
          maxFallbackScore = score;
          bestCappedFallback = c;
        }
      } else if (score > maxScore) {
        maxScore = score;
        best = c;
      }
    }

    // Safety override: if all uncapped links are offline/absent, fall back to a capped healthy link
    // rather than stalling the live broadcast to 0 Mbps!
    const chosen = best || bestCappedFallback;
    if (chosen) {
      chosen.lastSent = now;
    }
    return chosen;
  }

  regPkt(conn, sn) {
    conn.pktLog[conn.pktIdx] = sn;
    conn.pktIdx = (conn.pktIdx + 1) % PKT_LOG_SZ;
    conn.inFlightPkts++;
  }

  handleSrtData(msg) {
    const conn = this.selectConn();
    if (!conn) return;

    // Deduplicate premature 250ms SRT handshake retransmissions over high-RTT international links
    // (e.g. Nigeria -> Europe ~220-350ms RTT). Note: bytes 8..11 contain a changing microsecond
    // timestamp on every retry, so key on Handshake Type (36..39) + SRT Socket ID (40..43) + length!
    // Without this, MediaMTX receives two CONCLUSION handshakes and kills the publisher!
    if (msg.length >= 44 && msg.readUInt16BE(0) === SRT_TYPE_HANDSHAKE) {
      const now = Date.now();
      const hsKey = `${msg.length}:${msg.readUInt32BE(36)}:${msg.readUInt32BE(40)}`;
      if (this.lastHsKey === hsKey && now - this.lastHsAt < 750) {
        return;
      }
      this.lastHsKey = hsKey;
      this.lastHsAt = now;
    }

    // Extract 31-bit SRT sequence number if it's a data packet (top bit = 0)
    let sn = -1;
    if (msg.length >= 4 && (msg[0] & 0x80) === 0) {
      sn = msg.readInt32BE(0);
    }

    if (this.sendRaw(conn, msg)) {
      conn.bytesSent += msg.length;
      conn.intervalBytes += msg.length;
      if (conn.capMbps > 0) {
        conn.capTokensBytes = Math.max(0, (conn.capTokensBytes || 0) - msg.length);
      }
      if (sn >= 0) {
        this.regPkt(conn, sn);
      }
    }
  }

  /**
   * Confirms pending NAKs that were NOT cleared by an SRTLA_ACK within NAK_CONFIRM_MS.
   * This cleanly separates harmless out-of-order jitter between links of differing RTTs
   * (e.g., 5GHz Wi-Fi + 2.4GHz LAN or Starlink + 4G/5G) from REAL packet loss!
   */
  flushConfirmedNaks(c, now) {
    if (c.nakConfirmed && c.nakConfirmed.size > 0) {
      for (const [sn, entry] of c.nakConfirmed.entries()) {
        if (now - entry.at > LATE_ACK_REFUND_MS) {
          c.nakConfirmed.delete(sn);
        }
      }
    }
    if (!c.nakPending || c.nakPending.size === 0) return;
    for (const [sn, entry] of c.nakPending.entries()) {
      if (now - entry.at >= NAK_CONFIRM_MS) {
        c.nakPending.delete(sn);
        c.lastRealNakAt = now;
        c.window = Math.max(c.window - WINDOW_CONFIRMED_DECR, WINDOW_MIN * WINDOW_MULT);
        // Clear sn from pktLog so periodic SRT re-NAKs never double-penalize the same lost packet
        for (let i = 0; i < PKT_LOG_SZ; i++) {
          if (c.pktLog[i] === sn) {
            c.pktLog[i] = -1;
            break;
          }
        }
        c.nakConfirmed.set(sn, { penalty: entry.penalty + WINDOW_CONFIRMED_DECR, at: now });
        if (c.nakConfirmed.size > 128) {
          const oldestKey = c.nakConfirmed.keys().next().value;
          c.nakConfirmed.delete(oldestKey);
        }
      }
    }
  }

  registerNak(sn) {
    const now = Date.now();
    for (const c of this.conns.values()) {
      this.flushConfirmedNaks(c, now);
      if (c.nakPending.has(sn) || c.nakConfirmed.has(sn)) return;
      for (let step = 1; step < PKT_LOG_SZ; step++) {
        const idx = (c.pktIdx - step + PKT_LOG_SZ) % PKT_LOG_SZ;
        if (c.pktLog[idx] === sn) {
          // Soft tentative penalty — do NOT wipe pktLog yet; if SRTLA_ACK arrives on this
          // link within NAK_CONFIRM_MS, this was merely an out-of-order packet and we refund it!
          c.window = Math.max(c.window - WINDOW_TENTATIVE_DECR, WINDOW_MIN * WINDOW_MULT);
          c.nakPending.set(sn, { penalty: WINDOW_TENTATIVE_DECR, at: now });
          if (c.nakPending.size > 128) {
            const oldestKey = c.nakPending.keys().next().value;
            c.nakPending.delete(oldestKey);
          }
          return;
        }
      }
    }
  }

  registerSrtlaAck(ackConn, ack) {
    const now = Date.now();
    // srtla_rec ALWAYS sends SRTLA_TYPE_ACK back on the exact link that delivered the packet!
    // Reward ackConn directly (even if SRT_ACK already arrived earlier) and
    // immediately refund any false out-of-order SRT_NAK (even if the 10-pkt batch arrived late)!
    if (ackConn) {
      let matched = false;
      for (let step = 1; step < PKT_LOG_SZ; step++) {
        const idx = (ackConn.pktIdx - step + PKT_LOG_SZ) % PKT_LOG_SZ;
        if (ackConn.pktLog[idx] === ack) {
          matched = true;
          if (ackConn.inFlightPkts > 0) ackConn.inFlightPkts--;
          ackConn.pktLog[idx] = -1;
          break;
        }
      }
      // Refund tentative or late-confirmed false out-of-order NAK penalty!
      const pending = ackConn.nakPending.get(ack);
      if (pending) {
        ackConn.nakPending.delete(ack);
        ackConn.window = Math.min(ackConn.window + pending.penalty, WINDOW_MAX * WINDOW_MULT);
      } else {
        const confirmed = ackConn.nakConfirmed.get(ack);
        if (confirmed) {
          ackConn.nakConfirmed.delete(ack);
          ackConn.window = Math.min(ackConn.window + confirmed.penalty, WINDOW_MAX * WINDOW_MULT);
          if (ackConn.nakConfirmed.size === 0) {
            ackConn.lastRealNakAt = 0;
          }
        }
      }
      const stepUp = ackConn.window < WINDOW_DEF * WINDOW_MULT ? 200 : WINDOW_INCR;
      ackConn.window = Math.min(ackConn.window + stepUp, WINDOW_MAX * WINDOW_MULT);
      if (!matched) {
        for (const c of this.conns.values()) {
          if (c === ackConn) continue;
          const otherPending = c.nakPending.get(ack);
          if (otherPending) {
            c.nakPending.delete(ack);
            c.window = Math.min(c.window + otherPending.penalty, WINDOW_MAX * WINDOW_MULT);
          } else {
            const otherConf = c.nakConfirmed.get(ack);
            if (otherConf) {
              c.nakConfirmed.delete(ack);
              c.window = Math.min(c.window + otherConf.penalty, WINDOW_MAX * WINDOW_MULT);
            }
          }
        }
      }
    }
    for (const c of this.conns.values()) {
      if (c !== ackConn && c.lastRcvd !== 0 && now - c.lastRcvd <= ACTIVE_SILENCE_MS) {
        c.window = Math.min(c.window + 1, WINDOW_MAX * WINDOW_MULT);
      }
    }
  }

  registerSrtAck(ack) {
    for (const c of this.conns.values()) {
      let count = 0;
      for (let i = 0; i < PKT_LOG_SZ; i++) {
        if (c.pktLog[i] >= 0 && c.pktLog[i] >= ack) {
          count++;
        }
      }
      c.inFlightPkts = count;
    }
  }

  handleSrtlaData(conn, buf) {
    if (buf.length < 2) return;
    const now = Date.now();
    const packetType = buf.readUInt16BE(0);

    if (packetType === SRTLA_TYPE_REG_NGP) {
      if (
        this.activeConnections === 0 &&
        this.pendingReg2Conn === null &&
        now > this.pendingRegTimeout
      ) {
        if (this.sendReg1(conn)) {
          this.pendingReg2Conn = conn;
          this.pendingRegTimeout = now + REG_TIMEOUT_MS;
        }
      }
      return;
    }

    if (packetType === SRTLA_TYPE_REG2) {
      if (this.pendingReg2Conn === conn && buf.length >= 2 + SRTLA_ID_LEN) {
        const receivedId = buf.subarray(2, 2 + SRTLA_ID_LEN);
        if (!receivedId.subarray(0, SRTLA_ID_LEN / 2).equals(this.srtlaId.subarray(0, SRTLA_ID_LEN / 2))) {
          return;
        }
        receivedId.copy(this.srtlaId);
        // Broadcast REG2 to every link in the bonding group
        for (const c of this.conns.values()) {
          this.sendReg2(c);
        }
        this.pendingReg2Conn = null;
        this.pendingRegTimeout = now + REG_TIMEOUT_MS;
      }
      return;
    }

    if (
      packetType === SRTLA_TYPE_REG_ERR ||
      packetType === SRTLA_TYPE_REG_NAK
    ) {
      // Never mark a rejected link as healthy and NEVER forward SRTLA errors into local FFmpeg libsrt!
      return;
    }

    conn.lastRcvd = now;
    conn.failedTicks = 0;

    if (packetType === SRT_TYPE_ACK && buf.length >= 20) {
      const lastAck = buf.readUInt32BE(16);
      this.registerSrtAck(lastAck);
    } else if (packetType === SRT_TYPE_NAK) {
      for (let off = 16; off + 4 <= buf.length; off += 4) {
        const raw = buf.readUInt32BE(off);
        if ((raw & 0x80000000) !== 0 && off + 8 <= buf.length) {
          const first = raw & 0x7fffffff;
          const last = buf.readUInt32BE(off + 4) & 0x7fffffff;
          for (let lost = first; lost <= last && lost - first < 64; lost++) {
            this.registerNak(lost);
          }
          off += 4;
        } else {
          this.registerNak(raw & 0x7fffffff);
        }
      }
    } else if (packetType === SRTLA_TYPE_ACK) {
      for (let off = 4; off + 4 <= buf.length; off += 4) {
        this.registerSrtlaAck(conn, buf.readUInt32BE(off));
      }
      return;
    } else if (packetType === SRTLA_TYPE_KEEPALIVE) {
      return;
    } else if (packetType === SRTLA_TYPE_REG3) {
      const wasFirstConnect = !this.hasConnected;
      this.hasConnected = true;
      conn.failedTicks = 0;
      conn.inFlightPkts = 0;
      conn.pktLog.fill(-1);
      conn.nakPending.clear();
      conn.nakConfirmed.clear();
      conn.lastRealNakAt = 0;

      // Slow-start when joining an already-active broadcast: start gently at WINDOW_MIN
      // and match current peers' intervalBytes so a newly connected Wi-Fi/USB link NEVER
      // steals a sudden burst off the working LAN link and drops the stream!
      // On initial startup (first link), start at full WINDOW_DEF for instant connect.
      const otherHealthy = Array.from(this.conns.values()).filter(
        (c) => c !== conn && c.bound && !this.isTimedOut(c, now)
      );
      if (otherHealthy.length > 0) {
        conn.window = WINDOW_MIN * WINDOW_MULT;
        const avgBytes = Math.floor(
          otherHealthy.reduce((s, c) => s + (c.intervalBytes || 0), 0) / otherHealthy.length
        );
        conn.intervalBytes = avgBytes;
      } else {
        conn.window = WINDOW_DEF * WINDOW_MULT;
        conn.intervalBytes = 0;
      }

      this.activeConnections = otherHealthy.length + 1;
      this.emit("log", "info", `SRTLA link established: ${conn.ip}`);
      if (wasFirstConnect) {
        this.emit("connected", conn.ip);
      }
      return;
    } else if ((packetType & 0xf000) === 0x9000) {
      // Never leak any SRTLA-layer (0x9xxx) control packet into local FFmpeg libsrt
      return;
    }

    // Forward SRT control/data packet back to local FFmpeg SRT caller
    if (this.listenSocket && this.srtClientInfo) {
      this.listenSocket.send(
        buf,
        this.srtClientInfo.port,
        this.srtClientInfo.address,
        () => {}
      );
    }
  }

  housekeeping() {
    if (!this.running) return;
    const now = Date.now();
    const dtSec = Math.max(0.25, (now - this.lastStatsTime) / 1000);
    this.lastStatsTime = now;

    this.activeConnections = 0;
    if (this.pendingReg2Conn && now > this.pendingRegTimeout) {
      this.pendingReg2Conn = null;
    }

    const perIpBytes = {};
    const perIpMbps = {};
    const healthyIps = [];
    let totalMbps = 0;

    for (const c of this.conns.values()) {
      const b = c.bytesSent;
      c.bytesSent = 0;
      const mbps = Number(((b * 8) / (dtSec * 1_000_000)).toFixed(2));
      perIpBytes[c.ip] = b;
      perIpMbps[c.ip] = mbps;
      totalMbps += mbps;

      if (!c.bound) {
        this.openConnSocket(c);
        continue;
      }

      if (this.isTimedOut(c, now)) {
        if (c.lastRcvd > 0) {
          c.lastRcvd = 0;
          c.lastSent = 0;
          c.window = WINDOW_MIN * WINDOW_MULT;
          c.inFlightPkts = 0;
          c.intervalBytes = 0;
          c.pktLog.fill(-1);
          c.nakPending.clear();
          c.nakConfirmed.clear();
          this.emit("log", "warn", `SRTLA link lost connectivity: ${c.ip}`);
        }
        c.failedTicks = (c.failedTicks || 0) + 1;

        // Every 15s of no response, reopen UDP socket on a fresh port to escape stale
        // carrier NAT / captive-portal sessions (e.g., after recharging mobile data!)
        if (c.failedTicks > 0 && c.failedTicks % REBIND_FAILED_TICKS === 0) {
          this.openConnSocket(c);
          continue;
        }

        // Throttle REG2 retries (every 2s) so a no-data link doesn't spam registrations
        if (this.pendingReg2Conn === null) {
          if (c.failedTicks <= 2 || c.failedTicks % 2 === 0) {
            this.sendReg2(c);
          }
        } else if (this.pendingReg2Conn === c) {
          this.sendReg1(c);
        }
        continue;
      }

      c.failedTicks = 0;
      healthyIps.push(c.ip);
      this.activeConnections++;
      c.intervalBytes = Math.floor(c.intervalBytes / 2);
      this.flushConfirmedNaks(c, now);

      // Smoothly recover healthy links that have had zero CONFIRMED packet loss for >= 2s
      // AND are actively receiving responses from AWS (never inflate a silently-stalled link!)
      if (
        now - c.lastRcvd <= ACTIVE_SILENCE_MS &&
        now - (c.lastRealNakAt || 0) > 2000 &&
        c.window < WINDOW_MAX * WINDOW_MULT
      ) {
        c.window = Math.min(WINDOW_MAX * WINDOW_MULT, c.window + 5000);
      }

      // Send keepalive if idle OR if we haven't heard back from AWS in >1.5s (fast probe / recovery)
      if (
        now - c.lastSent > IDLE_KEEPALIVE_MS ||
        now - c.lastRcvd > SILENT_KEEPALIVE_MS ||
        (c.inFlightPkts >= 4 && now - c.lastRcvd > ACTIVE_SILENCE_MS)
      ) {
        this.sendKeepalive(c);
      }
    }

    this.emit("stats", {
      perIpBytes,
      perIpMbps,
      healthyIps,
      totalMbps: Number(totalMbps.toFixed(2)),
    });
  }
}

module.exports = { SrtlaSender };
