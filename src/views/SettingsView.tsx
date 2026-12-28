import { useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AppConfig, EngineState, RelayConfig } from "../types";
import styles from "../styles/AppShell.module.css";

interface SettingsViewProps {
  config: AppConfig;
  engine: EngineState;
  onUpdateConfig: (patch: Partial<AppConfig>) => void;
  onTestRelay: (relay: RelayConfig) => Promise<{ ok: boolean; message: string }>;
}

export function SettingsView({
  config,
  onUpdateConfig,
}: SettingsViewProps) {
  const [orgName, setOrgName] = useState(config.organizationName);

  const handleSaveOrg = () => {
    onUpdateConfig({
      organizationName: orgName.trim() || "Multi-Streams",
    });
  };

  const regenerateKey = () => {
    const rand = Math.random().toString(36).substring(2, 10);
    onUpdateConfig({ streamKey: `ms-${rand}` });
  };

  return (
    <>
      <div className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Settings</h1>
          <p className={styles.pageSubtitle}>
            Manage your organization name, encoder key, and broadcast
            preferences.
          </p>
        </div>
      </div>

      {/* Organization Name */}
      <div className={styles.card} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div className={styles.fieldGroup}>
          <label className={styles.fieldLabel}>Organization Name</label>
          <div className={styles.copyRow} style={{ marginTop: 0 }}>
            <input
              type="text"
              className={styles.fieldInput}
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
            />
            <button
              type="button"
              className={styles.btnPrimary}
              onClick={handleSaveOrg}
            >
              Save
            </button>
          </div>
        </div>
      </div>

      {/* Local Ingest & Power Settings */}
      <div className={styles.listContainer}>
        <div className={styles.listRow}>
          <div>
            <div className={styles.rowTitle}>Encoder stream key</div>
            <div className={styles.rowSub}>
              Current key: <code>{config.streamKey}</code>
            </div>
          </div>
          <button type="button" className={styles.btnOutline} onClick={regenerateKey}>
            <RefreshCw size={13} /> New key
          </button>
        </div>

        <div className={styles.listRow}>
          <div>
            <div className={styles.rowTitle}>Keep laptop awake while streaming</div>
            <div className={styles.rowSub}>
              Prevents display/system sleep automatically while OBS is live.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.preventSleep}
            className={`${styles.rectToggle} ${
              config.preventSleep ? styles.rectToggleOn : ""
            }`}
            onClick={() => onUpdateConfig({ preventSleep: !config.preventSleep })}
          >
            <span className={styles.rectToggleKnob} />
          </button>
        </div>
      </div>
    </>
  );
}
