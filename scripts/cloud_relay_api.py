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
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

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
            "dest_statuses": {},
            "ever_live_urls": set(),
            "slate_failures": {},
            "restart_after": {},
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
        tmp = CLIENTS_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(persisted, f, indent=2)
        os.replace(tmp, CLIENTS_FILE)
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
        tmp = rp + ".tmp"
        with open(tmp, "w") as f:
            json.dump(items[:50], f, indent=2)
        os.replace(tmp, rp)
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


def read_current_worker_log(log_path):
    """Read only the tail of the latest worker run (after the last '--- START [' line)."""
    try:
        if not log_path or not os.path.exists(log_path):
            return ""
        size = os.path.getsize(log_path)
        with open(log_path, "rb") as f:
            if size > 8192:
                f.seek(size - 8192)
            text = f.read().decode("utf-8", errors="ignore")
        idx = text.rfind("--- START [")
        return text[idx:] if idx >= 0 else text
    except Exception:
        return ""


def classify_worker_failure(log_path, target_url, platform_name, client_id, runtime_sec):
    """
    Distinguish a rejected/wrong stream key from an unreachable RTMP host or a local MediaMTX input drop.
    Returns (error_code, user_message) or None if the exit was caused purely by local input stopping.
    """
    chunk = read_current_worker_log(log_path)
    lower = chunk.lower()
    local_ingest_prefix = f"rtmp://127.0.0.1:1935/{client_id}".lower()
    target_lower = (target_url or "").lower()

    # Check if the error specifically occurred on the local MediaMTX input (e.g., OBS stopped/paused)
    # and NOT on the remote destination target.
    target_errored = bool(target_lower and target_lower in lower and (
        f"{target_lower}: " in lower
        or "input/output error" in lower.split(target_lower, 1)[-1][:200]
        or "server error" in lower
        or "badname" in lower
        or "rejected" in lower
    ))
    local_input_errored = (
        f"{local_ingest_prefix}: " in lower
        or f"opening input file {local_ingest_prefix}" in lower
        or "error opening input" in lower
    )

    if local_input_errored and not target_errored:
        return None

    label = platform_name or "Platform"

    if any(tok in lower for tok in (
        "failed to resolve hostname",
        "name or service not known",
        "temporary failure in name resolution",
        "connection refused",
        "no route to host",
        "connection timed out",
        "operation timed out",
    )):
        return ("unreachable", f"Could not reach {label} server — check the RTMP URL.")

    if target_errored or any(tok in lower for tok in (
        "badname",
        "publish.badname",
        "rejected",
        "unauthorized",
        "403 forbidden",
        "401 unauthorized",
        "server error",
        "broken pipe",
        "connection reset by peer",
        "input/output error",
        "failed to update header",
        "error writing trailer",
        "cannot open connection",
        "end of file",
    )) or (runtime_sec < 6.0 and "frame=" not in lower):
        return (
            "invalid_stream_key",
            f"This stream key is wrong — {label} rejected the stream. Click Edit to check your key.",
        )

    return ("worker_error", f"{label} stream disconnected unexpectedly — retrying...")


def start_worker(client_id, client_state, dest_id, mode, target_url, video_format="landscape", platform_name="Platform"):
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", f"{client_id}_{dest_id}")
    log_path = os.path.join(LOG_DIR, f"worker_{safe}.log")
    try:
        # Cap individual worker log size so disk can never fill up over months of streaming
        open_mode = "w" if (os.path.exists(log_path) and os.path.getsize(log_path) > 2 * 1024 * 1024) else "a"
        lf = open(log_path, open_mode)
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
            "platform_name": platform_name,
            "log_path": log_path,
            "started_at": time.time(),
            "log_file": lf,
        }
        prev_st = client_state["dest_statuses"].get(dest_id)
        if mode == "live":
            if not prev_st or prev_st.get("target_url") != target_url:
                client_state["dest_statuses"][dest_id] = {
                    "status": "connecting",
                    "errorCode": None,
                    "error": None,
                    "consecutive_failures": 0,
                    "retry_after": 0,
                    "target_url": target_url,
                }
            elif prev_st.get("status") not in ("error", "live"):
                prev_st["status"] = "connecting"
        log(f"[ACTIVE:{client_id}:{mode.upper()}:{video_format}] {dest_id} -> {target_url} (PID {proc.pid})")
    except Exception as e:
        log(f"Failed starting worker {client_id}/{dest_id}: {e}")


def sync_all_clients():
    active_paths = query_mediamtx_active_paths()
    now = time.time()
    with lock:
        for cid, c in list(clients.items()):
            c.setdefault("dest_statuses", {})
            c.setdefault("ever_live_urls", set())
            c.setdefault("slate_failures", {})
            c.setdefault("restart_after", {})

            if cid in active_paths:
                c["input_is_live"] = True
                c["session_was_live"] = True
                c["missing_ticks"] = 0
                c["slate_started_at"] = None
                c["slate_failures"] = {}
            else:
                c["missing_ticks"] += 1
                # Wait 5 consecutive seconds before declaring input lost — prevents brief
                # 1-3s network/SRT hiccups from tearing down Facebook/YouTube and flashing slate!
                if c["missing_ticks"] >= 5:
                    c["input_is_live"] = False

            enabled_map = {}
            for d in c["destinations"]:
                if d.get("enabled"):
                    did = d.get("id") or d.get("name") or d.get("platform")
                    url = format_target_url(d)
                    vfmt = d.get("videoFormat") or "landscape"
                    pname = d.get("name") or d.get("platform") or "Platform"
                    if url:
                        enabled_map[did] = {"url": url, "video_format": vfmt, "platform_name": pname}
                    else:
                        c["dest_statuses"][did] = {
                            "status": "error",
                            "errorCode": "invalid_stream_key",
                            "error": f"Stream key is missing for {pname} — click Edit to enter your stream key.",
                            "consecutive_failures": 1,
                            "retry_after": 0,
                            "target_url": "",
                        }

            # Remove statuses for disabled/deleted destinations
            for did in list(c["dest_statuses"].keys()):
                if not any((d.get("id") or d.get("name") or d.get("platform")) == did and d.get("enabled") for d in c["destinations"]):
                    c["dest_statuses"].pop(did, None)
                    c["slate_failures"].pop(did, None)
                    c["restart_after"].pop(did, None)

            if not enabled_map:
                c["session_was_live"] = False
                c["slate_started_at"] = None
                c["ever_live_urls"] = set()
                c["slate_failures"] = {}

            desired_mode = None
            if c["input_is_live"]:
                desired_mode = "live"
            elif c["session_was_live"] and c["pauseSlate"].get("enabled", True) and enabled_map:
                # If every enabled destination already rejected the slate 3x (broadcast ended or
                # operator switched directly to OBS), stop holding automatically!
                if all(c["slate_failures"].get(did, 0) >= 3 for did in enabled_map):
                    log(f"[{cid}] All destinations rejected holding video — releasing stream keys cleanly.")
                    c["session_was_live"] = False
                    c["slate_started_at"] = None
                    c["slate_failures"] = {}
                    desired_mode = None
                else:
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
                exit_code = info["proc"].poll()

                if exit_code is not None:
                    runtime_sec = max(0.0, now - info.get("started_at", now))
                    try:
                        info["log_file"].flush()
                    except Exception:
                        pass
                    exited_mode = info["mode"]
                    exited_url = info["target_url"]
                    pname = info.get("platform_name") or "Platform"
                    log_path = info.get("log_path")
                    stop_worker(c, did)

                    # Always pause 1.5s before reopening RTMP to the same key so Facebook/YouTube
                    # finishes tearing down the previous TCP socket cleanly.
                    c["restart_after"][did] = now + 1.5

                    if exited_mode == "slate":
                        # Never raise invalid_stream_key during holding slate; abort after 3 rejections
                        # so AWS never fights OBS or hammers an ended broadcast.
                        sf = c["slate_failures"].get(did, 0) + 1
                        c["slate_failures"][did] = sf
                        c["restart_after"][did] = now + 4.0
                        if sf >= 3:
                            log(f"[SLATE-STOP:{cid}:{did}] {pname} rejected holding video {sf}x — stopping slate.")
                        continue

                    failure = None
                    if desired_mode == "live" and expected and exited_url == expected["url"]:
                        failure = classify_worker_failure(
                            log_path,
                            exited_url,
                            pname,
                            cid,
                            runtime_sec,
                        )
                    if failure:
                        err_code, err_msg = failure
                        prev_st = c["dest_statuses"].get(did, {})
                        prev_fail = prev_st.get("consecutive_failures", 0) + 1
                        was_ever_live = exited_url in c["ever_live_urls"]

                        if was_ever_live:
                            # This key ALREADY worked live in this session — NEVER falsely say "wrong key"!
                            if prev_fail >= 3:
                                c["dest_statuses"][did] = {
                                    "status": "error",
                                    "errorCode": "worker_error",
                                    "error": f"{pname} connection interrupted — check if the broadcast is still open on {pname}. Retrying...",
                                    "consecutive_failures": prev_fail,
                                    "retry_after": now + 8.0,
                                    "target_url": exited_url,
                                }
                                log(f"[WARN:{cid}:{did}] Previously-live stream disconnected {prev_fail}x on {pname}")
                            else:
                                c["dest_statuses"][did] = {
                                    "status": "connecting",
                                    "errorCode": None,
                                    "error": None,
                                    "consecutive_failures": prev_fail,
                                    "retry_after": now + 2.5,
                                    "target_url": exited_url,
                                }
                        elif err_code == "invalid_stream_key" and prev_fail < 2:
                            # Require 2 consecutive fast rejections before screaming "wrong key"
                            # so a single transient handshake hiccup never triggers a false alarm!
                            c["dest_statuses"][did] = {
                                "status": "connecting",
                                "errorCode": None,
                                "error": None,
                                "consecutive_failures": prev_fail,
                                "retry_after": now + 2.0,
                                "target_url": exited_url,
                            }
                            log(f"[RETRY:{cid}:{did}] Initial {pname} rejection (attempt {prev_fail}) — retesting key in 2s")
                        else:
                            c["dest_statuses"][did] = {
                                "status": "error",
                                "errorCode": err_code,
                                "error": err_msg,
                                "consecutive_failures": prev_fail,
                                "retry_after": now + 8.0,
                                "target_url": exited_url,
                            }
                            log(f"[ERROR:{cid}:{did}] {err_code}: {err_msg}")
                    continue

                if (
                    not desired_mode
                    or not expected
                    or info["mode"] != desired_mode
                    or info["target_url"] != expected["url"]
                    or info.get("video_format", "landscape") != expected["video_format"]
                ):
                    stop_worker(c, did)
                    if not desired_mode or not expected:
                        c["dest_statuses"].pop(did, None)
                    elif info["target_url"] != expected["url"]:
                        # Key or URL changed — clear previous error immediately so new key tests cleanly
                        c["dest_statuses"].pop(did, None)
                        c["ever_live_urls"].discard(info["target_url"])
                        c["restart_after"].pop(did, None)
                    else:
                        # Clean 1.5s handoff pause when switching live <-> slate or video format
                        c["restart_after"][did] = now + 1.5
                    continue

                # Worker is still running smoothly — promote to "live" as soon as Output #0 + frames flow
                if info["mode"] == "live":
                    st = c["dest_statuses"].get(did)
                    if not st or st.get("status") != "live":
                        runtime_sec = now - info.get("started_at", now)
                        cur_log = read_current_worker_log(info.get("log_path")) if runtime_sec >= 0.5 else ""
                        has_frames = ("frame=" in cur_log and "Output #0" in cur_log)
                        if has_frames or (runtime_sec >= 2.5 and "Output #0" in cur_log):
                            c["ever_live_urls"].add(info["target_url"])
                            c["dest_statuses"][did] = {
                                "status": "live",
                                "errorCode": None,
                                "error": None,
                                "consecutive_failures": 0,
                                "retry_after": 0,
                                "target_url": info["target_url"],
                            }
                elif info["mode"] == "slate":
                    if (now - info.get("started_at", now)) >= 4.0:
                        c["slate_failures"][did] = 0

            if desired_mode:
                for did, spec in enabled_map.items():
                    if did not in c["active_processes"]:
                        if desired_mode == "slate" and c["slate_failures"].get(did, 0) >= 3:
                            continue
                        if now < c["restart_after"].get(did, 0):
                            continue
                        st = c["dest_statuses"].get(did)
                        if st and st.get("target_url") == spec["url"] and now < st.get("retry_after", 0):
                            continue
                        start_worker(
                            cid,
                            c,
                            did,
                            desired_mode,
                            spec["url"],
                            spec["video_format"],
                            spec["platform_name"],
                        )
            else:
                # Session completely idle — clear stale live/error statuses
                c["ever_live_urls"] = set()
                c["slate_failures"] = {}
                c["restart_after"] = {}
                for did in list(c["dest_statuses"].keys()):
                    if c["dest_statuses"][did].get("target_url"):
                        c["dest_statuses"].pop(did, None)


def monitor_loop():
    while True:
        try:
            sync_all_clients()
        except Exception as e:
            log(f"Monitor error: {e}")
        time.sleep(1)


_conn_sem = threading.BoundedSemaphore(32)


class RelayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def process_request_thread(self, request, client_address):
        if not _conn_sem.acquire(blocking=False):
            try:
                request.close()
            except Exception:
                pass
            return
        try:
            super().process_request_thread(request, client_address)
        finally:
            _conn_sem.release()


def _stream_file_range(wfile, path, start, length):
    remaining = length
    with open(path, "rb") as f:
        f.seek(start)
        while remaining > 0:
            chunk = f.read(min(65536, remaining))
            if not chunk:
                break
            wfile.write(chunk)
            remaining -= len(chunk)


class RelayHandler(BaseHTTPRequestHandler):
    timeout = 12

    def setup(self):
        super().setup()
        self.connection.settimeout(self.timeout)

    def handle(self):
        try:
            super().handle()
        except (socket.timeout, TimeoutError, BrokenPipeError, ConnectionResetError):
            pass

    def _parse(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        cid = sanitize_client_id(qs.get("clientId", ["live"])[0])
        return parsed.path, qs, cid

    def _json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()
        self.wfile.write(body)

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
        elif path == "/api/status":
            if not self._authorized(qs):
                return self._json(401, {"ok": False, "error": "Unauthorized"})
            with lock:
                _, c = get_client(cid)
                slate_started = c.get("slate_started_at")
                hold_mode = bool(
                    not c.get("input_is_live")
                    and c.get("session_was_live")
                    and slate_started is not None
                    and (time.time() - slate_started) < MAX_SLATE_HOLD_SECONDS
                )
                hold_rem = (
                    max(0, int(MAX_SLATE_HOLD_SECONDS - (time.time() - slate_started)))
                    if hold_mode and slate_started is not None
                    else 0
                )
                dest_out = {}
                for did, st in c.get("dest_statuses", {}).items():
                    dest_out[did] = {
                        "status": st.get("status", "connecting"),
                        "errorCode": st.get("errorCode"),
                        "error": st.get("error"),
                    }
                self._json(
                    200,
                    {
                        "ok": True,
                        "clientId": cid,
                        "inputLive": bool(c.get("input_is_live")),
                        "holdMode": hold_mode,
                        "holdSecondsRemaining": hold_rem,
                        "destinations": dest_out,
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
                    self.send_header("Connection", "close")
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    _stream_file_range(self.wfile, target_file, start, length)
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Length", str(size))
                    self.send_header("Connection", "close")
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    _stream_file_range(self.wfile, target_file, 0, size)
            else:
                self._json(404, {"ok": False, "error": "Slate not found"})
        else:
            self._json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        path, qs, qs_cid = self._parse()
        if not self._authorized(qs):
            return self._json(401, {"ok": False, "error": "Unauthorized"})
        length = int(self.headers.get("Content-Length", 0))

        # Stream-discard upload speedtest endpoint (zero RAM buffering, accurate upload measurement to AWS)
        if path == "/api/speedtest":
            remaining = min(max(length, 0), 2 * 1024 * 1024)
            received = 0
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                received += len(chunk)
                remaining -= len(chunk)
            return self._json(200, {"ok": True, "bytes": received})

        body = self.rfile.read(length) if length > 0 else b""

        if path == "/api/sync-router":
            try:
                data = json.loads(body.decode("utf-8") or "{}")
                cid = sanitize_client_id(data.get("clientId") or qs_cid)
                with lock:
                    _, c = get_client(cid)
                    if "destinations" in data:
                        c["destinations"] = data["destinations"]
                        # Clear any cached error/backoff when destination config changes so updated keys test immediately
                        new_urls = {
                            (d.get("id") or d.get("name") or d.get("platform")): format_target_url(d)
                            for d in data["destinations"]
                            if d.get("enabled")
                        }
                        for did in list(c.get("dest_statuses", {}).keys()):
                            if did not in new_urls or c["dest_statuses"][did].get("target_url") != new_urls.get(did):
                                c["dest_statuses"].pop(did, None)
                    if "pauseSlate" in data:
                        c["pauseSlate"] = data["pauseSlate"]
                    if data.get("stopSession"):
                        c["session_was_live"] = False
                        c["input_is_live"] = False
                        c["missing_ticks"] = 5
                        c["slate_started_at"] = None
                        c["dest_statuses"] = {}
                        c["ever_live_urls"] = set()
                        c["slate_failures"] = {}
                        c["restart_after"] = {}
                        for did in list(c["active_processes"].keys()):
                            stop_worker(c, did)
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
    srv = RelayHTTPServer(("0.0.0.0", API_PORT), RelayHandler)
    log(f"Multi-Streams Multi-Tenant Bonding Relay API (threaded) listening on 0.0.0.0:{API_PORT}")
    srv.serve_forever()
