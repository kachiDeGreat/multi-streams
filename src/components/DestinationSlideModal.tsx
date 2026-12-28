import { useState } from "react";
import { X, Trash2 } from "lucide-react";
import type { Destination, PlatformType, VideoFormat } from "../types";
import styles from "../styles/AppShell.module.css";

interface DestinationSlideModalProps {
  isOpen: boolean;
  initialData: Destination | null;
  onClose: () => void;
  onSave: (dest: Destination) => void;
  onDelete?: (id: string) => void;
}

const PRESETS: Record<
  PlatformType,
  { defaultName: string; defaultUrl: string; urlHint: string; keyHint: string }
> = {
  YouTube: {
    defaultName: "YouTube",
    defaultUrl: "rtmp://a.rtmp.youtube.com/live2",
    urlHint: "This is the YouTube ingest address. Leave it as it is.",
    keyHint:
      "In YouTube Studio press Create, then Go live, and copy the Stream key from the Stream tab.",
  },
  Facebook: {
    defaultName: "Facebook",
    defaultUrl: "rtmps://live-api-s.facebook.com:443/rtmp",
    urlHint: "Secure Facebook Live RTMPS ingest address.",
    keyHint:
      "In Facebook Live Producer select Streaming software, then copy your persistent Stream key.",
  },
  Custom: {
    defaultName: "MY STREAM",
    defaultUrl: "rtmp://",
    urlHint: "Enter the full RTMP or RTMPS server URL provided by your platform.",
    keyHint: "Paste the stream key or stream name for your custom RTMP server.",
  },
};

export function DestinationSlideModal({
  isOpen,
  initialData,
  onClose,
  onSave,
  onDelete,
}: DestinationSlideModalProps) {
  const [platform, setPlatform] = useState<PlatformType>(
    initialData?.platform || "YouTube"
  );
  const [name, setName] = useState(initialData?.name || "");
  const [rtmpUrl, setRtmpUrl] = useState(
    initialData?.rtmpUrl || PRESETS.YouTube.defaultUrl
  );
  const [streamKey, setStreamKey] = useState(initialData?.streamKey || "");
  const [videoFormat, setVideoFormat] = useState<VideoFormat>(
    initialData?.videoFormat || "landscape"
  );
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState("");

  if (!isOpen) return null;

  const handlePlatformSwitch = (next: PlatformType) => {
    setPlatform(next);
    setRtmpUrl(PRESETS[next].defaultUrl);
    setError("");
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = rtmpUrl.trim();
    const cleanKey = streamKey.trim();

    if (!cleanUrl.startsWith("rtmp://") && !cleanUrl.startsWith("rtmps://")) {
      setError("Server address must start with rtmp:// or rtmps://");
      return;
    }
    if (!cleanKey) {
      setError("Please paste your stream key.");
      return;
    }

    onSave({
      id: initialData?.id || `dest-${Date.now()}`,
      platform,
      name: name.trim() || PRESETS[platform].defaultName,
      rtmpUrl: cleanUrl,
      streamKey: cleanKey,
      enabled: initialData ? initialData.enabled : true,
      videoFormat,
    });
  };

  const preset = PRESETS[platform];

  return (
    <div className={styles.modalBackdrop} onClick={onClose}>
      <form
        className={styles.modalDrawer}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className={styles.cardHeaderRow} style={{ marginBottom: 0 }}>
          <h2 className={styles.pageTitle} style={{ fontSize: "1.1rem" }}>
            {initialData ? "Edit destination" : "Add destination"}
          </h2>
          <button type="button" className={styles.btnGhost} onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>Where is this going?</span>
          <div className={styles.tabBar}>
            {(["YouTube", "Facebook", "Custom"] as PlatformType[]).map((p) => (
              <button
                key={p}
                type="button"
                className={`${styles.tabBtn} ${
                  platform === p ? styles.tabBtnActive : ""
                }`}
                onClick={() => handlePlatformSwitch(p)}
              >
                {p === "Custom" ? "Another (RTMP)" : p}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.fieldGroup}>
          <label className={styles.fieldLabel}>Name</label>
          <input
            type="text"
            className={styles.fieldInput}
            placeholder={preset.defaultName}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <span className={styles.fieldHint}>
            Only your team sees this. Leave it empty and we name it for you.
          </span>
        </div>

        <div className={styles.fieldGroup}>
          <label className={styles.fieldLabel}>Server address</label>
          <input
            type="text"
            className={styles.fieldInput}
            value={rtmpUrl}
            onChange={(e) => {
              setRtmpUrl(e.target.value);
              setError("");
            }}
          />
          <span className={styles.fieldHint}>{preset.urlHint}</span>
        </div>

        <div className={styles.fieldGroup}>
          <label className={styles.fieldLabel}>Stream key</label>
          <div className={styles.copyRow} style={{ marginTop: 0 }}>
            <input
              type={showKey ? "text" : "password"}
              className={styles.copyInput}
              placeholder="Paste stream key..."
              value={streamKey}
              onChange={(e) => {
                setStreamKey(e.target.value);
                setError("");
              }}
            />
            <button
              type="button"
              className={styles.copyBtn}
              onClick={() => setShowKey((s) => !s)}
            >
              {showKey ? "HIDE" : "SHOW"}
            </button>
          </div>
          <span className={styles.fieldHint}>{preset.keyHint}</span>
        </div>

        <div className={styles.fieldGroup}>
          <span className={styles.fieldLabel}>Video ratio (16:9 / 9:16 Vertical)</span>
          <div className={styles.tabBar}>
            {(
              [
                { id: "landscape", label: "16:9 Original" },
                { id: "vertical_fit", label: "9:16 Fit" },
                { id: "vertical_crop", label: "9:16 Crop" },
              ] as { id: VideoFormat; label: string }[]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`${styles.tabBtn} ${
                  videoFormat === opt.id ? styles.tabBtnActive : ""
                }`}
                onClick={() => setVideoFormat(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className={styles.fieldHint}>
            {videoFormat === "landscape"
              ? "Sends your original 16:9 stream untouched (best for YouTube & Facebook)."
              : videoFormat === "vertical_fit"
              ? "Places your full 16:9 video centered in the middle of a 9:16 vertical frame."
              : "Auto-crops the center of your 16:9 video to fill a 9:16 vertical screen."}
          </span>
        </div>

        {error && (
          <div
            style={{
              padding: "9px 12px",
              borderRadius: "6px",
              background: "var(--error-soft)",
              border: "1px solid rgba(239,68,68,0.35)",
              color: "#fca5a5",
              fontSize: "0.8rem",
            }}
          >
            {error}
          </div>
        )}

        <div
          style={{
            marginTop: "auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            paddingTop: "14px",
            borderTop: "1px solid var(--border-subtle)",
          }}
        >
          {initialData && onDelete ? (
            <button
              type="button"
              className={styles.btnDangerOutline}
              onClick={() => onDelete(initialData.id)}
            >
              <Trash2 size={14} /> Delete
            </button>
          ) : (
            <span />
          )}

          <div style={{ display: "flex", gap: "8px" }}>
            <button type="button" className={styles.btnOutline} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={styles.btnPrimary}>
              Save destination
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
