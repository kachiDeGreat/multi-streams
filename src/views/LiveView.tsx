import { useState } from "react";
import { FaYoutube, FaFacebook } from "react-icons/fa";
import { Radio, Check, Copy, Eye, EyeOff, Plus } from "lucide-react";
import type { AppConfig, Destination, EngineState, NetworkSnapshot } from "../types";
import { LinkSpeedChart } from "../components/LinkSpeedChart";
import { LINK_COLORS, formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface LiveViewProps {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  onToggleDestination: (id: string) => void;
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
    return (
      <>
        <div className={styles.liveOnStrip}>
          <div className={styles.liveOnLeft}>
            <span className={styles.cardLabel} style={{ marginRight: "4px" }}>
              LIVE ON
            </span>
            {enabledDests.length > 0 ? (
              enabledDests.map((d) => (
                <span key={d.id} className={styles.liveDestChip}>
                  <span className={styles.dotGreen} />
                  <PlatformIcon platform={d.platform} />
                  {d.name}
                </span>
              ))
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

        {/* 3-Column KPI Strip: Sending Speed | Total Data Used | Links Good */}
        <div
          className={styles.kpiGrid}
          style={{ gridTemplateColumns: "1fr 1fr 1fr" }}
        >
          <div className={styles.kpiCard}>
            <span className={styles.cardLabel}>SENDING</span>
            <div className={styles.kpiValueRow}>
              <span className={styles.kpiBig}>
                {engine.sendingMbps.toFixed(1)}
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
              <span className={styles.kpiBig}>{enabledLinks.length}</span>
              <span className={styles.kpiUnit}>of {network.links.length}</span>
            </div>
          </div>
        </div>

        {/* Multi-Color Total System Graph */}
        <LinkSpeedChart
          title="Link speed"
          links={network.links}
          history90s={network.history90s}
          history15m={network.history15m}
        />
      </>
    );
  }

  // STATE A: READY / WAITING FOR ENCODER VIEW
  return (
    <>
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
