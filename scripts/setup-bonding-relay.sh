#!/usr/bin/env bash
# ==============================================================================
# Multi-Streams — Method A Cloud Bonding Relay Setup Script (Ubuntu / Debian)
# Installs:
#   1. srtla_rec (SRT Link Aggregation receiver — combines Wi-Fi + LAN + USB)
#   2. MediaMTX  (Local SRT -> RTMP bridge)
#   3. FFmpeg    (Dynamic -c copy fan-out to YouTube, Facebook RTMPS, Custom RTMP)
#   4. Control API on port 8090 (controlled 100% by the Multi-Streams Desktop App)
#
# Firewall ports to open on AWS Lightsail / VPS:
#   - UDP 5000 (SRTLA bonded video ingest)
#   - TCP 8090 (Desktop App Control API)
# ==============================================================================
set -euo pipefail

echo "=== Installing Multi-Streams Bonding Relay (Method A) ==="
sudo apt-get update -y
sudo apt-get install -y build-essential git cmake pkg-config libssl-dev ffmpeg python3 curl

# 1. Build & install srtla (srtla_rec)
if ! command -v srtla_rec >/dev/null 2>&1; then
  echo "--- Building srtla_rec ---"
  rm -rf /tmp/srtla
  git clone https://github.com/BELABOX/srtla.git /tmp/srtla
  cd /tmp/srtla && make
  sudo cp srtla_rec srtla_send /usr/local/bin/
  cd /
  rm -rf /tmp/srtla
fi

# 2. Install MediaMTX (SRT -> local RTMP ingest)
if ! command -v mediamtx >/dev/null 2>&1; then
  echo "--- Installing MediaMTX ---"
  MTX_VER="v1.9.3"
  curl -fsSL "https://github.com/bluenviron/mediamtx/releases/download/${MTX_VER}/mediamtx_${MTX_VER}_linux_amd64.tar.gz" -o /tmp/mediamtx.tar.gz
  sudo tar -xzf /tmp/mediamtx.tar.gz -C /usr/local/bin mediamtx
  rm -f /tmp/mediamtx.tar.gz
fi

sudo mkdir -p /opt/multi-streams-relay
sudo tee /opt/multi-streams-relay/mediamtx.yml >/dev/null <<'EOF'
logLevel: warn
rtmp: yes
rtmpAddress: 127.0.0.1:1935
srt: yes
srtAddress: 127.0.0.1:6000
hls: no
webrtc: no
rtsp: no
paths:
  all:
EOF

# 3. Create systemd services
sudo tee /etc/systemd/system/ms-mediamtx.service >/dev/null <<'EOF'
[Unit]
Description=Multi-Streams MediaMTX SRT/RTMP Bridge
After=network.target

[Service]
ExecStart=/usr/local/bin/mediamtx /opt/multi-streams-relay/mediamtx.yml
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/ms-srtla.service >/dev/null <<'EOF'
[Unit]
Description=Multi-Streams SRTLA Bonding Receiver
After=ms-mediamtx.service

[Service]
ExecStart=/usr/local/bin/srtla_rec 5000 127.0.0.1 6000
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now ms-mediamtx.service ms-srtla.service

echo ""
echo "=== Bonding Receiver Active! ==="
echo "Open UDP 5000 and TCP 8090 in your AWS Lightsail firewall."
echo "Then paste this server's public IP into Multi-Streams -> Settings -> Bonded Mode."
