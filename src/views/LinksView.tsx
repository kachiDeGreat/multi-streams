import { Wifi, Cable, Smartphone, Usb, Router, RotateCcw } from "lucide-react";
import type { AppConfig, EngineState, LinkType, NetworkSnapshot } from "../types";
import { LinkSparkline } from "../components/LinkSpeedChart";
import { LINK_COLORS, formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface LinksViewProps {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  onToggleLink: (linkId: string, enabled: boolean) => void;
  onResetUsage: () => void;
}

function LinkIcon({ type, color }: { type: LinkType; color: string }) {
  switch (type) {
    case "wifi":
      return <Wifi size={17} color={color} />;
    case "ethernet":
      return <Cable size={17} color={color} />;
    case "phone_usb":
      return <Smartphone size={17} color={color} />;
    case "usb_dongle":
      return <Usb size={17} color={color} />;
    default:
      return <Router size={17} color={color} />;
  }
}

export function LinksView({
  engine,
  network,
  onToggleLink,
  onResetUsage,
}: LinksViewProps) {

  return (
    <>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Links</h1>
          <p className={styles.pageSubtitle}>
            Plug in every internet service provider you have — LAN cable, USB
            dongle, MiFi, Phone by USB, and Wi-Fi.
          </p>
        </div>

        <button
          type="button"
          className={styles.btnOutline}
          onClick={onResetUsage}
          title="Reset stream data usage counters to 0 MB"
        >
          <RotateCcw size={13} /> Reset usage
        </button>
      </div>

      {/* Clean Adapter List with Inline Live Sparkline Graph per Link */}
      <div className={styles.listContainer}>
        {network.links.length === 0 ? (
          <div style={{ padding: "28px", textAlign: "center", color: "var(--text-muted)" }}>
            No active network adapters detected. Connect Wi-Fi, Ethernet, or a USB modem.
          </div>
        ) : (
          network.links.map((link, idx) => {
            const color = LINK_COLORS[idx % LINK_COLORS.length];
            const isCarrying = link.enabled && engine.isLive;

            return (
              <div key={link.id} className={styles.listRow}>
                <div className={styles.listRowLeft}>
                  <div
                    className={styles.platformIconBox}
                    style={{ borderColor: link.enabled ? `${color}55` : undefined }}
                  >
                    <LinkIcon type={link.type} color={link.enabled ? color : "#71717a"} />
                  </div>
                  <div>
                    <div className={styles.rowTitle}>
                      <span>{link.displayName}</span>
                      {link.networkName && link.networkName !== link.displayName && (
                        <span
                          style={{
                            fontSize: "0.74rem",
                            fontWeight: 500,
                            color: "var(--text-secondary)",
                          }}
                        >
                          · {link.networkName}
                        </span>
                      )}
                    </div>
                    <div className={styles.rowSub}>
                      <span
                        className="tabular"
                        style={{ color: "var(--text-primary)", fontWeight: 600 }}
                      >
                        {link.uploadMbps.toFixed(2)} Mbps
                      </span>
                      {" · "}
                      <span className="tabular" style={{ color: "var(--accent)" }}>
                        Stream used: {formatDataUsage(link.usedBytes)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className={styles.rowActions}>
                  <LinkSparkline
                    linkId={link.id}
                    color={link.enabled ? color : "#52525b"}
                    history={network.history90s}
                  />

                  <span
                    className={styles.linkPill}
                    style={{
                      minWidth: "82px",
                      justifyContent: "center",
                      color: !link.enabled
                        ? "var(--text-muted)"
                        : isCarrying
                        ? "var(--success)"
                        : "var(--accent)",
                      borderColor: !link.enabled
                        ? "var(--border-subtle)"
                        : isCarrying
                        ? "rgba(34,197,94,0.35)"
                        : "var(--accent-ring)",
                    }}
                  >
                    {!link.enabled
                      ? "OFF"
                      : isCarrying
                      ? "CARRYING"
                      : "READY"}
                  </span>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={link.enabled}
                    className={`${styles.rectToggle} ${
                      link.enabled ? styles.rectToggleOn : ""
                    }`}
                    onClick={() => onToggleLink(link.id, !link.enabled)}
                  >
                    <span className={styles.rectToggleKnob} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
