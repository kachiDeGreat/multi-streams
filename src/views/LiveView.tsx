import { useState } from "react";
import { FaYoutube, FaFacebook } from "react-icons/fa";
import { Radio, Check, Copy, Eye, EyeOff, Plus, AlertCircle, PauseCircle } from "lucide-react";
import type { AppConfig, Destination, EngineState, NetworkSnapshot } from "../types";
import { LinkSpeedChart, LinkSparkline } from "../components/LinkSpeedChart";
import { LINK_COLORS, formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface LiveViewProps {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  onToggleDestination: (id: string) => void;
  onStopBroadcast?: () => void;
  onNavigate: (tab: "live" | "links" | "destinations" | "settings" | "help") => void;
}

function PlatformIcon({ platform }: { platform: Destination["platform"] }) {
  if (platform === "YouTube") return <FaYoutube size={17} color="#ef4444" />;
  if (platform === "Facebook") return <FaFacebook size={16} color="#3b82f6" />;
  return <Radio size={15} color="#f59e0b" />;
}

function maskTail(key: string) {
  const clean = (key || "").trim();
  if (!clean) return "no key set";
  if (clean.length <= 4) return `key ending ${clean}`;
  return `key ending ${clean.slice(-4)}`;
}

export function LiveView({
  config,
  engine,
  network,
  onToggleDestination,
  onStopBroadcast,
  onNavigate,
}: LiveViewProps) {
  const [copiedField, setCopiedField] = useState<"url" | "key" | null>(null);
  const [showKey, setShowKey] = useState(false);

  const enabledLinks = network.links.filter((l) => l.enabled);
  const enabledDests = config.destinations.filter((d) => d.enabled);

  const copyText = (val: string, field: "url" | "key") => {
    navigator.clipboard.writeText(val);
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 1800);
  };

  // STATE B: LIVE STREAMING VIEW (Multi-color total graph + upload speed + data used)
  if (engine.isLive) {
    const failedDests = enabledDests.filter(
      (d) => engine.destinationStatuses[d.id]?.status === "error"
    );

    return (
      <>
        <div className={styles.liveOnStrip}>
          <div className={styles.liveOnLeft}>
            <span className={styles.cardLabel} style={{ marginRight: "4px" }}>
              LIVE ON
            </span>
            {enabledDests.length > 0 ? (
              enabledDests.map((d) => {
                const st = engine.destinationStatuses[d.id];
                const isErr = st?.status === "error";
                const isConn = !st || st.status === "connecting";
                return (
                  <span
                    key={d.id}
                    className={styles.liveDestChip}
                    style={
                      isErr
                        ? {
                            borderColor: "rgba(239, 68, 68, 0.55)",
                            background: "rgba(239, 68, 68, 0.12)",
                            color: "#fca5a5",
                          }
                        : undefined
                    }
                  >
                    <span
                      className={isErr ? styles.dotAmber : isConn ? styles.dotAmber : styles.dotGreen}
                      style={isErr ? { backgroundColor: "#ef4444" } : undefined}
                    />
                    <PlatformIcon platform={d.platform} />
                    {d.name}
                    {isErr && (
                      <span style={{ fontSize: "0.7rem", fontWeight: 700, color: "#f87171" }}>
                        ·{" "}
                        {st?.errorCode === "unreachable"
                          ? "Server unreachable"
                          : st?.errorCode === "worker_error"
                          ? "Reconnecting..."
                          : "Wrong stream key"}
                      </span>
                    )}
                    {isConn && (
                      <span style={{ fontSize: "0.7rem", color: "var(--accent)" }}>
                        · Connecting...
                      </span>
                    )}
                  </span>
                );
              })
            ) : (
              <span style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>
                No destinations switched on yet
              </span>
            )}
          </div>
          <button
            type="button"
            className={styles.btnOutline}
            onClick={() => onNavigate("destinations")}
          >
            Destinations
          </button>
        </div>

        {(failedDests.length > 0 || engine.relayError) && (
          <div
            className={styles.card}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              borderColor: "rgba(239, 68, 68, 0.45)",
              background: "rgba(239, 68, 68, 0.08)",
              padding: "12px 14px",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
              <AlertCircle size={17} color="#f87171" style={{ marginTop: "2px", flexShrink: 0 }} />
              <div style={{ fontSize: "0.8rem", color: "#fecaca", lineHeight: 1.45 }}>
                {engine.relayError && <div>{engine.relayError}</div>}
                {failedDests.map((d) => (
                  <div key={d.id}>
                    <strong>{d.name}:</strong>{" "}
                    {engine.destinationStatuses[d.id]?.error ||
                      "This stream key is wrong — check your key in Destinations."}
                  </div>
                ))}
              </div>
            </div>
            <button
              type="button"
              className={styles.btnOutline}
              style={{ borderColor: "rgba(239, 68, 68, 0.45)", color: "#fca5a5", flexShrink: 0 }}
              onClick={() => onNavigate("destinations")}
            >
              Fix key
            </button>
          </div>
        )}

        {/* 3-Column KPI Strip: Sending Speed | Total Data Used | Links Good */}
        <div
          className={styles.kpiGrid}
          style={{ gridTemplateColumns: "1fr 1fr 1fr" }}
        >
          <div className={styles.kpiCard}>
            <span className={styles.cardLabel}>SENDING</span>
            <div className={styles.kpiValueRow}>
              <span className={styles.kpiBig}>
                {(network.totalMbps > 0 ? network.totalMbps : engine.sendingMbps).toFixed(1)}
              </span>
              <span className={styles.kpiUnit}>Mbps</span>
            </div>
          </div>

          <div className={styles.kpiCard}>
            <span className={styles.cardLabel}>DATA USED</span>
            <div className={styles.kpiValueRow}>
              <span className={styles.kpiBig} style={{ color: "var(--accent)" }}>
                {formatDataUsage(network.totalUsedBytes)}
              </span>
            </div>
          </div>

          <div className={styles.kpiCard}>
            <span className={styles.cardLabel}>LINKS GOOD</span>
            <div className={styles.kpiValueRow}>
              <span className={styles.kpiBig}>
                {enabledLinks.filter((l) => l.status !== "dropped").length}
              </span>
              <span className={styles.kpiUnit}>of {network.links.length}</span>
            </div>
          </div>
        </div>

        {/* Stacked Filled-Area System Graph (StreamVies Style) */}
        <LinkSpeedChart
          title="Link speed"
          links={network.links}
          history90s={network.history90s}
          history15m={network.history15m}
        />

        {/* Per-Link Carrying Cards right underneath the Live Graph */}
        {enabledLinks.length > 0 && (() => {
          const recent45 = network.history90s.slice(-45);
          const sharedSparkMax = Math.max(
            2,
            ...recent45.flatMap((p) =>
              enabledLinks.map((l) => (p.perLinkMbps[l.id] ?? 0) * 1.15)
            )
          );
          return (
            <div className={styles.liveLinkCardsGrid}>
              {enabledLinks.map((link, idx) => {
                const color = LINK_COLORS[idx % LINK_COLORS.length];
                const isNoInternet = link.status === "dropped";
                return (
                  <div key={link.id} className={styles.liveLinkCard}>
                    <div className={styles.liveLinkCardTop}>
                      <span className={styles.linkNameText} title={link.displayName}>
                        {link.displayName}
                      </span>
                      <span
                        className={styles.linkStatusBox}
                        style={{
                          color: isNoInternet ? "#f87171" : "var(--text-primary)",
                          borderColor: isNoInternet ? "rgba(239,68,68,0.45)" : `${color}66`,
                        }}
                      >
                        <span
                          className={styles.linkStatusDot}
                          style={{ backgroundColor: isNoInternet ? "var(--error)" : color }}
                        />
                        {isNoInternet ? "NO INTERNET" : `CARRYING ${link.sharePercent}%`}
                      </span>
                    </div>

                    <div className={styles.liveLinkCardMetrics}>
                      <div className={styles.liveLinkCardSpeed}>
                        {link.uploadMbps.toFixed(1)}
                        <span className={styles.linkMetricUnit}>Mbps</span>
                      </div>
                      <span className={styles.liveLinkCardUsed}>
                        {formatDataUsage(link.usedBytes)}
                      </span>
                    </div>

                    <div className={styles.linkSparkWrap}>
                      <LinkSparkline
                        linkId={link.id}
                        color={isNoInternet ? "#ef4444" : color}
                        history={network.history90s}
                        scaleMax={sharedSparkMax}
                        height={28}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </>
    );
  }

  // STATE A: READY / WAITING FOR ENCODER VIEW
  const holdMinsLeft = Math.max(
    1,
    Math.ceil((engine.cloudHoldSecondsRemaining || 0) / 60)
  );

  return (
    <>
      {engine.cloudHoldActive && (
        <div
          className={styles.card}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            borderColor: "rgba(245, 158, 11, 0.42)",
            background: "rgba(245, 158, 11, 0.08)",
            padding: "12px 14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
            <PauseCircle size={17} color="#fbbf24" style={{ marginTop: "2px", flexShrink: 0 }} />
            <div style={{ fontSize: "0.8rem", color: "#fde68a", lineHeight: 1.45 }}>
              <strong>Holding broadcast with &ldquo;We&rsquo;ll be right back&rdquo;</strong>{" "}
              ({holdMinsLeft} min left) — Start streaming in OBS to resume seamlessly, or end it now.
            </div>
          </div>
          {onStopBroadcast && (
            <button
              type="button"
              className={styles.stopButton}
              style={{ flexShrink: 0 }}
              onClick={onStopBroadcast}
            >
              End Broadcast
            </button>
          )}
        </div>
      )}

      <div>
        <h1 className={styles.pageTitle}>
          {enabledDests.length > 0
            ? `Start the stream in your encoder. You go live on ${enabledDests
                .map((d) => d.name)
                .join(" and ")} straight away.`
            : "Connect your encoder and add a destination to go live."}
        </h1>
        <p className={styles.pageSubtitle}>
          Every internet connection plugged into this PC is combined
          automatically to keep your broadcast live.
        </p>
      </div>

      {/* Detected Internet Connections Bar */}
      <div className={styles.connectionsStrip}>
        <span className={styles.connectionsCount}>
          {enabledLinks.length} internet{" "}
          {enabledLinks.length === 1 ? "connection" : "connections"} found
        </span>
        {enabledLinks.map((link, idx) => (
          <span key={link.id} className={styles.linkPill}>
            <span
              className={styles.dotGreen}
              style={{ backgroundColor: LINK_COLORS[idx % LINK_COLORS.length] }}
            />
            {link.displayName}
          </span>
        ))}
        <button
          type="button"
          className={styles.btnGhost}
          style={{ marginLeft: "auto", fontSize: "0.74rem" }}
          onClick={() => onNavigate("links")}
        >
          Manage links →
        </button>
      </div>

      {/* Your Encoder Box */}
      <div className={styles.card}>
        <div className={styles.cardHeaderRow} style={{ marginBottom: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <span style={{ fontWeight: 700, fontSize: "0.9rem" }}>
              Your encoder
            </span>
            <span className={styles.linkPill} style={{ color: "var(--text-secondary)" }}>
              <span className={styles.dotAmber} />
              NOT SENDING YET
            </span>
          </div>
          <button
            type="button"
            className={styles.btnGhost}
            style={{ fontSize: "0.74rem" }}
            onClick={() => onNavigate("help")}
          >
            OBS / vMix setup guide
          </button>
        </div>

        <div className={styles.copyRow}>
          <input
            type="text"
            readOnly
            className={styles.copyInput}
            value={engine.ingestUrl}
          />
          <button
            type="button"
            className={styles.copyBtn}
            onClick={() => copyText(engine.ingestUrl, "url")}
          >
            {copiedField === "url" ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--success)" }}>
                <Check size={13} /> Copied
              </span>
            ) : (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Copy size={13} /> Copy
              </span>
            )}
          </button>
        </div>

        <div className={styles.copyRow}>
          <input
            type={showKey ? "text" : "password"}
            readOnly
            className={styles.copyInput}
            value={config.streamKey}
          />
          <button
            type="button"
            className={styles.copyBtn}
            style={{ minWidth: "46px", padding: "0 10px" }}
            onClick={() => setShowKey((s) => !s)}
            title={showKey ? "Hide stream key" : "Show stream key"}
          >
            {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <button
            type="button"
            className={styles.copyBtn}
            onClick={() => copyText(config.streamKey, "key")}
          >
            {copiedField === "key" ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--success)" }}>
                <Check size={13} /> Copied
              </span>
            ) : (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Copy size={13} /> Copy
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Going To Quick Toggles (or Clean Empty State) */}
      <div>
        <div className={styles.cardHeaderRow} style={{ marginBottom: "8px" }}>
          <span className={styles.cardLabel}>GOING TO</span>
          <button
            type="button"
            className={styles.btnGhost}
            style={{ fontSize: "0.75rem" }}
            onClick={() => onNavigate("destinations")}
          >
            {config.destinations.length > 0 ? "Edit all →" : "Add destination →"}
          </button>
        </div>

        {config.destinations.length === 0 ? (
          <div
            className={styles.card}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: "0.86rem" }}>
                No destinations added yet
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", marginTop: "2px" }}>
                Add YouTube, Facebook, or any custom RTMP server to start multistreaming.
              </div>
            </div>
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={() => onNavigate("destinations")}
            >
              <Plus size={14} /> Add destination
            </button>
          </div>
        ) : (
          <div className={styles.listContainer}>
            {config.destinations.map((dest) => (
              <div key={dest.id} className={styles.listRow}>
                <div className={styles.listRowLeft}>
                  <div className={styles.platformIconBox}>
                    <PlatformIcon platform={dest.platform} />
                  </div>
                  <div>
                    <div className={styles.rowTitle}>{dest.name}</div>
                    <div className={styles.rowSub}>
                      {dest.platform}, {maskTail(dest.streamKey)}
                    </div>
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
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
