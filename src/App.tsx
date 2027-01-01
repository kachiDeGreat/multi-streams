import { useEffect, useRef, useState } from "react";
import { Radio, BarChart3, Send, FileBarChart2, Settings, HelpCircle, AlertTriangle } from "lucide-react";
import toast, { Toaster } from "react-hot-toast";
import type {
  AppConfig,
  Destination,
  EngineState,
  LinkHistoryPoint,
  NetworkLink,
  NetworkSnapshot,
  RelayConfig,
  StreamReport,
} from "./types";
import { LiveView } from "./views/LiveView";
import { LinksView } from "./views/LinksView";
import { DestinationsView } from "./views/DestinationsView";
import { ReportsView } from "./views/ReportsView";
import { SettingsView } from "./views/SettingsView";
import { HelpView } from "./views/HelpView";
import styles from "./styles/AppShell.module.css";

type NavTab = "live" | "links" | "destinations" | "reports" | "settings" | "help";

const LOCAL_STORAGE_KEY = "multi_streams_desktop_preview_config_v2";

const INITIAL_CONFIG: AppConfig = {
  organizationName: "Multi-Streams",
  streamKey: "stream",
  mode: "local",
  preventSleep: true,
  relay: { host: "", srtlaPort: 5000, apiPort: 8090, apiToken: "" },
  pauseSlate: { enabled: true, mode: "standard", filePath: "", fileName: "" },
  disabledLinkIds: [],
  linkNames: {},
  linkCaps: {},
  destinations: [],
};

const PREVIEW_LINKS: NetworkLink[] = [
  {
    id: "wlan0",
    name: "wlan0",
    displayName: "Wi-Fi",
    networkName: "Wi-Fi",
    type: "wifi",
    ip: "192.168.1.42",
    enabled: true,
    status: "ready",
    uploadMbps: 0,
    usedBytes: 0,
    sharePercent: 34,
  },
  {
    id: "usb0",
    name: "usb0",
    displayName: "USB Internet 1",
    networkName: "USB Modem",
    type: "usb_dongle",
    ip: "192.168.42.18",
    enabled: true,
    status: "ready",
    uploadMbps: 0,
    usedBytes: 0,
    sharePercent: 33,
  },
  {
    id: "enp3s0",
    name: "enp3s0",
    displayName: "LAN cable",
    networkName: "Wired connection 1",
    type: "ethernet",
    ip: "10.0.0.15",
    enabled: true,
    status: "ready",
    uploadMbps: 0,
    usedBytes: 0,
    sharePercent: 33,
  },
];

function loadPreviewConfig(): AppConfig {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        ...INITIAL_CONFIG,
        ...parsed,
        relay: { ...INITIAL_CONFIG.relay, ...(parsed.relay || {}) },
        pauseSlate: { ...INITIAL_CONFIG.pauseSlate, ...(parsed.pauseSlate || {}) },
        destinations: Array.isArray(parsed.destinations) ? parsed.destinations : [],
      };
    }
  } catch {
    // ignore
  }
  return INITIAL_CONFIG;
}

function formatDuration(totalSec: number) {
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, "0")).join(":");
}

export function App() {
  const isElectron = typeof window !== "undefined" && Boolean(window.multiStreamsAPI);

  const [tab, setTab] = useState<NavTab>("live");
  const [config, setConfig] = useState<AppConfig>(() =>
    isElectron ? INITIAL_CONFIG : loadPreviewConfig()
  );
  const [version, setVersion] = useState("1.1.0");
  const [reports, setReports] = useState<StreamReport[]>([]);

  const [engine, setEngine] = useState<EngineState>({
    isLive: false,
    mode: "local",
    durationSeconds: 0,
    sendingMbps: 0,
    activeStreamKey: "stream",
    ingestUrl: "rtmp://127.0.0.1/live",
    srtlaAvailable: false,
    destinationStatuses: {},
    logs: [],
  });

  const [network, setNetwork] = useState<NetworkSnapshot>({
    links: PREVIEW_LINKS,
    totalMbps: 0,
    totalUsedBytes: 0,
    history90s: [],
    history15m: [],
  });

  const [simLive, setSimLive] = useState(false);
  const simHistoryRef = useRef<LinkHistoryPoint[]>([]);

  // Persist browser-preview config locally
  const persistPreviewConfig = (next: AppConfig) => {
    if (!isElectron) {
      try {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
    }
  };

  // Electron IPC lifecycle
  useEffect(() => {
    const api = window.multiStreamsAPI;
    if (!api) return;

    api.getInitialState().then((init) => {
      setConfig(init.config);
      setEngine(init.engine);
      setNetwork(init.network);
      setReports(init.reports || []);
      setVersion(init.version);
    });

    const unsubNet = api.onNetworkUpdate((snap) => setNetwork(snap));
    const unsubEng = api.onEngineState((st) => setEngine(st));
    const unsubRep = api.onReportCreated
      ? api.onReportCreated((report) => {
          setReports((prev) => [report, ...prev.filter((r) => r.id !== report.id)]);
          toast.success("Stream Report generated — view it in the Reports tab!", {
            duration: 5000,
          });
        })
      : () => {};
    const unsubAlert = api.onAlert((alert) => {
      if (alert.severity === "error") {
        toast.error(`${alert.title} — ${alert.body}`, { duration: 7000 });
      } else if (alert.severity === "success") {
        toast.success(`${alert.title} — ${alert.body}`, { duration: 5000 });
      } else {
        toast(`${alert.title}: ${alert.body}`, { icon: "⚠️", duration: 6000 });
      }
    });

    return () => {
      unsubNet();
      unsubEng();
      unsubRep();
      unsubAlert();
    };
  }, []);

  // Browser-preview live telemetry simulation (only runs when NOT inside Electron)
  useEffect(() => {
    if (isElectron) return;

    const timer = setInterval(() => {
      const now = Date.now();
      setNetwork((prev) => {
        const updatedLinks = prev.links.map((l, idx) => {
          if (!l.enabled) {
            return { ...l, uploadMbps: 0, status: "disabled" as const };
          }
          // Strictly measure STREAM traffic only — 0 Mbps and 0 MB added when not live!
          if (!simLive) {
            return { ...l, uploadMbps: 0, status: "ready" as const };
          }
          const base = idx === 0 ? 2.2 : idx === 1 ? 1.9 : 1.7;
          const jitter = (Math.random() - 0.5) * 0.7;
          const mbps = Number(Math.max(0.4, base + jitter).toFixed(2));
          const deltaBytes = Math.round((mbps * 1_000_000) / 8);

          return {
            ...l,
            uploadMbps: mbps,
            usedBytes: (l.usedBytes || 0) + deltaBytes,
            status: "carrying" as const,
          };
        });

        const total = Number(
          updatedLinks.reduce((s, l) => s + (l.enabled ? l.uploadMbps : 0), 0).toFixed(2)
        );
        const totalUsedBytes = updatedLinks.reduce((s, l) => s + (l.usedBytes || 0), 0);

        const withShares = updatedLinks.map((l) => ({
          ...l,
          sharePercent:
            !l.enabled
              ? 0
              : total > 0
              ? Math.round((l.uploadMbps / total) * 100)
              : Math.round(100 / Math.max(1, updatedLinks.filter((x) => x.enabled).length)),
        }));

        const perLinkMbps: Record<string, number> = {};
        for (const l of withShares) {
          if (l.enabled) perLinkMbps[l.id] = l.uploadMbps;
        }

        const nextHistory = [
          ...simHistoryRef.current,
          { timestamp: now, totalMbps: total, perLinkMbps },
        ].slice(-90);
        simHistoryRef.current = nextHistory;

        return {
          links: withShares,
          totalMbps: total,
          totalUsedBytes,
          history90s: nextHistory,
          history15m: nextHistory,
        };
      });

      setEngine((prev) => {
        if (!simLive) {
          return {
            ...prev,
            isLive: false,
            durationSeconds: 0,
            sendingMbps: 0,
            destinationStatuses: {},
          };
        }
        const statuses: EngineState["destinationStatuses"] = {};
        const total =
          simHistoryRef.current[simHistoryRef.current.length - 1]?.totalMbps ?? 5.6;
        for (const d of config.destinations) {
          if (d.enabled) {
            statuses[d.id] = { status: "live", bitrateMbps: Number(total.toFixed(1)) };
          }
        }
        return {
          ...prev,
          isLive: true,
          durationSeconds: prev.durationSeconds + 1,
          sendingMbps: Number(total.toFixed(1)),
          destinationStatuses: statuses,
        };
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isElectron, simLive, config.destinations]);

  // Handlers
  const handleUpdateConfig = async (patch: Partial<AppConfig>) => {
    const merged: AppConfig = {
      ...config,
      ...patch,
      relay: patch.relay ? { ...config.relay, ...patch.relay } : config.relay,
      pauseSlate: patch.pauseSlate
        ? { ...config.pauseSlate, ...patch.pauseSlate }
        : config.pauseSlate,
    };
    setConfig(merged);
    persistPreviewConfig(merged);
    if (window.multiStreamsAPI) {
      await window.multiStreamsAPI.updateConfig(patch);
    }
    toast.success("Settings saved");
  };

  const handleSaveDestination = async (dest: Destination) => {
    const exists = config.destinations.some((d) => d.id === dest.id);
    const nextDests = exists
      ? config.destinations.map((d) => (d.id === dest.id ? dest : d))
      : [...config.destinations, dest];

    const nextCfg = { ...config, destinations: nextDests };
    setConfig(nextCfg);
    persistPreviewConfig(nextCfg);

    if (window.multiStreamsAPI) {
      const res = await window.multiStreamsAPI.saveDestinations(nextDests);
      setConfig(res.config);
      setEngine(res.engine);
    }
    toast.success(`${dest.name} saved`);
  };

  const handleDeleteDestination = async (id: string) => {
    const nextDests = config.destinations.filter((d) => d.id !== id);
    const nextCfg = { ...config, destinations: nextDests };
    setConfig(nextCfg);
    persistPreviewConfig(nextCfg);

    if (window.multiStreamsAPI) {
      const res = await window.multiStreamsAPI.saveDestinations(nextDests);
      setConfig(res.config);
      setEngine(res.engine);
    }
    toast.success("Destination deleted");
  };

  const handleToggleDestination = async (id: string) => {
    const target = config.destinations.find((d) => d.id === id);
    if (!target) return;

    if (!target.enabled && !target.streamKey.trim()) {
      toast.error(`Add a stream key for ${target.name} first`);
      setTab("destinations");
      return;
    }

    const willEnable = !target.enabled;
    const nextDests = config.destinations.map((d) =>
      d.id === id ? { ...d, enabled: willEnable } : d
    );
    const nextCfg = { ...config, destinations: nextDests };
    setConfig(nextCfg);
    persistPreviewConfig(nextCfg);

    if (window.multiStreamsAPI) {
      const res = await window.multiStreamsAPI.saveDestinations(nextDests);
      setConfig(res.config);
      setEngine(res.engine);
    }

    if (engine.isLive) {
      toast.success(
        willEnable ? `Starting ${target.name}...` : `${target.name} stopped`
      );
    }
  };

  const handleToggleLink = async (linkId: string, enabled: boolean) => {
    if (window.multiStreamsAPI) {
      const snap = await window.multiStreamsAPI.toggleLink(linkId, enabled);
      setNetwork(snap);
    } else {
      setNetwork((prev) => ({
        ...prev,
        links: prev.links.map((l) =>
          l.id === linkId ? { ...l, enabled, status: enabled ? "ready" : "disabled" } : l
        ),
      }));
    }
  };

  const handleRenameLink = async (linkId: string, customName: string) => {
    if (window.multiStreamsAPI?.renameLink) {
      const res = await window.multiStreamsAPI.renameLink(linkId, customName);
      setConfig(res.config);
      setNetwork(res.network);
    } else {
      const nextNames = { ...(config.linkNames || {}) };
      if (customName) nextNames[linkId] = customName;
      else delete nextNames[linkId];
      const nextCfg = { ...config, linkNames: nextNames };
      setConfig(nextCfg);
      persistPreviewConfig(nextCfg);
      setNetwork((prev) => ({
        ...prev,
        links: prev.links.map((l) =>
          l.id === linkId
            ? { ...l, displayName: customName || l.defaultDisplayName || l.name }
            : l
        ),
      }));
    }
  };

  const handleSetLinkCap = async (linkId: string, capValue: number | "off" | null) => {
    if (window.multiStreamsAPI?.setLinkCap) {
      const res = await window.multiStreamsAPI.setLinkCap(linkId, capValue);
      setConfig(res.config);
      setNetwork(res.network);
    } else {
      const nextCaps = { ...(config.linkCaps || {}) };
      const disabled = new Set(config.disabledLinkIds || []);
      if (capValue === "off") {
        disabled.add(linkId);
      } else {
        disabled.delete(linkId);
        if (capValue && capValue > 0) nextCaps[linkId] = capValue;
        else delete nextCaps[linkId];
      }
      const nextCfg = { ...config, disabledLinkIds: Array.from(disabled), linkCaps: nextCaps };
      setConfig(nextCfg);
      persistPreviewConfig(nextCfg);
      setNetwork((prev) => ({
        ...prev,
        links: prev.links.map((l) =>
          l.id === linkId
            ? {
                ...l,
                enabled: capValue !== "off",
                status: capValue === "off" ? "disabled" : simLive ? "carrying" : "ready",
                capMbps: capValue === "off" ? l.capMbps : capValue,
              }
            : l
        ),
      }));
    }
  };

  const handleResetLinkUsage = async () => {
    if (window.multiStreamsAPI) {
      const snap = await window.multiStreamsAPI.resetLinkUsage();
      setNetwork(snap);
    } else {
      setNetwork((prev) => ({
        ...prev,
        totalUsedBytes: 0,
        links: prev.links.map((l) => ({ ...l, usedBytes: 0 })),
      }));
    }
    toast.success("Data usage counters reset to 0 MB");
  };

  const handleStopBroadcast = async () => {
    if (window.multiStreamsAPI) {
      const st = await window.multiStreamsAPI.stopBroadcast();
      setEngine(st);
    } else {
      setSimLive(false);
    }
    toast("Broadcast stopped", { icon: "⏹️" });
  };

  const handlePickSlateFile = async () => {
    if (window.multiStreamsAPI) {
      const slate = await window.multiStreamsAPI.pickSlateFile();
      if (slate) {
        setConfig((c) => ({ ...c, pauseSlate: slate }));
        toast.success(`Holding video set to ${slate.fileName}`);
      }
    } else {
      const nextSlate = {
        enabled: true,
        mode: "custom" as const,
        filePath: "/videos/standby-video.mp4",
        fileName: "standby-video.mp4",
      };
      const nextCfg = { ...config, pauseSlate: nextSlate };
      setConfig(nextCfg);
      persistPreviewConfig(nextCfg);
      toast.success("Custom holding video selected (preview)");
    }
  };

  const handleUpdateSlate = async (patch: Partial<AppConfig["pauseSlate"]>) => {
    const nextSlate = { ...config.pauseSlate, ...patch };
    const nextCfg = { ...config, pauseSlate: nextSlate };
    setConfig(nextCfg);
    persistPreviewConfig(nextCfg);
    if (window.multiStreamsAPI) {
      await window.multiStreamsAPI.updateConfig({ pauseSlate: nextSlate });
    }
  };

  const handleTestRelay = async (relay: RelayConfig) => {
    if (window.multiStreamsAPI) {
      return window.multiStreamsAPI.testRelay(relay);
    }
    if (!relay.host) {
      return { ok: false, message: "Enter a Cloud Relay IP or domain first." };
    }
    return {
      ok: true,
      message: `Relay host ${relay.host} configured (test in Electron).`,
    };
  };

  return (
    <div className={styles.shell}>
      <Toaster
        position="bottom-right"
        toastOptions={{
          style: {
            background: "#141417",
            color: "#f5f5f7",
            border: "1px solid rgba(255,255,255,0.14)",
            fontSize: "0.82rem",
          },
        }}
      />

      {/* Top Status Bar */}
      <header className={styles.topBar}>
        <div className={styles.topLeft}>
          <div className={styles.brand}>
            <div className={styles.brandMark}>M</div>
            <span className={styles.brandName}>
              MULTI<span className={styles.brandSlash}>/</span>STREAMS
            </span>
          </div>

          <div
            className={`${styles.statusPill} ${
              engine.isLive ? styles.statusPillLive : ""
            }`}
          >
            <span
              className={`${styles.statusSquare} ${
                engine.isLive ? styles.statusSquareLive : styles.statusSquareReady
              }`}
            />
            {engine.isLive ? "LIVE" : "READY"}
          </div>

          {engine.isLive && (
            <div className={styles.topMetrics}>
              <div className={styles.topMetricItem}>
                <span className={styles.topMetricLabel}>LIVE FOR</span>
                <span className={styles.topMetricValue}>
                  {formatDuration(engine.durationSeconds)}
                </span>
              </div>
              <div className={styles.topMetricItem}>
                <span className={styles.topMetricLabel}>SENDING</span>
                <span className={styles.topMetricValue}>
                  {(network.totalMbps > 0 ? network.totalMbps : engine.sendingMbps).toFixed(1)} Mbps
                </span>
              </div>
            </div>
          )}
        </div>

        <div className={styles.topRight}>
          {!isElectron && (
            <button
              type="button"
              className={styles.demoButton}
              onClick={() => setSimLive((v) => !v)}
            >
              {simLive ? "Preview: Stop Sim" : "Preview: Simulate Live"}
            </button>
          )}

          {engine.isLive ? (
            <button
              type="button"
              className={styles.stopButton}
              onClick={handleStopBroadcast}
            >
              Stop
            </button>
          ) : (
            <div className={styles.waitingBadge}>
              <span className={styles.statusSquare} />
              WAITING FOR YOUR ENCODER
            </div>
          )}
        </div>
      </header>

      {/* Warning Banner (shown while live) */}
      {engine.isLive && (
        <div className={styles.warningBanner}>
          <span className={styles.warningTag}>
            <AlertTriangle size={13} /> WARNING
          </span>
          <span>
            Keep the laptop open while streaming. Closing it stops the stream.
          </span>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className={styles.body}>
        <aside className={styles.sidebar}>
          <nav className={styles.navGroup}>
            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "live" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("live")}
            >
              <Radio size={15} />
              <span>Live</span>
            </button>

            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "links" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("links")}
            >
              <BarChart3 size={15} />
              <span>Links</span>
            </button>

            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "destinations" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("destinations")}
            >
              <Send size={15} />
              <span>Destinations</span>
            </button>

            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "reports" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("reports")}
            >
              <FileBarChart2 size={15} />
              <span>Reports</span>
            </button>
          </nav>

          <div className={styles.sidebarFooter}>
            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "settings" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("settings")}
            >
              <Settings size={15} />
              <span>Settings</span>
            </button>

            <button
              type="button"
              className={`${styles.navItem} ${
                tab === "help" ? styles.navItemActive : ""
              }`}
              onClick={() => setTab("help")}
            >
              <HelpCircle size={15} />
              <span>Help</span>
            </button>

            <div className={styles.orgMeta}>
              <span className={styles.orgName}>{config.organizationName}</span>
              <span className={styles.appVersion}>Multi-Streams {version}</span>
            </div>
          </div>
        </aside>

        <main className={styles.content}>
          {tab === "live" && (
            <LiveView
              config={config}
              engine={engine}
              network={network}
              onToggleDestination={handleToggleDestination}
              onStopBroadcast={handleStopBroadcast}
              onNavigate={setTab}
            />
          )}

          {tab === "links" && (
            <LinksView
              config={config}
              engine={engine}
              network={network}
              onToggleLink={handleToggleLink}
              onRenameLink={handleRenameLink}
              onSetLinkCap={handleSetLinkCap}
              onResetUsage={handleResetLinkUsage}
            />
          )}

          {tab === "destinations" && (
            <DestinationsView
              config={config}
              engine={engine}
              onSaveDestination={handleSaveDestination}
              onDeleteDestination={handleDeleteDestination}
              onToggleDestination={handleToggleDestination}
              onPickSlateFile={handlePickSlateFile}
              onUpdateSlate={handleUpdateSlate}
            />
          )}

          {tab === "reports" && (
            <ReportsView
              reports={reports}
              onDeleteReport={async (id) => {
                if (window.multiStreamsAPI?.deleteReport) {
                  await window.multiStreamsAPI.deleteReport(id);
                }
                setReports((prev) => prev.filter((r) => r.id !== id));
                toast.success("Report deleted.");
              }}
            />
          )}

          {tab === "settings" && (
            <SettingsView
              config={config}
              engine={engine}
              onUpdateConfig={handleUpdateConfig}
              onTestRelay={handleTestRelay}
            />
          )}

          {tab === "help" && <HelpView config={config} engine={engine} />}
        </main>
      </div>
    </div>
  );
}

export default App;
