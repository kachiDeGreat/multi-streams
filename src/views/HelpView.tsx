import type { AppConfig, EngineState } from "../types";
import styles from "../styles/AppShell.module.css";

interface HelpViewProps {
  config: AppConfig;
  engine: EngineState;
}

export function HelpView({ config, engine }: HelpViewProps) {
  return (
    <>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Help & Encoder Setup</h1>
          <p className={styles.pageSubtitle}>
            Point OBS Studio or vMix to your local Multi-Streams app using the
            settings below.
          </p>
        </div>
      </div>

      {/* Side-by-side OBS & vMix Cards (Matches frame_13.png) */}
      <div className={styles.helpGrid}>
        <div className={styles.helpCard}>
          <div style={{ fontWeight: 700, fontSize: "1.05rem" }}>OBS Studio</div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>Service</span>
            <span className={styles.helpValue}>Custom...</span>
          </div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>Server</span>
            <span className={styles.helpValue}>{engine.ingestUrl}</span>
          </div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>Stream Key</span>
            <span className={styles.helpValue}>{config.streamKey}</span>
          </div>
        </div>

        <div className={styles.helpCard}>
          <div style={{ fontWeight: 700, fontSize: "1.05rem" }}>vMix</div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>Destination</span>
            <span className={styles.helpValue}>Custom RTMP Server</span>
          </div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>URL</span>
            <span className={styles.helpValue}>{engine.ingestUrl}</span>
          </div>
          <div className={styles.helpRow}>
            <span style={{ color: "var(--text-secondary)" }}>Stream Name</span>
            <span className={styles.helpValue}>{config.streamKey}</span>
          </div>
        </div>
      </div>

      {/* Bonding Checklist */}
      <div className={styles.card}>
        <span className={styles.cardLabel}>HOW TO GET ROCK-SOLID SUNDAY STREAMS</span>
        <ol
          style={{
            margin: "10px 0 0",
            paddingLeft: "18px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            fontSize: "0.82rem",
            color: "var(--text-secondary)",
          }}
        >
          <li>
            Plug in all available networks on your laptop (LAN cable, Wi-Fi,
            USB modem, or phone via USB tethering) and check them in{" "}
            <strong style={{ color: "var(--text-primary)" }}>Links</strong>.
          </li>
          <li>
            Add your YouTube and Facebook stream keys in{" "}
            <strong style={{ color: "var(--text-primary)" }}>Destinations</strong>{" "}
            and switch them ON.
          </li>
          <li>
            Keep your laptop lid open while live. You can toggle destinations ON
            or OFF mid-stream without stopping OBS.
          </li>
          <li>
            When you launch a fresh AWS Lightsail / VPS server for{" "}
            <strong style={{ color: "var(--text-primary)" }}>Bonded Mode</strong>,
            run <code>scripts/setup-bonding-relay.sh</code> on it and enter its
            IP in <strong style={{ color: "var(--text-primary)" }}>Settings</strong>.
          </li>
        </ol>
      </div>
    </>
  );
}
