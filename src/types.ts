export type PlatformType = "YouTube" | "Facebook" | "Custom";
export type VideoFormat = "landscape" | "vertical_fit" | "vertical_crop";

export interface Destination {
  id: string;
  platform: PlatformType;
  name: string;
  rtmpUrl: string;
  streamKey: string;
  enabled: boolean;
  videoFormat?: VideoFormat;
}

export type LinkType = "ethernet" | "wifi" | "usb_dongle" | "phone_usb" | "mifi" | "other";

export interface NetworkLink {
  id: string;
  name: string;
  displayName: string;
  networkName: string;
  type: LinkType;
  ip: string;
  enabled: boolean;
  status: "ready" | "carrying" | "dropped" | "disabled";
  uploadMbps: number;
  usedBytes: number;
  sharePercent: number;
}

export interface LinkHistoryPoint {
  timestamp: number;
  totalMbps: number;
  perLinkMbps: Record<string, number>;
}

export interface NetworkSnapshot {
  links: NetworkLink[];
  totalMbps: number;
  totalUsedBytes: number;
  history90s: LinkHistoryPoint[];
  history15m: LinkHistoryPoint[];
}

export interface RelayConfig {
  host: string;
  srtlaPort: number;
  apiPort: number;
  apiToken: string;
}

export interface PauseSlateConfig {
  enabled: boolean;
  mode: "standard" | "custom";
  filePath: string;
  fileName: string;
}

export interface AppConfig {
  organizationName: string;
  streamKey: string;
  mode: "local" | "bonded";
  preventSleep: boolean;
  relay: RelayConfig;
  pauseSlate: PauseSlateConfig;
  disabledLinkIds: string[];
  destinations: Destination[];
}

export interface DestinationRuntimeStatus {
  status: "connecting" | "live" | "error";
  bitrateMbps: number;
  error?: string | null;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface EngineState {
  isLive: boolean;
  mode: "local" | "bonded";
  durationSeconds: number;
  sendingMbps: number;
  activeStreamKey: string;
  ingestUrl: string;
  srtlaAvailable: boolean;
  destinationStatuses: Record<string, DestinationRuntimeStatus>;
  logs: LogEntry[];
}

export interface InitialAppState {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  version: string;
  platform: string;
}

export interface AppAlert {
  id: string;
  title: string;
  body: string;
  severity: "warn" | "error" | "success";
}

export interface MultiStreamsBridge {
  getInitialState: () => Promise<InitialAppState>;
  updateConfig: (patch: Partial<AppConfig>) => Promise<AppConfig>;
  saveDestinations: (
    destinations: Destination[]
  ) => Promise<{ config: AppConfig; engine: EngineState }>;
  toggleLink: (linkId: string, enabled: boolean) => Promise<NetworkSnapshot>;
  resetLinkUsage: () => Promise<NetworkSnapshot>;
  stopBroadcast: () => Promise<EngineState>;
  pickSlateFile: () => Promise<PauseSlateConfig | null>;
  testRelay: (relayCfg: RelayConfig) => Promise<{ ok: boolean; message: string }>;
  onNetworkUpdate: (cb: (snapshot: NetworkSnapshot) => void) => () => void;
  onEngineState: (cb: (state: EngineState) => void) => () => void;
  onAlert: (cb: (alert: AppAlert) => void) => () => void;
}

declare global {
  interface Window {
    multiStreamsAPI?: MultiStreamsBridge;
  }
}
