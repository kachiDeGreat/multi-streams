import { useState } from "react";
import type { LinkHistoryPoint, NetworkLink } from "../types";
import { LINK_COLORS, formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface LinkSpeedChartProps {
  title?: string;
  links: NetworkLink[];
  history90s: LinkHistoryPoint[];
  history15m: LinkHistoryPoint[];
}

/**
 * Light 3-sample moving average so live speed lines stay calm and readable
 * with zero heavy Bezier/GPU overhead.
 */
function smoothValues(vals: number[]): number[] {
  return vals.map((v, i) => {
    const a = vals[Math.max(0, i - 1)];
    const b = v;
    const c = vals[Math.min(vals.length - 1, i + 1)];
    return (a + b * 2 + c) / 4;
  });
}

export function LinkSpeedChart({
  title = "Link speed",
  links,
  history90s,
  history15m,
}: LinkSpeedChartProps) {
  const [range, setRange] = useState<"90s" | "15m">("90s");
  const activeLinks = links.filter((l) => l.enabled);
  const rawPoints = range === "90s" ? history90s : history15m;

  const minSamples = 30;
  const points: LinkHistoryPoint[] =
    rawPoints.length >= minSamples
      ? rawPoints
      : [
          ...Array.from({ length: minSamples - rawPoints.length }, (_, i) => ({
            timestamp: Date.now() - (minSamples - i) * 1000,
            totalMbps: 0,
            perLinkMbps: {},
          })),
          ...rawPoints,
        ];

  const width = 660;
  const plotRight = 602;
  const height = 160;
  const padTop = 14;
  const padBottom = 10;
  const chartH = height - padTop - padBottom;

  const maxIndividual = Math.max(
    4,
    ...points.flatMap((p) =>
      activeLinks.map((l) => (p.perLinkMbps[l.id] ?? 0) * 1.2)
    )
  );

  const n = points.length;
  const xAt = (idx: number) => (idx / Math.max(1, n - 1)) * plotRight;
  const yAt = (val: number) =>
    Math.min(padTop + chartH, Math.max(padTop, padTop + chartH - (val / maxIndividual) * chartH));

  const series = activeLinks.map((link, linkIdx) => {
    const color = LINK_COLORS[linkIdx % LINK_COLORS.length];
    const raw = points.map((p) => p.perLinkMbps[link.id] ?? 0);
    const smoothed = smoothValues(raw);
    const pts = smoothed
      .map((val, i) => `${xAt(i).toFixed(1)},${yAt(val).toFixed(1)}`)
      .join(" ");

    return {
      id: link.id,
      name:
        link.networkName && link.networkName !== link.displayName
          ? `${link.displayName} (${link.networkName})`
          : link.displayName,
      mbps: link.uploadMbps,
      usedBytes: link.usedBytes,
      color,
      pts,
    };
  });

  const gridTicks = [0, 0.5, 1].map((frac) => ({
    y: yAt(maxIndividual * frac),
    label: `${(maxIndividual * frac).toFixed(1)}`,
  }));

  return (
    <div className={styles.chartCard}>
      <div className={styles.cardHeaderRow}>
        <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
          <span style={{ fontWeight: 700, fontSize: "0.92rem" }}>{title}</span>
          <span className={styles.cardLabel}>MBPS</span>
        </div>

        <div className={styles.chartRangeSwitch}>
          <button
            type="button"
            className={`${styles.chartRangeBtn} ${
              range === "90s" ? styles.chartRangeBtnActive : ""
            }`}
            onClick={() => setRange("90s")}
          >
            LIVE (90S)
          </button>
          <button
            type="button"
            className={`${styles.chartRangeBtn} ${
              range === "15m" ? styles.chartRangeBtnActive : ""
            }`}
            onClick={() => setRange("15m")}
          >
            15 MIN
          </button>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: "100%", height: "160px", display: "block" }}
      >
        {gridTicks.map((t, idx) => (
          <g key={idx}>
            <line
              x1={0}
              x2={plotRight}
              y1={t.y}
              y2={t.y}
              stroke="rgba(255,255,255,0.08)"
              strokeWidth={1}
            />
            <text
              x={plotRight + 8}
              y={t.y + 3}
              fill="#71717a"
              fontSize="10"
              fontFamily="Inter, sans-serif"
            >
              {t.label} Mbps
            </text>
          </g>
        ))}

        {series.map((s) => (
          <polyline
            key={s.id}
            points={s.pts}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </svg>

      <div className={styles.chartLegend}>
        {series.length > 0 ? (
          series.map((s) => (
            <span key={s.id} className={styles.legendItem}>
              <span
                className={styles.legendDot}
                style={{ backgroundColor: s.color }}
              />
              <span style={{ color: "var(--text-primary)" }}>{s.name}</span>
              <span className="tabular" style={{ color: s.color, fontWeight: 600 }}>
                {s.mbps.toFixed(1)} Mbps
              </span>
              <span className="tabular" style={{ color: "var(--text-muted)" }}>
                ({formatDataUsage(s.usedBytes)})
              </span>
            </span>
          ))
        ) : (
          <span style={{ color: "var(--text-muted)" }}>
            No active internet links enabled
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Simple, ultra-lightweight vertical bar meter sparkline for LinksView.
 */
export function LinkSparkline({
  linkId,
  color,
  history,
}: {
  linkId: string;
  color: string;
  history: LinkHistoryPoint[];
}) {
  const barCount = 16;
  const recent = history.slice(-barCount);
  const values = [
    ...new Array<number>(Math.max(0, barCount - recent.length)).fill(0),
    ...recent.map((p) => p.perLinkMbps[linkId] ?? 0),
  ];

  const w = 104;
  const h = 28;
  const maxV = Math.max(2, ...values.map((v) => v * 1.15));
  const barW = 4;
  const gap = 2;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      style={{
        width: "104px",
        height: "28px",
        display: "block",
        borderRadius: "4px",
        background: "rgba(255,255,255,0.03)",
        border: "1px solid rgba(255,255,255,0.07)",
        padding: "2px 4px",
      }}
    >
      {values.map((v, i) => {
        const barH = Math.max(2, (v / maxV) * (h - 4));
        return (
          <rect
            key={i}
            x={i * (barW + gap) + 2}
            y={h - 2 - barH}
            width={barW}
            height={barH}
            rx={1}
            fill={color}
            opacity={v > 0.05 ? 0.85 : 0.25}
          />
        );
      })}
    </svg>
  );
}
