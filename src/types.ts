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
  defaultDisplayName?: string;
  networkName: string;
  type: LinkType;
  ip: string;
  enabled: boolean;
  status: "ready" | "carrying" | "dropped" | "disabled";
  uploadMbps: number;
  usedBytes: number;
  sharePercent: number;
  capMbps?: number | null;
  reachable?: boolean | null;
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
  clientId?: string;
  organizationName: string;
  streamKey: string;
  mode: "local" | "bonded";
  preventSleep: boolean;
  relay: RelayConfig;
  pauseSlate: PauseSlateConfig;
  disabledLinkIds: string[];
  linkNames?: Record<string, string>;
  linkCaps?: Record<string, number>;
  destinations: Destination[];
}

export interface DestinationRuntimeStatus {
  status: "connecting" | "live" | "error";
  bitrateMbps: number;
  errorCode?: string | null;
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
  cloudHoldActive?: boolean;
  cloudHoldSecondsRemaining?: number;
  relayError?: string | null;
  destinationStatuses: Record<string, DestinationRuntimeStatus>;
  logs: LogEntry[];
}

export interface StreamReportLink {
  id: string;
  displayName: string;
  networkName: string;
  type: LinkType;
  usedBytes: number;
  awaySeconds: number;
  samples: number[]; // >= 0 Mbps carrying, -1 when away/disconnected
}

export interface StreamReportDestination {
  id: string;
  name: string;
  platform: PlatformType;
  videoFormat?: VideoFormat;
  liveSeconds: number;
}

export interface StreamReport {
  id: string;
  startedAt: number;
  endedAt: number;
  durationSeconds: number;
  organizationName: string;
  hadDrops: boolean;
  totalUsedBytes: number;
  links: StreamReportLink[];
  destinations: StreamReportDestination[];
}

export interface InitialAppState {
  config: AppConfig;
  engine: EngineState;
  network: NetworkSnapshot;
  reports?: StreamReport[];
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
  renameLink?: (
    linkId: string,
    customName: string
  ) => Promise<{ config: AppConfig; network: NetworkSnapshot }>;
  setLinkCap?: (
    linkId: string,
    capValue: number | "off" | null
  ) => Promise<{ config: AppConfig; network: NetworkSnapshot }>;
  resetLinkUsage: () => Promise<NetworkSnapshot>;
  stopBroadcast: () => Promise<EngineState>;
  pickSlateFile: () => Promise<PauseSlateConfig | null>;
  testRelay: (relayCfg: RelayConfig) => Promise<{ ok: boolean; message: string }>;
  getReports?: () => Promise<StreamReport[]>;
  deleteReport?: (id: string) => Promise<StreamReport[]>;
  onNetworkUpdate: (cb: (snapshot: NetworkSnapshot) => void) => () => void;
  onEngineState: (cb: (state: EngineState) => void) => () => void;
  onAlert: (cb: (alert: AppAlert) => void) => () => void;
  onReportCreated?: (cb: (report: StreamReport) => void) => () => void;
}

declare global {
  interface Window {
    multiStreamsAPI?: MultiStreamsBridge;
  }
}
