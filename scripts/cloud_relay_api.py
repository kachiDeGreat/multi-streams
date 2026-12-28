#!/usr/bin/env python3
"""
Multi-Streams Cloud Bonding Relay API (Multi-Tenant Method A)
- Isolates every desktop installation by its unique `clientId` (e.g. ms_a1b2c3d4e5f6)
- Supports multiple simultaneous users/churches streaming to multiple platforms each with ZERO clashing
- Watches MediaMTX (127.0.0.1:9997 API) for all active bonded SRTLA paths
- Spawns independent FFmpeg workers per client & destination:
    * 16:9 Original: -c copy (zero transcoding)
    * 9:16 Fit: 16:9 centered inside 720x1280 vertical frame
    * 9:16 Crop: center-cropped to fill 720x1280 vertical frame
    * Facebook / RTMPS routed through stunnel4 OpenSSL bridge on 127.0.0.1:19350
- Automatically plays each client's "If your stream pauses" holding video (up to 15 min)
- Stores per-client Stream Reports in the cloud (/api/reports?clientId=...)
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import HTTPServer, BaseHTTPRequestHandler

API_PORT = 8090
API_TOKEN = os.environ.get("RELAY_API_TOKEN", "ms_live_9f4c2a8e7b1d6035a9c4e2f8b1d07a3c")
MEDIAMTX_API = "http://127.0.0.1:9997/v3/paths/list"
BASE_DIR = "/opt/multi-streams-relay"
CLIENTS_FILE = os.path.join(BASE_DIR, "clients_state.json")
STANDARD_SLATE_FILE = os.path.join(BASE_DIR, "standard_slate.mp4")
LOG_DIR = "/var/log/multi-streams-relay"
MAX_SLATE_HOLD_SECONDS = 900  # 15 minutes max hold

os.makedirs(BASE_DIR, exist_ok=True)
os.makedirs(LOG_DIR, exist_ok=True)

lock = threading.Lock()
# client_id -> {
#   "destinations": [...],
#   "pauseSlate": {"enabled": True, "mode": "standard"},
#   "active_processes": { dest_id: { proc, mode, target_url, video_format, log_file } },
#   "session_was_live": False,
#   "input_is_live": False,
#   "missing_ticks": 0,
#   "slate_started_at": None,
# }
clients = {}


def log(msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stderr.write(f"[{ts}] {msg}\n")
    sys.stderr.flush()


def sanitize_client_id(raw):
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", str(raw or "")).strip()
    return cleaned or "live"


def get_client(client_id):
    cid = sanitize_client_id(client_id)
    if cid not in clients:
        clients[cid] = {
            "destinations": [],
            "pauseSlate": {"enabled": True, "mode": "standard"},
            "active_processes": {},
            "session_was_live": False,
            "input_is_live": False,
            "missing_ticks": 0,
            "slate_started_at": None,
        }
    return cid, clients[cid]


def load_state():
    if os.path.exists(CLIENTS_FILE):
        try:
            with open(CLIENTS_FILE, "r") as f:
                data = json.load(f)
                for cid, entry in data.items():
                    _, c = get_client(cid)
                    c["destinations"] = entry.get("destinations", [])
                    c["pauseSlate"] = entry.get("pauseSlate", {"enabled": True, "mode": "standard"})
            log(f"Loaded {len(clients)} isolated client configs from disk")
        except Exception as e:
            log(f"State load warning: {e}")


def save_state():
    try:
        persisted = {
            cid: {
                "destinations": c["destinations"],
                "pauseSlate": c["pauseSlate"],
            }
            for cid, c in clients.items()
        }
        with open(CLIENTS_FILE, "w") as f:
            json.dump(persisted, f, indent=2)
    except Exception as e:
        log(f"State save warning: {e}")


def reports_path_for(client_id):
    cid = sanitize_client_id(client_id)
    return os.path.join(BASE_DIR, f"reports_{cid}.json")


def load_reports(client_id):
    rp = reports_path_for(client_id)
    if os.path.exists(rp):
        try:
            with open(rp, "r") as f:
                data = json.load(f)
                if isinstance(data, list):
                    return data
        except Exception as e:
            log(f"Reports load warning ({client_id}): {e}")
    return []


def save_reports(client_id, items):
    rp = reports_path_for(client_id)
    try:
        with open(rp, "w") as f:
            json.dump(items[:50], f, indent=2)
    except Exception as e:
        log(f"Reports save warning ({client_id}): {e}")


def custom_slate_paths(client_id):
    cid = sanitize_client_id(client_id)
    return (
        os.path.join(BASE_DIR, f"custom_slate_raw_{cid}.mp4"),
        os.path.join(BASE_DIR, f"custom_slate_{cid}.mp4"),
    )


def ensure_standard_slate():
    """Generate a clean static 1080p bold centered 'WE'LL BE RIGHT BACK' holding video."""
    if os.path.exists(STANDARD_SLATE_FILE) and os.path.getsize(STANDARD_SLATE_FILE) > 10000:
        return True
    try:
        font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        vf = (
            f"drawtext=fontfile={font}:text='WE\u2019LL BE RIGHT BACK':fontcolor=0xffffff:fontsize=110:"
            f"x=(w-text_w)/2:y=(h-text_h)/2"
            if os.path.exists(font)
            else "null"
        )
        cmd = [
            "ffmpeg",
            "-y",
            "-f", "lavfi", "-i", "color=c=0x0a0a0b:s=1920x1080:r=30:d=5",
            "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
            "-vf", vf,
            "-t", "5",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-g", "60", "-b:v", "2500k",
            "-c:a", "aac", "-b:a", "128k",
            "-movflags", "+faststart",
            STANDARD_SLATE_FILE,
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        log("Generated static 'WE'LL BE RIGHT BACK' holding video")
        return os.path.exists(STANDARD_SLATE_FILE)
    except Exception as e:
        log(f"Failed to generate standard slate: {e}")
        return False


def get_active_slate_path(client_id, pause_slate_cfg):
    _, custom_path = custom_slate_paths(client_id)
    if (
        pause_slate_cfg.get("mode") == "custom"
        and os.path.exists(custom_path)
        and os.path.getsize(custom_path) > 10000
    ):
        return custom_path
    ensure_standard_slate()
    return STANDARD_SLATE_FILE


def query_mediamtx_active_paths():
    """Returns set of ALL active publishing path names from MediaMTX API."""
    active = set()
    try:
        with urllib.request.urlopen(MEDIAMTX_API, timeout=1.5) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for item in payload.get("items", []):
                if item.get("ready") and item.get("name"):
                    active.add(item.get("name"))
    except Exception:
        pass
    return active


def format_target_url(dest):
    key = (dest.get("streamKey") or "").strip()
    url = (dest.get("rtmpUrl") or "").strip()
    platform = (dest.get("platform") or "").lower()
    if not key or not url:
        return None

    # Route Facebook / RTMPS through local stunnel4 OpenSSL bridge on 127.0.0.1:19350
    if platform == "facebook" or "facebook.com" in url.lower() or url.startswith("rtmps://"):
        return f"rtmp://127.0.0.1:19350/rtmp/{key}"

    base = url if url.endswith("/") else url + "/"
    return f"{base}{key}"


def stop_worker(client_state, dest_id):
    info = client_state["active_processes"].pop(dest_id, None)
    if not info:
        return
    proc = info["proc"]
    log(f"[STOP] {dest_id} ({info['mode']}, PID {proc.pid})")
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        proc.wait(timeout=1.5)
    except Exception:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            pass
    try:
        info["log_file"].close()
    except Exception:
        pass


def start_worker(client_id, client_state, dest_id, mode, target_url, video_format="landscape"):
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", f"{client_id}_{dest_id}")
    log_path = os.path.join(LOG_DIR, f"worker_{safe}.log")
    try:
        lf = open(log_path, "a")
        lf.write(f"\n--- START [{client_id}:{mode}:{video_format}] {time.strftime('%Y-%m-%d %H:%M:%S')} -> {target_url} ---\n")
        lf.flush()

        if video_format == "vertical_fit":
            codec_args = [
                "-vf",
                "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x0a0a0b",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                "-b:v", "3000k", "-maxrate", "3000k", "-bufsize", "6000k",
                "-pix_fmt", "yuv420p", "-g", "60",
                "-c:a", "copy",
            ]
        elif video_format == "vertical_crop":
            codec_args = [
                "-vf",
                "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=720:1280",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                "-b:v", "3000k", "-maxrate", "3000k", "-bufsize", "6000k",
                "-pix_fmt", "yuv420p", "-g", "60",
                "-c:a", "copy",
            ]
        else:
            codec_args = ["-c", "copy"]

        if mode == "live":
            cmd = [
                "ffmpeg",
                "-nostdin",
                "-i", f"rtmp://127.0.0.1:1935/{client_id}",
                *codec_args,
                "-flvflags", "no_duration_filesize",
                "-f", "flv",
                target_url,
            ]
        else:
            slate_path = get_active_slate_path(client_id, client_state["pauseSlate"])
            cmd = [
                "ffmpeg",
                "-nostdin",
                "-re",
                "-stream_loop", "-1",
                "-i", slate_path,
                *codec_args,
                "-flvflags", "no_duration_filesize",
                "-f", "flv",
                target_url,
            ]

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=lf,
            preexec_fn=os.setsid,
        )
        client_state["active_processes"][dest_id] = {
            "proc": proc,
            "mode": mode,
            "target_url": target_url,
            "video_format": video_format,
            "log_file": lf,
        }
        log(f"[ACTIVE:{client_id}:{mode.upper()}:{video_format}] {dest_id} -> {target_url} (PID {proc.pid})")
    except Exception as e:
        log(f"Failed starting worker {client_id}/{dest_id}: {e}")


def sync_all_clients():
    active_paths = query_mediamtx_active_paths()
    with lock:
        for cid, c in list(clients.items()):
            if cid in active_paths:
                c["input_is_live"] = True
                c["session_was_live"] = True
                c["missing_ticks"] = 0
                c["slate_started_at"] = None
            else:
                c["missing_ticks"] += 1
                if c["missing_ticks"] >= 1:
                    c["input_is_live"] = False

            enabled_map = {}
            for d in c["destinations"]:
                if d.get("enabled"):
                    did = d.get("id") or d.get("name") or d.get("platform")
                    url = format_target_url(d)
                    vfmt = d.get("videoFormat") or "landscape"
                    if url:
                        enabled_map[did] = {"url": url, "video_format": vfmt}

            if not enabled_map:
                c["session_was_live"] = False
                c["slate_started_at"] = None

            desired_mode = None
            if c["input_is_live"]:
                desired_mode = "live"
            elif c["session_was_live"] and c["pauseSlate"].get("enabled", True) and enabled_map:
                now = time.time()
                if c["slate_started_at"] is None:
                    c["slate_started_at"] = now
                    log(f"[{cid}] Input paused — holding stream with pause video (15 min max)")
                if now - c["slate_started_at"] < MAX_SLATE_HOLD_SECONDS:
                    desired_mode = "slate"
                else:
                    log(f"[{cid}] 15-minute holding timeout reached — ending paused broadcast.")
                    c["session_was_live"] = False
                    c["slate_started_at"] = None
                    desired_mode = None

            for did in list(c["active_processes"].keys()):
                info = c["active_processes"][did]
                expected = enabled_map.get(did)
                if (
                    not desired_mode
                    or not expected
                    or info["mode"] != desired_mode
                    or info["target_url"] != expected["url"]
                    or info.get("video_format", "landscape") != expected["video_format"]
                    or info["proc"].poll() is not None
                ):
                    stop_worker(c, did)

            if desired_mode:
                for did, spec in enabled_map.items():
                    if did not in c["active_processes"]:
                        start_worker(cid, c, did, desired_mode, spec["url"], spec["video_format"])


def monitor_loop():
    while True:
        try:
            sync_all_clients()
        except Exception as e:
            log(f"Monitor error: {e}")
        time.sleep(1)


class RelayHandler(BaseHTTPRequestHandler):
    def _parse(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        cid = sanitize_client_id(qs.get("clientId", ["live"])[0])
        return parsed.path, qs, cid

    def _json(self, code, payload):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode("utf-8"))

    def _authorized(self, qs):
        if not API_TOKEN:
            return True
        auth = (self.headers.get("Authorization") or "").strip()
        if auth == f"Bearer {API_TOKEN}":
            return True
        if qs.get("token", [""])[0] == API_TOKEN:
            return True
        return False

    def do_OPTIONS(self):
        self._json(200, {"ok": True})

    def do_DELETE(self):
        path, qs, cid = self._parse()
        if not self._authorized(qs):
            return self._json(401, {"ok": False, "error": "Unauthorized"})
        if path.startswith("/api/reports/"):
            rep_id = path.split("/api/reports/", 1)[1].strip()
            with lock:
                items = [r for r in load_reports(cid) if r.get("id") != rep_id]
                save_reports(cid, items)
            self._json(200, {"ok": True, "reports": items})
        else:
            self._json(404, {"ok": False, "error": "Not found"})

    def do_GET(self):
        path, qs, cid = self._parse()
        if path == "/api/health":
            with lock:
                active_summary = {
                    k: [
                        {"id": did, "mode": v["mode"], "format": v.get("video_format", "landscape")}
                        for did, v in c["active_processes"].items()
                    ]
                    for k, c in clients.items()
                    if c["active_processes"]
                }
                self._json(
                    200,
                    {
                        "ok": True,
                        "service": "multi-streams-bonding-relay",
                        "multiTenant": True,
                        "registeredClients": len(clients),
                        "activeForwarders": active_summary,
                    },
                )
        elif path == "/api/reports":
            if not self._authorized(qs):
                return self._json(401, {"ok": False, "error": "Unauthorized"})
            with lock:
                self._json(200, {"ok": True, "reports": load_reports(cid)})
        elif path == "/api/slate/preview":
            if not self._authorized(qs):
                return self._json(401, {"ok": False, "error": "Unauthorized"})
            want_custom = qs.get("mode", ["standard"])[0] == "custom"
            _, custom_path = custom_slate_paths(cid)
            target_file = (
                custom_path
                if want_custom and os.path.exists(custom_path)
                else STANDARD_SLATE_FILE
            )
            if not os.path.exists(target_file):
                ensure_standard_slate()
                target_file = STANDARD_SLATE_FILE
            if os.path.exists(target_file):
                size = os.path.getsize(target_file)
                range_header = self.headers.get("Range")
                if range_header and range_header.startswith("bytes="):
                    parts = range_header.replace("bytes=", "").split("-")
                    start = int(parts[0]) if parts[0] else 0
                    end = int(parts[1]) if len(parts) > 1 and parts[1] else size - 1
                    end = min(end, size - 1)
                    length = end - start + 1
                    self.send_response(206)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                    self.send_header("Content-Length", str(length))
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    with open(target_file, "rb") as f:
                        f.seek(start)
                        self.wfile.write(f.read(length))
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Length", str(size))
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    with open(target_file, "rb") as f:
                        self.wfile.write(f.read())
            else:
                self._json(404, {"ok": False, "error": "Slate not found"})
        else:
            self._json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        path, qs, qs_cid = self._parse()
        if not self._authorized(qs):
            return self._json(401, {"ok": False, "error": "Unauthorized"})
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length > 0 else b""

        if path == "/api/sync-router":
            try:
                data = json.loads(body.decode("utf-8") or "{}")
                cid = sanitize_client_id(data.get("clientId") or qs_cid)
                with lock:
                    _, c = get_client(cid)
                    if "destinations" in data:
                        c["destinations"] = data["destinations"]
                    if "pauseSlate" in data:
                        c["pauseSlate"] = data["pauseSlate"]
                    if data.get("stopSession"):
                        c["session_was_live"] = False
                    save_state()
                sync_all_clients()
                self._json(
                    200,
                    {
                        "success": True,
                        "clientId": cid,
                        "activeCount": sum(1 for d in c["destinations"] if d.get("enabled")),
                        "runningForwarders": list(c["active_processes"].keys()),
                    },
                )
            except Exception as e:
                self._json(500, {"success": False, "error": str(e)})
        elif path == "/api/reports":
            try:
                report = json.loads(body.decode("utf-8") or "{}")
                cid = sanitize_client_id(report.get("clientId") or qs_cid)
                with lock:
                    existing = [r for r in load_reports(cid) if r.get("id") != report.get("id")]
                    updated = [report] + existing
                    save_reports(cid, updated)
                log(f"[{cid}] Saved cloud Stream Report {report.get('id')} ({report.get('durationSeconds')}s)")
                self._json(200, {"ok": True, "reports": updated[:50]})
            except Exception as e:
                self._json(500, {"ok": False, "error": str(e)})
        elif path == "/api/slate":
            try:
                raw_path, norm_path = custom_slate_paths(qs_cid)
                with open(raw_path, "wb") as f:
                    f.write(body)
                norm_cmd = [
                    "ffmpeg", "-y",
                    "-i", raw_path,
                    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-r", "30", "-g", "60", "-b:v", "3500k",
                    "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k",
                    "-movflags", "+faststart",
                    norm_path,
                ]
                res = subprocess.run(norm_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
                if res.returncode != 0:
                    norm_silent = [
                        "ffmpeg", "-y",
                        "-i", raw_path,
                        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
                        "-shortest",
                        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                        "-r", "30", "-g", "60", "-b:v", "3500k",
                        "-c:a", "aac", "-b:a", "128k",
                        "-movflags", "+faststart",
                        norm_path,
                    ]
                    subprocess.run(norm_silent, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
                log(f"[{qs_cid}] Uploaded & prepared custom holding slate ({len(body)} bytes)")
                self._json(200, {"success": True, "bytes": len(body)})
            except Exception as e:
                self._json(500, {"success": False, "error": str(e)})
        else:
            self._json(404, {"ok": False, "error": "Not found"})

    def log_message(self, fmt, *args):
        log(f"HTTP: {fmt % args}")


if __name__ == "__main__":
    load_state()
    ensure_standard_slate()
    t = threading.Thread(target=monitor_loop, daemon=True)
    t.start()
    srv = HTTPServer(("0.0.0.0", API_PORT), RelayHandler)
    log(f"Multi-Streams Multi-Tenant Bonding Relay API listening on 0.0.0.0:{API_PORT}")
    srv.serve_forever()
