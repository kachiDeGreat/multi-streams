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
 * Light 3-sample moving average so live speed area bands stay smooth and readable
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

/**
 * Stacked filled-area link speed chart (matching StreamVies's Live page & Links sparklines)
 * in Multi-Streams' dark black + amber theme.
 */
export function LinkSpeedChart({
  title = "Link speed",
  links,
  history90s,
  history15m,
}: LinkSpeedChartProps) {
  const [range, setRange] = useState<"90s" | "15m">("90s");
  const activeLinks = links.filter((l) => l.enabled);
  const rawPoints = range === "90s" ? history90s : history15m;

  const minSamples = 36;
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
  const plotLeft = 42;
  const plotRight = 656;
  const plotW = plotRight - plotLeft;
  const height = 166;
  const padTop = 14;
  const padBottom = 10;
  const chartH = height - padTop - padBottom;
  const baseY = padTop + chartH;

  // Build smoothed per-link series & stack them cumulatively bottom-to-top
  const smoothedByLink = activeLinks.map((link) => {
    const raw = points.map((p) => Math.max(0, p.perLinkMbps[link.id] ?? 0));
    return smoothValues(raw);
  });

  const n = points.length;
  const stackedTops: number[][] = [];
  const stackedBots: number[][] = [];
  let maxStackedTotal = 4;

  for (let li = 0; li < activeLinks.length; li++) {
    const prevTop = li === 0 ? new Array<number>(n).fill(0) : stackedTops[li - 1];
    const currTop = prevTop.map((base, i) => base + smoothedByLink[li][i]);
    stackedBots.push(prevTop);
    stackedTops.push(currTop);
    for (let i = 0; i < n; i++) {
      if (currTop[i] * 1.18 > maxStackedTotal) {
        maxStackedTotal = currTop[i] * 1.18;
      }
    }
  }

  const xAt = (idx: number) => plotLeft + (idx / Math.max(1, n - 1)) * plotW;
  const yAt = (val: number) =>
    Math.min(baseY, Math.max(padTop, baseY - (val / maxStackedTotal) * chartH));

  const series = activeLinks.map((link, linkIdx) => {
    const color = LINK_COLORS[linkIdx % LINK_COLORS.length];
    const topVals = stackedTops[linkIdx];
    const botVals = stackedBots[linkIdx];

    const topPts = topVals
      .map((val, i) => `${xAt(i).toFixed(1)},${yAt(val).toFixed(1)}`)
      .join(" ");

    const botPtsReversed = [...botVals]
      .reverse()
      .map((val, revIdx) => {
        const origIdx = n - 1 - revIdx;
        return `${xAt(origIdx).toFixed(1)},${yAt(val).toFixed(1)}`;
      })
      .join(" ");

    const areaPts = `${topPts} ${botPtsReversed}`;
    const gradId = `live-band-${linkIdx}-${link.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    return {
      id: link.id,
      gradId,
      name: link.displayName,
      mbps: link.uploadMbps,
      usedBytes: link.usedBytes,
      color,
      topPts,
      areaPts,
    };
  });

  const gridTicks = [0, 0.33, 0.66, 1].map((frac) => ({
    y: yAt(maxStackedTotal * frac),
    label: (maxStackedTotal * frac).toFixed(1),
  }));

  return (
    <div className={styles.chartCard}>
      <div className={styles.cardHeaderRow}>
        <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
          <span style={{ fontWeight: 700, fontSize: "0.92rem" }}>{title}</span>
          <span className={styles.cardLabel}>MBPS PER LINK</span>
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
        style={{ width: "100%", height: "166px", display: "block", overflow: "hidden" }}
      >
        <defs>
          {series.map((s) => (
            <linearGradient key={s.gradId} id={s.gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={0.62} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0.22} />
            </linearGradient>
          ))}
        </defs>

        {gridTicks.map((t, idx) => (
          <g key={idx}>
            <line
              x1={plotLeft}
              x2={plotRight}
              y1={t.y}
              y2={t.y}
              stroke="rgba(255,255,255,0.08)"
              strokeWidth={1}
            />
            <text
              x={plotLeft - 6}
              y={t.y + 3}
              textAnchor="end"
              fill="#71717a"
              fontSize="10"
              fontFamily="Inter, sans-serif"
            >
              {t.label}
            </text>
          </g>
        ))}

        {/* Render stacked filled-area bands */}
        {series.map((s) => (
          <g key={s.id}>
            <polygon points={s.areaPts} fill={`url(#${s.gradId})`} />
            <polyline
              points={s.topPts}
              fill="none"
              stroke={s.color}
              strokeWidth={1.6}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </g>
        ))}
      </svg>

      <div className={styles.chartLegend}>
        {series.length > 0 ? (
          series.map((s) => (
            <span key={s.id} className={styles.legendItem}>
              <span
                className={styles.legendDot}
                style={{ backgroundColor: s.color, borderRadius: "2px" }}
              />
              <span style={{ color: "var(--text-primary)", textTransform: "uppercase" }}>
                {s.name}
              </span>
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
 * Fluid continuous area-line mini sparkline for LinksView & LiveView cards.
 * Scales cleanly to 100% of its parent container with zero overflow at any window width.
 */
export function LinkSparkline({
  linkId,
  color,
  history,
  scaleMax,
  muted = false,
  height = 32,
}: {
  linkId: string;
  color: string;
  history: LinkHistoryPoint[];
  scaleMax?: number;
  muted?: boolean;
  height?: number;
}) {
  const sampleCount = 45;
  const recent = history.slice(-sampleCount);
  const rawValues = [
    ...new Array<number>(Math.max(0, sampleCount - recent.length)).fill(0),
    ...recent.map((p) => p.perLinkMbps[linkId] ?? 0),
  ];
  const values = smoothValues(rawValues);

  const w = 120;
  const h = height;
  const padTop = 3;
  const padBottom = 2;
  const plotH = h - padTop - padBottom;
  const localMax = Math.max(2, ...values.map((v) => v * 1.15));
  const maxV = Math.max(2, scaleMax || localMax);

  const xAt = (i: number) => 1 + (i / Math.max(1, values.length - 1)) * (w - 2);
  const yAt = (v: number) =>
    Math.min(h - padBottom, Math.max(padTop, h - padBottom - (v / maxV) * plotH));

  const linePts = values
    .map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`)
    .join(" ");

  const areaPts = `1,${(h - padBottom).toFixed(1)} ${linePts} ${(w - 1).toFixed(1)},${(h - padBottom).toFixed(1)}`;
  const hasSignal = !muted && values.some((v) => v > 0.02);
  const gradId = `spk-${height}-${linkId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{
        width: "100%",
        height: `${h}px`,
        display: "block",
        overflow: "hidden",
      }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={hasSignal ? 0.36 : 0.06} />
          <stop offset="100%" stopColor={color} stopOpacity={0.02} />
        </linearGradient>
      </defs>
      <line
        x1={1}
        x2={w - 1}
        y1={h - padBottom}
        y2={h - padBottom}
        stroke="rgba(255,255,255,0.12)"
        strokeWidth={1}
      />
      <polygon points={areaPts} fill={`url(#${gradId})`} />
      <polyline
        points={linePts}
        fill="none"
        stroke={color}
        strokeWidth={1.6}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
        opacity={hasSignal ? 0.95 : 0.35}
      />
    </svg>
  );
}
