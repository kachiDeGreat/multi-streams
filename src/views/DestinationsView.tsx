import { useRef, useState } from "react";
import { FaYoutube, FaFacebook } from "react-icons/fa";
import { Video, Plus, Play, Pause, Loader2, AlertCircle } from "lucide-react";
import type { AppConfig, Destination, EngineState } from "../types";
import { DestinationSlideModal } from "../components/DestinationSlideModal";
import styles from "../styles/AppShell.module.css";

interface DestinationsViewProps {
  config: AppConfig;
  engine: EngineState;
  onSaveDestination: (dest: Destination) => void;
  onDeleteDestination: (id: string) => void;
  onToggleDestination: (id: string) => void;
  onPickSlateFile: () => void;
  onUpdateSlate: (patch: Partial<AppConfig["pauseSlate"]>) => void;
}

function PlatformIcon({ platform }: { platform: Destination["platform"] }) {
  if (platform === "YouTube") return <FaYoutube size={18} color="#ef4444" />;
  if (platform === "Facebook") return <FaFacebook size={17} color="#3b82f6" />;
  return (
    <span
      style={{
        fontSize: "0.62rem",
        fontWeight: 800,
        letterSpacing: "0.04em",
        color: "var(--text-secondary)",
      }}
    >
      RTMP
    </span>
  );
}

function describeDest(dest: Destination) {
  if (dest.platform === "Custom") {
    return `Other, ${dest.rtmpUrl}`;
  }
  const clean = (dest.streamKey || "").trim();
  if (!clean) return `${dest.platform}, no stream key set`;
  return `${dest.platform}, key ending ${clean.slice(-4)}`;
}

export function DestinationsView({
  config,
  engine,
  onSaveDestination,
  onDeleteDestination,
  onToggleDestination,
  onPickSlateFile,
  onUpdateSlate,
}: DestinationsViewProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Destination | null>(null);
  const [slatePlaying, setSlatePlaying] = useState(true);
  const [slateLoading, setSlateLoading] = useState(true);
  const slateVideoRef = useRef<HTMLVideoElement | null>(null);

  const enabledCount = config.destinations.filter((d) => d.enabled).length;

  const openAdd = () => {
    setEditing(null);
    setModalOpen(true);
  };

  const openEdit = (dest: Destination) => {
    setEditing(dest);
    setModalOpen(true);
  };

  const handleSave = (dest: Destination) => {
    onSaveDestination(dest);
    setModalOpen(false);
    setEditing(null);
  };

  const handleDelete = (id: string) => {
    onDeleteDestination(id);
    setModalOpen(false);
    setEditing(null);
  };

  const slate = config.pauseSlate;
  const relayHost = config.relay?.host || "16.170.180.150";
  const relayPort = config.relay?.apiPort || 8090;
  const cid = encodeURIComponent(config.clientId || "live");
  const tok = encodeURIComponent(config.relay?.apiToken || "");
  const slatePreviewUrl = `http://${relayHost}:${relayPort}/api/slate/preview?clientId=${cid}&token=${tok}&mode=${slate.mode}&f=${encodeURIComponent(slate.fileName || "std-v4")}`;

  const toggleSlatePreview = () => {
    const vid = slateVideoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play().catch(() => {});
      setSlatePlaying(true);
    } else {
      vid.pause();
      setSlatePlaying(false);
    }
  };

  return (
    <>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Destinations</h1>
          <p className={styles.pageSubtitle}>
            {enabledCount} of {config.destinations.length} on. Switch on the
            ones you want for your stream — you can toggle mid-stream without
            dropping OBS.
          </p>
        </div>

        <button type="button" className={styles.btnOutline} onClick={openAdd}>
          <Plus size={15} /> Add destination
        </button>
      </div>

      {/* Destinations List (Exact StreamVies screenshot layout) */}
      <div className={styles.listContainer}>
        {config.destinations.length === 0 ? (
          <div style={{ padding: "28px", textAlign: "center", color: "var(--text-muted)" }}>
            No destinations yet. Click <strong>Add destination</strong> to add
            YouTube, Facebook, or Custom RTMP.
          </div>
        ) : (
          config.destinations.map((dest) => {
            const rtStatus = engine.destinationStatuses[dest.id];
            const isDestLive = engine.isLive && dest.enabled && rtStatus?.status === "live";
            const isConnecting =
              engine.isLive && dest.enabled && rtStatus?.status === "connecting";
            const isDestError =
              engine.isLive && dest.enabled && rtStatus?.status === "error";

            return (
              <div
                key={dest.id}
                className={styles.listRow}
                style={
                  isDestError
                    ? {
                        background: "rgba(239, 68, 68, 0.06)",
                        boxShadow: "inset 3px 0 0 #ef4444",
                      }
                    : undefined
                }
              >
                <div className={styles.listRowLeft}>
                  <div className={styles.platformIconBox}>
                    <PlatformIcon platform={dest.platform} />
                  </div>
                  <div>
                    <div className={styles.rowTitle} style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span>{dest.name}</span>
                      {dest.videoFormat === "vertical_fit" && (
                        <span className={styles.tagBadge}>9:16 FIT</span>
                      )}
                      {dest.videoFormat === "vertical_crop" && (
                        <span className={styles.tagBadge}>9:16 CROP</span>
                      )}
                    </div>
                    <div className={styles.rowSub}>{describeDest(dest)}</div>
                    {isDestLive && (
                      <div className={styles.rowLiveTag}>
                        Live
                        {rtStatus.bitrateMbps > 0
                          ? ` · ${rtStatus.bitrateMbps.toFixed(1)} Mbps`
                          : ""}
                      </div>
                    )}
                    {isConnecting && (
                      <div
                        className={styles.rowLiveTag}
                        style={{ color: "var(--accent)" }}
                      >
                        Connecting...
                      </div>
                    )}
                    {isDestError && (
                      <div
                        className={styles.rowLiveTag}
                        style={{
                          color: "#f87171",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        <AlertCircle size={12} />
                        <span>{rtStatus?.error || "This stream key is wrong — check your key in Edit."}</span>
                      </div>
                    )}
                  </div>
                </div>

                <div className={styles.rowActions}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={dest.enabled}
                    className={`${styles.rectToggle} ${
                      dest.enabled ? styles.rectToggleOn : ""
                    }`}
                    onClick={() => onToggleDestination(dest.id)}
                  >
                    <span className={styles.rectToggleKnob} />
                  </button>

                  <button
                    type="button"
                    className={styles.btnGhost}
                    onClick={() => openEdit(dest)}
                  >
                    Edit
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* "If your stream pauses" Holding Video / Slate Card */}
      <div className={styles.slateCard}>
        <div
          className={styles.slateThumb}
          style={{
            position: "relative",
            overflow: "hidden",
            width: "192px",
            height: "108px",
            padding: 0,
          }}
        >
          {slate.enabled ? (
            <>
              <video
                ref={slateVideoRef}
                key={slatePreviewUrl}
                src={slatePreviewUrl}
                autoPlay
                loop
                muted
                playsInline
                onLoadStart={() => setSlateLoading(true)}
                onCanPlay={() => setSlateLoading(false)}
                onLoadedData={() => setSlateLoading(false)}
                onError={() => setSlateLoading(false)}
                onPlay={() => setSlatePlaying(true)}
                onPause={() => setSlatePlaying(false)}
                style={{
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                  display: "block",
                  background: "#0a0a0b",
                }}
              />
              {slateLoading && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    background: "rgba(10,10,11,0.85)",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "6px",
                    color: "#f59e0b",
                    fontSize: "0.7rem",
                    fontWeight: 600,
                  }}
                >
                  <Loader2 size={18} style={{ animation: "spin 1s linear infinite" }} />
                  <span>Loading video...</span>
                </div>
              )}
              <button
                type="button"
                onClick={toggleSlatePreview}
                title={slatePlaying ? "Pause preview" : "Play preview"}
                style={{
                  position: "absolute",
                  bottom: "6px",
                  right: "6px",
                  width: "26px",
                  height: "26px",
                  borderRadius: "5px",
                  border: "1px solid rgba(255,255,255,0.22)",
                  background: "rgba(0,0,0,0.72)",
                  color: "#f5f5f7",
                  display: "grid",
                  placeItems: "center",
                  cursor: "pointer",
                }}
              >
                {slatePlaying ? <Pause size={12} /> : <Play size={12} />}
              </button>
            </>
          ) : (
            <>
              <Video size={22} color="#52525b" />
              <span>Off</span>
            </>
          )}
        </div>

        <div className={styles.slateBody}>
          <div className={styles.slateHeader}>
            <span className={styles.slateTitle}>If your stream pauses</span>
            <span className={styles.slateBadge}>
              {!slate.enabled
                ? "OFF"
                : slate.mode === "custom"
                ? "YOUR OWN"
                : "STANDARD"}
            </span>
          </div>

          <p className={styles.slateDesc}>
            Viewers see this holding video on YouTube & Facebook if your stream
            pauses or your laptop disconnects. Standard shows{" "}
            <strong style={{ color: "var(--text-primary)" }}>
              "We'll be right back"
            </strong>
            , or upload your own video.
          </p>

          <div className={styles.slateActions}>
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={onPickSlateFile}
            >
              Change
            </button>
            <button
              type="button"
              className={styles.btnOutline}
              onClick={() =>
                onUpdateSlate({
                  enabled: true,
                  mode: "standard",
                  filePath: "",
                  fileName: "",
                })
              }
            >
              Back to standard
            </button>
            <button
              type="button"
              className={styles.btnOutline}
              onClick={() => onUpdateSlate({ enabled: !slate.enabled })}
            >
              {slate.enabled ? "Switch off" : "Switch on"}
            </button>
          </div>
        </div>
      </div>

      {modalOpen && (
        <DestinationSlideModal
          key={editing?.id || "new"}
          isOpen={modalOpen}
          initialData={editing}
          onClose={() => setModalOpen(false)}
          onSave={handleSave}
          onDelete={handleDelete}
        />
      )}
    </>
  );
}
