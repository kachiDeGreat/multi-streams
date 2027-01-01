import { useState } from "react";
import { Pencil, RotateCcw, Check } from "lucide-react";
import type { AppConfig, EngineState, NetworkSnapshot } from "../types";
import { LinkSparkline } from "../components/LinkSpeedChart";
import { LINK_COLORS, formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface LinksViewProps {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  onToggleLink: (linkId: string, enabled: boolean) => void;
  onRenameLink: (linkId: string, customName: string) => void;
  onSetLinkCap: (linkId: string, capValue: number | "off" | null) => void;
  onResetUsage: () => void;
}

function formatSendingValue(mbps: number): string {
  if (mbps <= 0.005) return "0.0";
  if (mbps >= 10) return Number.isInteger(mbps) ? String(mbps) : mbps.toFixed(1).replace(/\.0$/, "");
  return mbps.toFixed(1);
}

function splitDataUsage(bytes: number): { num: string; unit: string } {
  const full = formatDataUsage(bytes);
  const parts = full.split(" ");
  return { num: parts[0] || "0.0", unit: parts[1] || "MB" };
}

export function LinksView({
  engine,
  network,
  onRenameLink,
  onSetLinkCap,
  onResetUsage,
}: LinksViewProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");

  const enabledLinks = network.links.filter((l) => l.enabled);
  const healthyLinks = enabledLinks.filter((l) => l.status !== "dropped");
  const healthyCount = healthyLinks.length;

  // Shared Y-axis scale across all link sparklines so a 58% link visually sits
  // higher than a 4% link — matching StreamVies's relative sparkline look.
  const recent45 = network.history90s.slice(-45);
  const sharedSparkMax = Math.max(
    2,
    ...recent45.flatMap((p) =>
      network.links.map((l) => (p.perLinkMbps[l.id] ?? 0) * 1.15)
    )
  );

  // Top summary banner state
  let bannerBadge = "READY";
  let bannerDotColor = "var(--accent)";
  let bannerBadgeColor = "var(--accent)";
  let bannerBadgeBorder = "var(--accent-ring)";
  let bannerText = "Plug in Ethernet, Wi-Fi, USB modem, or phone hotspot.";

  if (engine.isLive) {
    if (healthyCount >= 2) {
      bannerBadge = "ALL GOOD";
      bannerDotColor = "var(--success)";
      bannerBadgeColor = "var(--success)";
      bannerBadgeBorder = "rgba(34, 197, 94, 0.45)";
      bannerText = `Sharing over ${healthyCount} networks.`;
    } else if (healthyCount === 1) {
      bannerBadge = "SINGLE LINK";
      bannerDotColor = "var(--accent)";
      bannerBadgeColor = "var(--accent)";
      bannerBadgeBorder = "var(--accent-ring)";
      bannerText = "Streaming over 1 network. Connect another internet for backup.";
    } else {
      bannerBadge = "NO INTERNET";
      bannerDotColor = "var(--error)";
      bannerBadgeColor = "#f87171";
      bannerBadgeBorder = "rgba(239, 68, 68, 0.45)";
      bannerText = "Waiting for an active internet connection...";
    }
  } else if (healthyCount >= 2) {
    bannerBadge = "ALL GOOD";
    bannerDotColor = "var(--success)";
    bannerBadgeColor = "var(--success)";
    bannerBadgeBorder = "rgba(34, 197, 94, 0.45)";
    bannerText = `${healthyCount} networks ready to share.`;
  } else if (healthyCount === 1) {
    bannerBadge = "READY";
    bannerDotColor = "var(--accent)";
    bannerBadgeColor = "var(--accent)";
    bannerBadgeBorder = "var(--accent-ring)";
    bannerText = "1 network ready. Plug in more internets to combine speed & failover.";
  } else if (network.links.length > 0) {
    bannerBadge = "NO INTERNET";
    bannerDotColor = "var(--error)";
    bannerBadgeColor = "#f87171";
    bannerBadgeBorder = "rgba(239, 68, 68, 0.45)";
    bannerText = "Connected adapters have no internet access.";
  }

  const startRename = (linkId: string, currentName: string) => {
    setEditingId(linkId);
    setDraftName(currentName);
  };

  const commitRename = (linkId: string) => {
    onRenameLink(linkId, draftName.trim());
    setEditingId(null);
  };

  return (
    <>
      {/* Top Status Banner (StreamVies Layout in Dark Amber/Black Theme) */}
      <div className={styles.linksSummaryBar}>
        <div className={styles.linksSummaryLeft}>
          <span
            className={styles.linksSummaryBadge}
            style={{ color: bannerBadgeColor, borderColor: bannerBadgeBorder }}
          >
            <span
              className={styles.linkStatusDot}
              style={{ backgroundColor: bannerDotColor }}
            />
            {bannerBadge}
          </span>
          <span className={styles.linksSummaryText}>{bannerText}</span>
        </div>

        <button
          type="button"
          className={styles.btnOutline}
          style={{ padding: "5px 10px", fontSize: "0.74rem" }}
          onClick={onResetUsage}
          title="Reset stream data usage counters to 0 MB"
        >
          <RotateCcw size={12} /> Reset usage
        </button>
      </div>

      {/* Stacked Link Cards: Name/Adapter | Carrying % | Sending | Used | Cap | Area Graph */}
      <div className={styles.linksCardList}>
        {network.links.length === 0 ? (
          <div
            className={styles.card}
            style={{ padding: "32px", textAlign: "center", color: "var(--text-muted)" }}
          >
            No active network adapters detected. Connect Ethernet, Wi-Fi, USB modem, or phone hotspot.
          </div>
        ) : (
          network.links.map((link, idx) => {
            const color = LINK_COLORS[idx % LINK_COLORS.length];
            const isOff = !link.enabled;
            const isNoInternet = link.enabled && link.status === "dropped";
            const isCarrying = link.enabled && engine.isLive && !isNoInternet;
            const isEditing = editingId === link.id;
            const used = splitDataUsage(link.usedBytes);

            const capSelectValue = isOff
              ? "off"
              : link.capMbps && link.capMbps > 0
              ? String(link.capMbps)
              : "none";

            const statusDotColor = isOff
              ? "var(--text-muted)"
              : isNoInternet
              ? "var(--error)"
              : isCarrying
              ? color
              : "var(--accent)";

            const statusTextColor = isOff
              ? "var(--text-muted)"
              : isNoInternet
              ? "#f87171"
              : isCarrying
              ? "var(--text-primary)"
              : "var(--accent)";

            const statusBorderColor = isOff
              ? "var(--border-subtle)"
              : isNoInternet
              ? "rgba(239, 68, 68, 0.45)"
              : isCarrying
              ? `${color}66`
              : "var(--accent-ring)";

            const statusLabel = isOff
              ? "OFF"
              : isNoInternet
              ? "NO INTERNET"
              : isCarrying
              ? `CARRYING ${link.sharePercent}%`
              : "READY";

            // Subtitle: show physical adapter / SSID underneath the custom or auto title
            const subtitle =
              link.networkName && link.networkName !== link.displayName
                ? link.networkName
                : link.name;

            return (
              <div
                key={link.id}
                className={`${styles.linkRowCard} ${isOff ? styles.linkRowCardOff : ""}`}
              >
                {/* Col 1: Name + Inline Pencil Rename + Adapter Subtitle */}
                <div className={styles.linkIdentity}>
                  <div className={styles.linkNameRow}>
                    {isEditing ? (
                      <>
                        <input
                          type="text"
                          autoFocus
                          maxLength={32}
                          className={styles.linkRenameInput}
                          value={draftName}
                          placeholder={link.defaultDisplayName || link.displayName}
                          onChange={(e) => setDraftName(e.target.value)}
                          onBlur={() => commitRename(link.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitRename(link.id);
                            if (e.key === "Escape") setEditingId(null);
                          }}
                        />
                        <button
                          type="button"
                          className={styles.linkEditBtn}
                          title="Save name"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitRename(link.id)}
                        >
                          <Check size={13} />
                        </button>
                      </>
                    ) : (
                      <>
                        <span className={styles.linkNameText} title={link.displayName}>
                          {link.displayName}
                        </span>
                        <button
                          type="button"
                          className={styles.linkEditBtn}
                          title="Rename link (e.g., STARLINK, MTN 5G)"
                          onClick={() => startRename(link.id, link.displayName)}
                        >
                          <Pencil size={12} />
                        </button>
                      </>
                    )}
                  </div>
                  <div className={styles.linkAdapterSub} title={subtitle}>
                    {subtitle}
                  </div>
                </div>

                {/* Col 2: Carrying % / Status Framed Badge */}
                <div
                  className={styles.linkStatusBox}
                  style={{ color: statusTextColor, borderColor: statusBorderColor }}
                >
                  <span
                    className={styles.linkStatusDot}
                    style={{ backgroundColor: statusDotColor }}
                  />
                  <span>{statusLabel}</span>
                </div>

                {/* Col 3: SENDING (live carrying Mbps only — 0.0 when idle) */}
                <div className={styles.linkMetricCol}>
                  <span className={styles.linkMetricLabel}>SENDING</span>
                  <div className={styles.linkMetricVal}>
                    {formatSendingValue(isCarrying ? link.uploadMbps : 0)}
                    <span className={styles.linkMetricUnit}>Mbps</span>
                  </div>
                </div>

                {/* Col 4: USED */}
                <div className={styles.linkMetricCol}>
                  <span className={styles.linkMetricLabel}>USED</span>
                  <div className={styles.linkMetricVal}>
                    {used.num}
                    <span className={styles.linkMetricUnit}>{used.unit}</span>
                  </div>
                </div>

                {/* Col 5: CAP Selector (NO CAP / Mbps Cap / OFF) */}
                <div>
                  <select
                    aria-label={`Speed cap for ${link.displayName}`}
                    className={`${styles.linkCapSelect} ${
                      capSelectValue === "off"
                        ? styles.linkCapSelectOff
                        : capSelectValue !== "none"
                        ? styles.linkCapSelectCapped
                        : ""
                    }`}
                    value={capSelectValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === "off") onSetLinkCap(link.id, "off");
                      else if (v === "none") onSetLinkCap(link.id, null);
                      else onSetLinkCap(link.id, Number(v));
                    }}
                  >
                    <option value="none">NO CAP</option>
                    <option value="1">1 MBPS</option>
                    <option value="2">2 MBPS</option>
                    <option value="5">5 MBPS</option>
                    <option value="10">10 MBPS</option>
                    <option value="15">15 MBPS</option>
                    <option value="off">OFF</option>
                  </select>
                </div>

                {/* Col 6: Smooth Continuous Area-Line Sparkline */}
                <div className={styles.linkSparkWrap}>
                  <LinkSparkline
                    linkId={link.id}
                    color={isNoInternet ? "#ef4444" : isOff ? "#52525b" : color}
                    history={network.history90s}
                    scaleMax={sharedSparkMax}
                    muted={isOff || !engine.isLive}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
