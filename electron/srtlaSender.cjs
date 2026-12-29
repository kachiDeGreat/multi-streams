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
const SRTLA_TYPE_REG_NGP = 0x9211;

const SRTLA_ID_LEN = 256;
const PKT_LOG_SZ = 256;

const CONN_TIMEOUT_MS = 4000;
const REG_TIMEOUT_MS = 4000;
const IDLE_KEEPALIVE_MS = 1000;

const WINDOW_MIN = 1;
const WINDOW_DEF = 20;
const WINDOW_MAX = 60;
const WINDOW_MULT = 1000;
const WINDOW_DECR = 100;
const WINDOW_INCR = 30;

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
    this.pendingReg2Conn = null;
    this.pendingRegTimeout = 0;
    this.activeConnections = 0;
    this.hasConnected = false;

    this.housekeepingTimer = null;
    this.lastStatsTime = Date.now();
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
   * Balanced proportional bonding scheduler:
   * Distributes SRT packets across all healthy links weighted by live window
   * while penalizing recent bytes sent and in-flight packets so every healthy
   * link shares the stream actively and fails over instantly if one drops.
   */
  selectConn() {
    const now = Date.now();
    let best = null;
    let maxScore = -1;

    for (const c of this.conns.values()) {
      if (!c.bound || this.isTimedOut(c, now)) continue;
      const rawW = Math.max(c.window, WINDOW_MIN * WINDOW_MULT);
      const weight = 10000 + rawW * 0.25;
      const load = c.intervalBytes + c.inFlightPkts * 2048;
      const score = weight / (load + 1500);
      if (score > maxScore) {
        maxScore = score;
        best = c;
      }
    }

    if (best) {
      best.lastSent = now;
    }
    return best;
  }

  regPkt(conn, sn) {
    conn.pktLog[conn.pktIdx] = sn;
    conn.pktIdx = (conn.pktIdx + 1) % PKT_LOG_SZ;
    conn.inFlightPkts++;
  }

  handleSrtData(msg) {
    const conn = this.selectConn();
    if (!conn) return;

    // Extract 31-bit SRT sequence number if it's a data packet (top bit = 0)
    let sn = -1;
    if (msg.length >= 4 && (msg[0] & 0x80) === 0) {
      sn = msg.readInt32BE(0);
    }

    if (this.sendRaw(conn, msg)) {
      conn.bytesSent += msg.length;
      conn.intervalBytes += msg.length;
      if (sn >= 0) {
        this.regPkt(conn, sn);
      }
    }
  }

  registerNak(sn) {
    for (const c of this.conns.values()) {
      for (let step = 1; step < PKT_LOG_SZ; step++) {
        const idx = (c.pktIdx - step + PKT_LOG_SZ) % PKT_LOG_SZ;
        if (c.pktLog[idx] === sn) {
          c.pktLog[idx] = -1;
          c.window = Math.max(c.window - WINDOW_DECR, WINDOW_MIN * WINDOW_MULT);
          return;
        }
      }
    }
  }

  registerSrtlaAck(ack) {
    let found = false;
    for (const c of this.conns.values()) {
      if (!found) {
        for (let step = 1; step < PKT_LOG_SZ; step++) {
          const idx = (c.pktIdx - step + PKT_LOG_SZ) % PKT_LOG_SZ;
          if (c.pktLog[idx] === ack) {
            found = true;
            if (c.inFlightPkts > 0) c.inFlightPkts--;
            c.pktLog[idx] = -1;
            if (c.inFlightPkts * WINDOW_MULT > c.window) {
              c.window += WINDOW_INCR - 1;
            }
            break;
          }
        }
      }
      if (c.lastRcvd !== 0) {
        c.window = Math.min(c.window + 1, WINDOW_MAX * WINDOW_MULT);
      }
    }
  }

  registerSrtAck(ack) {
    for (const c of this.conns.values()) {
      let count = 0;
      for (let i = 0; i < PKT_LOG_SZ; i++) {
        if (c.pktLog[i] >= 0) {
          if (c.pktLog[i] < ack) {
            c.pktLog[i] = -1;
          } else {
            count++;
          }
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

    conn.lastRcvd = now;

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
        this.registerSrtlaAck(buf.readUInt32BE(off));
      }
      return;
    } else if (packetType === SRTLA_TYPE_KEEPALIVE) {
      return;
    } else if (packetType === SRTLA_TYPE_REG3) {
      this.hasConnected = true;
      this.activeConnections++;
      this.emit("log", "info", `SRTLA link established: ${conn.ip}`);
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
        }
        if (this.pendingReg2Conn === null) {
          this.sendReg2(c);
        } else if (this.pendingReg2Conn === c) {
          this.sendReg1(c);
        }
        continue;
      }

      this.activeConnections++;
      c.intervalBytes = Math.floor(c.intervalBytes / 2);

      if (now - c.lastSent > IDLE_KEEPALIVE_MS) {
        this.sendKeepalive(c);
      }
    }

    this.emit("stats", {
      perIpBytes,
      perIpMbps,
      totalMbps: Number(totalMbps.toFixed(2)),
    });
  }
}

module.exports = { SrtlaSender };
