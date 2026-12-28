#!/usr/bin/env python3
"""
Multi-Streams Cloud Bonding Relay API (Method A)
- Receives destination & pause-slate commands from the Desktop App on TCP 8090
- Watches MediaMTX (127.0.0.1:9997 API) for incoming bonded SRTLA stream
- Spawns independent FFmpeg (-c copy) workers per destination (Facebook via stunnel4 127.0.0.1:19350)
- Automatically plays the "If your stream pauses" holding video if the bonded input drops mid-service
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import HTTPServer, BaseHTTPRequestHandler

API_PORT = 8090
MEDIAMTX_API = "http://127.0.0.1:9997/v3/paths/list"
BASE_DIR = "/opt/multi-streams-relay"
ROUTES_FILE = os.path.join(BASE_DIR, "routes.json")
REPORTS_FILE = os.path.join(BASE_DIR, "reports.json")
STANDARD_SLATE_FILE = os.path.join(BASE_DIR, "standard_slate.mp4")
CUSTOM_SLATE_RAW = os.path.join(BASE_DIR, "custom_slate_raw.mp4")
CUSTOM_SLATE_FILE = os.path.join(BASE_DIR, "custom_slate.mp4")
LOG_DIR = "/var/log/multi-streams-relay"

os.makedirs(BASE_DIR, exist_ok=True)
os.makedirs(LOG_DIR, exist_ok=True)

lock = threading.Lock()
saved_destinations = []
pause_slate_cfg = {"enabled": True, "mode": "standard"}
active_processes = {}  # dest_id -> { proc, mode ("live"|"slate"), target_url, log_file }
session_was_live = False
input_is_live = False
active_path_name = "live"
missing_ticks = 0
slate_started_at = None
MAX_SLATE_HOLD_SECONDS = 900  # Hold stream for up to 15 minutes for troubleshooting, then end cleanly


def log(msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stderr.write(f"[{ts}] {msg}\n")
    sys.stderr.flush()


def load_state():
    global saved_destinations, pause_slate_cfg
    if os.path.exists(ROUTES_FILE):
        try:
            with open(ROUTES_FILE, "r") as f:
                data = json.load(f)
                saved_destinations = data.get("destinations", [])
                pause_slate_cfg = data.get("pauseSlate", pause_slate_cfg)
            log(f"Loaded {len(saved_destinations)} destinations from disk")
        except Exception as e:
            log(f"State load warning: {e}")


def save_state():
    try:
        with open(ROUTES_FILE, "w") as f:
            json.dump(
                {"destinations": saved_destinations, "pauseSlate": pause_slate_cfg},
                f,
                indent=2,
            )
    except Exception as e:
        log(f"State save warning: {e}")


def load_reports():
    if os.path.exists(REPORTS_FILE):
        try:
            with open(REPORTS_FILE, "r") as f:
                data = json.load(f)
                if isinstance(data, list):
                    return data
        except Exception as e:
            log(f"Reports load warning: {e}")
    return []


def save_reports(items):
    try:
        with open(REPORTS_FILE, "w") as f:
            json.dump(items[:50], f, indent=2)
    except Exception as e:
        log(f"Reports save warning: {e}")


def ensure_standard_slate():
    """Generate a clean 1080p bold scrolling 'WE'LL BE RIGHT BACK' holding video."""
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
        log("Generated bold scrolling 'WE'LL BE RIGHT BACK' holding video")
        return os.path.exists(STANDARD_SLATE_FILE)
    except Exception as e:
        log(f"Failed to generate standard slate: {e}")
        return False


def get_active_slate_path():
    if (
        pause_slate_cfg.get("mode") == "custom"
        and os.path.exists(CUSTOM_SLATE_FILE)
        and os.path.getsize(CUSTOM_SLATE_FILE) > 10000
    ):
        return CUSTOM_SLATE_FILE
    ensure_standard_slate()
    return STANDARD_SLATE_FILE


def query_mediamtx_active_path():
    """Returns active publishing path name from MediaMTX API, or None."""
    try:
        with urllib.request.urlopen(MEDIAMTX_API, timeout=1.5) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="ignore"))
            for item in payload.get("items", []):
                if item.get("ready"):
                    return item.get("name") or "live"
    except Exception:
        pass
    return None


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


def stop_worker(dest_id):
    info = active_processes.pop(dest_id, None)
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


def start_worker(dest_id, mode, target_url, path_name="live", video_format="landscape"):
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", str(dest_id))
    log_path = os.path.join(LOG_DIR, f"worker_{safe}.log")
    try:
        lf = open(log_path, "a")
        lf.write(f"\n--- START [{mode}:{video_format}] {time.strftime('%Y-%m-%d %H:%M:%S')} -> {target_url} ---\n")
        lf.flush()

        # Build video encoding args: pass-through (-c copy) for 16:9 landscape,
        # or cloud vertical 9:16 conversion (Fit in middle or Auto-Crop)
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
                "-i", f"rtmp://127.0.0.1:1935/{path_name}",
                *codec_args,
                "-flvflags", "no_duration_filesize",
                "-f", "flv",
                target_url,
            ]
        else:
            slate_path = get_active_slate_path()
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
        active_processes[dest_id] = {
            "proc": proc,
            "mode": mode,
            "target_url": target_url,
            "video_format": video_format,
            "log_file": lf,
        }
        log(f"[ACTIVE:{mode.upper()}:{video_format}] {dest_id} -> {target_url} (PID {proc.pid})")
    except Exception as e:
        log(f"Failed starting worker {dest_id}: {e}")


def sync_workers():
    global input_is_live, active_path_name, session_was_live, missing_ticks, slate_started_at
    with lock:
        detected = query_mediamtx_active_path()
        if detected:
            input_is_live = True
            active_path_name = detected
            session_was_live = True
            missing_ticks = 0
            slate_started_at = None
        else:
            missing_ticks += 1
            # Fast 1-second takeover so YouTube/Facebook don't end the stream before slate starts
            if missing_ticks >= 1:
                input_is_live = False

        enabled_map = {}
        for d in saved_destinations:
            if d.get("enabled"):
                did = d.get("id") or d.get("name") or d.get("platform")
                url = format_target_url(d)
                vfmt = d.get("videoFormat") or "landscape"
                if url:
                    enabled_map[did] = {"url": url, "video_format": vfmt}

        if not enabled_map:
            session_was_live = False
            slate_started_at = None

        desired_mode = None
        if input_is_live:
            desired_mode = "live"
        elif session_was_live and pause_slate_cfg.get("enabled", True) and enabled_map:
            now = time.time()
            if slate_started_at is None:
                slate_started_at = now
                log("Input paused — holding stream with pause video (15 min max hold)")
            if now - slate_started_at < MAX_SLATE_HOLD_SECONDS:
                desired_mode = "slate"
            else:
                log("15-minute holding timeout reached — ending paused broadcast cleanly.")
                session_was_live = False
                slate_started_at = None
                desired_mode = None

        # Stop workers that shouldn't run or need mode/url/format switch
        for did in list(active_processes.keys()):
            info = active_processes[did]
            expected = enabled_map.get(did)
            if (
                not desired_mode
                or not expected
                or info["mode"] != desired_mode
                or info["target_url"] != expected["url"]
                or info.get("video_format", "landscape") != expected["video_format"]
                or info["proc"].poll() is not None
            ):
                stop_worker(did)

        # Start missing workers
        if desired_mode:
            for did, spec in enabled_map.items():
                if did not in active_processes:
                    start_worker(
                        did,
                        desired_mode,
                        spec["url"],
                        active_path_name,
                        spec["video_format"],
                    )


def monitor_loop():
    while True:
        try:
            sync_workers()
        except Exception as e:
            log(f"Monitor error: {e}")
        time.sleep(1)


class RelayHandler(BaseHTTPRequestHandler):
    def _json(self, code, payload):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode("utf-8"))

    def do_OPTIONS(self):
        self._json(200, {"ok": True})

    def do_DELETE(self):
        if self.path.startswith("/api/reports/"):
            rep_id = self.path.split("/api/reports/", 1)[1].strip()
            with lock:
                items = [r for r in load_reports() if r.get("id") != rep_id]
                save_reports(items)
            self._json(200, {"ok": True, "reports": items})
        else:
            self._json(404, {"ok": False, "error": "Not found"})

    def do_GET(self):
        if self.path.startswith("/api/health"):
            with lock:
                self._json(
                    200,
                    {
                        "ok": True,
                        "service": "multi-streams-bonding-relay",
                        "inputLive": input_is_live,
                        "activePath": active_path_name if input_is_live else None,
                        "runningForwarders": [
                            {"id": k, "mode": v["mode"]} for k, v in active_processes.items()
                        ],
                    },
                )
        elif self.path.startswith("/api/reports"):
            with lock:
                self._json(200, {"ok": True, "reports": load_reports()})
        elif self.path.startswith("/api/slate/preview"):
            want_custom = "mode=custom" in self.path
            target_file = (
                CUSTOM_SLATE_FILE
                if want_custom and os.path.exists(CUSTOM_SLATE_FILE)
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
        global saved_destinations, pause_slate_cfg, session_was_live
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length > 0 else b""

        if self.path == "/api/sync-router":
            try:
                data = json.loads(body.decode("utf-8") or "{}")
                with lock:
                    if "destinations" in data:
                        saved_destinations = data["destinations"]
                    if "pauseSlate" in data:
                        pause_slate_cfg = data["pauseSlate"]
                    if data.get("stopSession"):
                        session_was_live = False
                    save_state()
                sync_workers()
                self._json(
                    200,
                    {
                        "success": True,
                        "activeCount": sum(1 for d in saved_destinations if d.get("enabled")),
                        "runningForwarders": list(active_processes.keys()),
                    },
                )
            except Exception as e:
                self._json(500, {"success": False, "error": str(e)})
        elif self.path == "/api/reports":
            try:
                report = json.loads(body.decode("utf-8") or "{}")
                with lock:
                    existing = [r for r in load_reports() if r.get("id") != report.get("id")]
                    updated = [report] + existing
                    save_reports(updated)
                log(f"Saved cloud Stream Report {report.get('id')} ({report.get('durationSeconds')}s)")
                self._json(200, {"ok": True, "reports": updated[:50]})
            except Exception as e:
                self._json(500, {"ok": False, "error": str(e)})
        elif self.path == "/api/slate":
            try:
                with open(CUSTOM_SLATE_RAW, "wb") as f:
                    f.write(body)
                # Normalize uploaded video to H.264 + AAC 30fps so YouTube & Facebook always accept it cleanly
                norm_cmd = [
                    "ffmpeg", "-y",
                    "-i", CUSTOM_SLATE_RAW,
                    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-r", "30", "-g", "60", "-b:v", "3500k",
                    "-c:a", "aac", "-ar", "44100", "-ac", "2", "-b:a", "128k",
                    "-movflags", "+faststart",
                    CUSTOM_SLATE_FILE,
                ]
                res = subprocess.run(norm_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
                if res.returncode != 0:
                    # Fallback if uploaded file had no audio track: add silent audio track
                    norm_silent = [
                        "ffmpeg", "-y",
                        "-i", CUSTOM_SLATE_RAW,
                        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
                        "-shortest",
                        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                        "-r", "30", "-g", "60", "-b:v", "3500k",
                        "-c:a", "aac", "-b:a", "128k",
                        CUSTOM_SLATE_FILE,
                    ]
                    subprocess.run(norm_silent, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
                log(f"Uploaded & prepared custom holding slate ({len(body)} bytes)")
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
    log(f"Multi-Streams Cloud Bonding Relay API listening on 0.0.0.0:{API_PORT}")
    srv.serve_forever()
