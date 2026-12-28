import { useState } from "react";
import { Download, Trash2, FileBarChart2 } from "lucide-react";
import type { StreamReport, StreamReportLink } from "../types";
import { formatDataUsage } from "../utils/format";
import styles from "../styles/AppShell.module.css";

interface ReportsViewProps {
  reports: StreamReport[];
  onDeleteReport: (id: string) => void;
}

function formatLongDuration(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${s > 0 ? `${s} sec` : ""}`.trim();
  return `${s} sec`;
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatLongDate(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function formatDestList(report: StreamReport): string {
  if (!report.destinations.length) return "Local bonded test";
  const names = report.destinations.map((d) => d.name || d.platform);
  if (names.length === 1) return `On ${names[0]}`;
  if (names.length === 2) return `On ${names[0]} and ${names[1]}`;
  return `On ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function linkBarColor(link: StreamReportLink, idx: number): string {
  if (link.type === "ethernet") return "#e5e5e0";
  if (link.type === "wifi") return "#5ca9d6";
  if (link.type === "phone_usb") return "#22c55e";
  if (link.type === "usb_dongle") return "#f59e0b";
  return idx % 2 === 0 ? "#e5e5e0" : "#5ca9d6";
}

function LinkTimelineSvg({
  link,
  color,
  maxMbps,
}: {
  link: StreamReportLink;
  color: string;
  maxMbps: number;
}) {
  const w = 520;
  const h = 34;
  const samples = link.samples.length > 0 ? link.samples : [0];
  const n = samples.length;
  const stepX = w / Math.max(1, n);
  const patternId = `hatch-${link.id.replace(/[^a-zA-Z0-9]/g, "")}`;

  // Group contiguous segments: away (<0) vs active (>=0)
  const awaySegments: { x: number; width: number }[] = [];
  const activePolygons: string[] = [];

  let i = 0;
  while (i < n) {
    if (samples[i] < 0) {
      const start = i;
      while (i < n && samples[i] < 0) i++;
      awaySegments.push({
        x: start * stepX,
        width: (i - start) * stepX,
      });
    } else {
      const start = i;
      const pts: string[] = [];
      pts.push(`${(start * stepX).toFixed(1)},${h}`);
      while (i < n && samples[i] >= 0) {
        const val = samples[i];
        const y = h - Math.max(3, (val / Math.max(1, maxMbps)) * (h - 3));
        const x = (i + 0.5) * stepX;
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
        i++;
      }
      pts.push(`${(i * stepX).toFixed(1)},${h}`);
      activePolygons.push(pts.join(" "));
    }
  }

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      style={{ width: "100%", height: "34px", display: "block" }}
    >
      <defs>
        <pattern
          id={patternId}
          width="6"
          height="6"
          patternTransform="rotate(45 0 0)"
          patternUnits="userSpaceOnUse"
        >
          <line x1="0" y1="0" x2="0" y2="6" stroke="#f59e0b" strokeWidth="2.4" />
        </pattern>
      </defs>

      {awaySegments.map((seg, idx) => (
        <rect
          key={`away-${idx}`}
          x={seg.x}
          y={2}
          width={Math.max(4, seg.width)}
          height={h - 2}
          fill={`url(#${patternId})`}
          stroke="#f59e0b"
          strokeWidth={1}
        />
      ))}

      {activePolygons.map((pts, idx) => (
        <polygon key={`act-${idx}`} points={pts} fill={color} opacity={0.92} />
      ))}
    </svg>
  );
}

export function ReportsView({ reports, onDeleteReport }: ReportsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(reports[0]?.id || null);
  const selected =
    reports.find((r) => r.id === selectedId) || reports[0] || null;

  const exportReportPng = (report: StreamReport) => {
    const canvas = document.createElement("canvas");
    const W = 900;
    const H = 640 + report.links.length * 64 + Math.max(1, report.destinations.length) * 44;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Background
    ctx.fillStyle = "#111113";
    ctx.fillRect(0, 0, W, H);

    // Header
    ctx.fillStyle = "#ffffff";
    ctx.font = "800 18px Inter, sans-serif";
    ctx.fillText("MULTI/STREAMS", 48, 52);
    ctx.fillStyle = "#71717a";
    ctx.font = "600 13px Inter, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText("STREAM REPORT", W - 48, 52);
    ctx.textAlign = "left";

    // Headline
    ctx.fillStyle = "#f4f4f0";
    ctx.font = "800 44px Inter, sans-serif";
    ctx.fillText(`Live for ${formatLongDuration(report.durationSeconds)}.`, 48, 128);

    ctx.fillStyle = "#22c55e";
    ctx.font = "800 34px Inter, sans-serif";
    ctx.fillText(`${formatDestList(report)}.`, 48, 174);

    // Meta
    ctx.fillStyle = "#e4e4e7";
    ctx.font = "700 18px Inter, sans-serif";
    ctx.fillText(report.organizationName || "Multi-Streams", 48, 224);
    ctx.fillStyle = "#a1a1aa";
    ctx.font = "400 15px Inter, sans-serif";
    ctx.fillText(formatLongDate(report.startedAt), 48, 250);
    ctx.fillText(
      `${formatShortTime(report.startedAt)} to ${formatShortTime(report.endedAt)} · ${formatDataUsage(report.totalUsedBytes)} total`,
      48,
      274
    );

    // Stamp circle
    const sx = W - 120;
    const sy = 236;
    ctx.strokeStyle = report.hadDrops ? "#f59e0b" : "#22c55e";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(sx, sy, 52, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = report.hadDrops ? "#f59e0b" : "#22c55e";
    ctx.font = "800 12px Inter, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(report.hadDrops ? "RECOVERED" : "NO DROPS", sx, sy - 6);
    ctx.font = "700 10px Inter, sans-serif";
    ctx.fillText("LIVE TO THE END", sx, sy + 14);
    ctx.textAlign = "left";

    // Divider
    ctx.strokeStyle = "rgba(255,255,255,0.2)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(48, 310);
    ctx.lineTo(W - 48, 310);
    ctx.stroke();

    // THE STREAM bar
    const barX = 200;
    const barW = W - barX - 48;
    let y = 355;
    ctx.fillStyle = "#a1a1aa";
    ctx.font = "600 12px monospace";
    ctx.fillText("THE STREAM", 48, y + 18);
    ctx.fillStyle = "#f4f4f0";
    ctx.fillRect(barX, y, barW, 28);
    ctx.fillStyle = "#a1a1aa";
    ctx.font = "400 13px Inter, sans-serif";
    ctx.fillText(`${formatLongDuration(report.durationSeconds)} streamed`, barX, y + 48);

    // NETWORKS USED
    y += 86;
    ctx.fillStyle = "#71717a";
    ctx.font = "600 12px monospace";
    ctx.fillText(`NETWORKS USED: ${report.links.length}`, 48, y);
    y += 20;

    const maxMbps = Math.max(
      2,
      ...report.links.flatMap((l) => l.samples.filter((v) => v > 0))
    );

    report.links.forEach((lk, idx) => {
      ctx.fillStyle = "#d4d4d8";
      ctx.font = "600 12px monospace";
      ctx.fillText(lk.displayName.toUpperCase(), 48, y + 20);

      const samples = lk.samples.length ? lk.samples : [0];
      const step = barW / Math.max(1, samples.length);
      const col = linkBarColor(lk, idx);
      samples.forEach((v, i) => {
        if (v < 0) {
          ctx.fillStyle = "rgba(245, 158, 11, 0.35)";
          ctx.fillRect(barX + i * step, y + 2, Math.max(2, step), 28);
        } else {
          const bh = Math.max(3, (v / maxMbps) * 28);
          ctx.fillStyle = col;
          ctx.fillRect(barX + i * step, y + 30 - bh, Math.max(2, step), bh);
        }
      });

      ctx.fillStyle = "#a1a1aa";
      ctx.font = "400 12px Inter, sans-serif";
      const sub =
        lk.awaySeconds > 3
          ? `away ${formatLongDuration(lk.awaySeconds)} · ${formatDataUsage(lk.usedBytes)}`
          : `no problems seen · ${formatDataUsage(lk.usedBytes)}`;
      ctx.fillText(sub, barX, y + 48);
      y += 64;
    });

    // DESTINATIONS
    y += 14;
    ctx.fillStyle = "#71717a";
    ctx.font = "600 12px monospace";
    ctx.fillText(
      `DESTINATIONS: ${report.destinations.length} OF ${report.destinations.length} LIVE TO THE END`,
      48,
      y
    );
    y += 20;

    report.destinations.forEach((d) => {
      ctx.fillStyle = "#d4d4d8";
      ctx.font = "600 12px monospace";
      ctx.fillText((d.name || d.platform).toUpperCase(), 48, y + 12);
      ctx.fillStyle = "#71717a";
      ctx.fillRect(barX, y + 2, barW, 12);
      ctx.fillStyle = "#a1a1aa";
      ctx.font = "400 12px Inter, sans-serif";
      ctx.fillText(`live ${formatLongDuration(d.liveSeconds)}`, barX, y + 30);
      y += 44;
    });

    // Footer bar
    ctx.fillStyle = "#f4f4ec";
    ctx.fillRect(0, H - 46, W, 46);
    ctx.fillStyle = "#18181b";
    ctx.font = "700 11px monospace";
    ctx.fillText(
      `STREAMED BY ${(report.organizationName || "MULTI-STREAMS").toUpperCase()}`,
      48,
      H - 19
    );
    ctx.textAlign = "right";
    ctx.fillText("GENERATED BY MULTI-STREAMS", W - 48, H - 19);

    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `multi-streams-report-${new Date(report.startedAt).toISOString().slice(0, 10)}.png`;
    a.click();
  };

  if (reports.length === 0) {
    return (
      <>
        <div className={styles.pageHeader}>
          <div>
            <h1 className={styles.pageTitle}>Stream Reports</h1>
            <p className={styles.pageSubtitle}>
              Every broadcast automatically generates a shareable Stream Report stored on your cloud relay.
            </p>
          </div>
        </div>
        <div
          className={styles.card}
          style={{ textAlign: "center", padding: "48px 24px", color: "var(--text-muted)" }}
        >
          <FileBarChart2 size={34} style={{ marginBottom: "12px", opacity: 0.5 }} />
          <div style={{ fontSize: "0.95rem", color: "var(--text-primary)", fontWeight: 600 }}>
            No stream reports yet
          </div>
          <p style={{ fontSize: "0.82rem", marginTop: "6px" }}>
            As soon as you finish a broadcast, a full timeline report of your networks and destinations will appear here automatically.
          </p>
        </div>
      </>
    );
  }

  const maxLinkMbps = selected
    ? Math.max(2, ...selected.links.flatMap((l) => l.samples.filter((v) => v > 0)))
    : 4;

  const midTime = selected
    ? Math.round((selected.startedAt + selected.endedAt) / 2)
    : Date.now();

  return (
    <>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Stream Reports</h1>
          <p className={styles.pageSubtitle}>
            Automatically generated at the end of every broadcast and synced from your cloud relay.
          </p>
        </div>
        {selected && (
          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={() => exportReportPng(selected)}
            >
              <Download size={14} /> Save PNG
            </button>
            <button
              type="button"
              className={styles.btnDangerOutline}
              onClick={() => onDeleteReport(selected.id)}
            >
              <Trash2 size={14} /> Delete
            </button>
          </div>
        )}
      </div>

      {/* Report Picker Pills */}
      {reports.length > 1 && (
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "16px" }}>
          {reports.map((r) => (
            <button
              key={r.id}
              type="button"
              className={
                selected?.id === r.id ? styles.btnPrimary : styles.btnOutline
              }
              style={{ fontSize: "0.78rem", padding: "6px 11px" }}
              onClick={() => setSelectedId(r.id)}
            >
              {formatShortTime(r.startedAt)} · {formatLongDuration(r.durationSeconds)}
            </button>
          ))}
        </div>
      )}

      {/* Editorial Stream Report Card (inspired by StreamVies Stream Report) */}
      {selected && (
        <div
          style={{
            background: "#121214",
            border: "1px solid var(--border-medium)",
            borderRadius: "10px",
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "26px 28px 22px" }}>
            {/* Top Brand Row */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "20px",
              }}
            >
              <span style={{ fontWeight: 800, fontSize: "0.85rem", letterSpacing: "0.06em" }}>
                MULTI<span style={{ color: "var(--accent-primary)" }}>/</span>STREAMS
              </span>
              <span
                style={{
                  fontSize: "0.7rem",
                  letterSpacing: "0.1em",
                  color: "var(--text-muted)",
                  fontWeight: 600,
                }}
              >
                STREAM REPORT
              </span>
            </div>

            {/* Big Headline + Green Stamp */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "16px",
                marginBottom: "22px",
              }}
            >
              <div>
                <div
                  style={{
                    fontSize: "2rem",
                    fontWeight: 800,
                    lineHeight: 1.1,
                    color: "#f4f4f0",
                    letterSpacing: "-0.02em",
                  }}
                >
                  Live for {formatLongDuration(selected.durationSeconds)}.
                </div>
                <div
                  style={{
                    fontSize: "1.45rem",
                    fontWeight: 800,
                    lineHeight: 1.2,
                    color: "#22c55e",
                    marginTop: "4px",
                    letterSpacing: "-0.015em",
                  }}
                >
                  {formatDestList(selected)}.
                </div>

                <div style={{ marginTop: "14px", fontSize: "0.86rem", fontWeight: 700 }}>
                  {selected.organizationName || "Multi-Streams"}
                </div>
                <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", marginTop: "2px" }}>
                  {formatLongDate(selected.startedAt)}
                </div>
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
                  {formatShortTime(selected.startedAt)} to {formatShortTime(selected.endedAt)} ·{" "}
                  {formatDataUsage(selected.totalUsedBytes)} total
                </div>
              </div>

              {/* Circular Stamp Badge */}
              <div
                style={{
                  width: "88px",
                  height: "88px",
                  borderRadius: "50%",
                  border: `3px solid ${selected.hadDrops ? "#f59e0b" : "#22c55e"}`,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  justifyContent: "center",
                  textAlign: "center",
                  flexShrink: 0,
                  color: selected.hadDrops ? "#f59e0b" : "#22c55e",
                  background: selected.hadDrops
                    ? "rgba(245, 158, 11, 0.08)"
                    : "rgba(34, 197, 94, 0.08)",
                }}
              >
                <span style={{ fontSize: "0.68rem", fontWeight: 800, letterSpacing: "0.06em" }}>
                  {selected.hadDrops ? "RECOVERED" : "NO DROPS"}
                </span>
                <span style={{ fontSize: "0.52rem", fontWeight: 700, marginTop: "4px", opacity: 0.9 }}>
                  LIVE TO THE END
                </span>
              </div>
            </div>

            {/* Timeline Axis */}
            <div
              style={{
                borderTop: "1px solid rgba(255,255,255,0.18)",
                paddingTop: "10px",
                marginBottom: "14px",
                display: "grid",
                gridTemplateColumns: "140px 1fr",
                alignItems: "center",
              }}
            >
              <span />
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "0.68rem",
                  color: "var(--text-muted)",
                  fontFamily: "monospace",
                }}
              >
                <span>{formatShortTime(selected.startedAt)}</span>
                <span>{formatShortTime(midTime)}</span>
                <span>{formatShortTime(selected.endedAt)}</span>
              </div>
            </div>

            {/* THE STREAM Row */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "140px 1fr",
                gap: "12px",
                alignItems: "center",
                marginBottom: "20px",
              }}
            >
              <span style={{ fontSize: "0.7rem", fontFamily: "monospace", color: "var(--text-secondary)" }}>
                THE STREAM
              </span>
              <div>
                <div style={{ height: "22px", background: "#f4f4f0", borderRadius: "2px" }} />
                <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)", marginTop: "6px" }}>
                  {formatLongDuration(selected.durationSeconds)} streamed
                </div>
              </div>
            </div>

            {/* NETWORKS USED */}
            <div
              style={{
                borderTop: "1px solid var(--border-subtle)",
                paddingTop: "14px",
                marginBottom: "18px",
              }}
            >
              <div
                style={{
                  fontSize: "0.68rem",
                  fontFamily: "monospace",
                  color: "var(--text-muted)",
                  marginBottom: "12px",
                }}
              >
                NETWORKS USED: {selected.links.length}
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                {selected.links.map((lk, idx) => (
                  <div
                    key={lk.id}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "140px 1fr",
                      gap: "12px",
                      alignItems: "start",
                    }}
                  >
                    <div style={{ paddingTop: "8px" }}>
                      <div
                        style={{
                          fontSize: "0.72rem",
                          fontFamily: "monospace",
                          color: "var(--text-primary)",
                          fontWeight: 600,
                        }}
                      >
                        {lk.displayName.toUpperCase()}
                      </div>
                      {lk.networkName && lk.networkName !== lk.displayName && (
                        <div style={{ fontSize: "0.68rem", color: "var(--text-muted)" }}>
                          {lk.networkName}
                        </div>
                      )}
                    </div>
                    <div>
                      <LinkTimelineSvg
                        link={lk}
                        color={linkBarColor(lk, idx)}
                        maxMbps={maxLinkMbps}
                      />
                      <div
                        style={{
                          fontSize: "0.72rem",
                          color: "var(--text-secondary)",
                          marginTop: "4px",
                        }}
                      >
                        {lk.awaySeconds > 3
                          ? `away ${formatLongDuration(lk.awaySeconds)}`
                          : "no problems seen"}{" "}
                        · {formatDataUsage(lk.usedBytes)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* DESTINATIONS */}
            <div
              style={{
                borderTop: "1px solid var(--border-subtle)",
                paddingTop: "14px",
              }}
            >
              <div
                style={{
                  fontSize: "0.68rem",
                  fontFamily: "monospace",
                  color: "var(--text-muted)",
                  marginBottom: "12px",
                }}
              >
                DESTINATIONS: {selected.destinations.length} OF {selected.destinations.length} LIVE TO THE END
              </div>

              {selected.destinations.length === 0 ? (
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
                  No external platforms switched on during this broadcast.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {selected.destinations.map((d) => (
                    <div
                      key={d.id}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "140px 1fr",
                        gap: "12px",
                        alignItems: "center",
                      }}
                    >
                      <span
                        style={{
                          fontSize: "0.72rem",
                          fontFamily: "monospace",
                          color: "var(--text-primary)",
                        }}
                      >
                        {(d.name || d.platform).toUpperCase()}
                      </span>
                      <div>
                        <div style={{ height: "9px", background: "#71717a", borderRadius: "2px" }} />
                        <div
                          style={{
                            fontSize: "0.72rem",
                            color: "var(--text-secondary)",
                            marginTop: "4px",
                          }}
                        >
                          live {formatLongDuration(d.liveSeconds)}
                          {d.videoFormat === "vertical_fit"
                            ? " · 9:16 Fit"
                            : d.videoFormat === "vertical_crop"
                            ? " · 9:16 Crop"
                            : ""}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Bottom Summary Line */}
            <div
              style={{
                marginTop: "18px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "0.84rem",
                fontWeight: 600,
              }}
            >
              <span
                style={{
                  width: "8px",
                  height: "8px",
                  background: "#22c55e",
                  display: "inline-block",
                }}
              />
              <span>
                {selected.destinations.length > 0
                  ? `${formatDestList(selected)} to the end.`
                  : "Bonded broadcast completed cleanly."}
              </span>
            </div>
          </div>

          {/* Editorial Light Footer Bar */}
          <div
            style={{
              background: "#f4f4ec",
              color: "#18181b",
              padding: "11px 28px",
              display: "flex",
              justifyContent: "space-between",
              fontSize: "0.68rem",
              fontFamily: "monospace",
              fontWeight: 700,
              letterSpacing: "0.06em",
            }}
          >
            <span>
              STREAMED BY {(selected.organizationName || "MULTI-STREAMS").toUpperCase()}
            </span>
            <span>GENERATED BY MULTI-STREAMS</span>
          </div>
        </div>
      )}
    </>
  );
}
