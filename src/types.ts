/**
 * Shared types and constants for logcat-mcp
 */

// ── Priority levels (unified across platforms) ──────────────────────

export type Priority = "verbose" | "debug" | "info" | "warn" | "error" | "fatal";

export const PRIORITY_ORDER: Record<Priority, number> = {
  verbose: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

/** Map Android single-letter codes to our unified priority */
export const ANDROID_PRIORITY_MAP: Record<string, Priority> = {
  V: "verbose",
  D: "debug",
  I: "info",
  W: "warn",
  E: "error",
  F: "fatal",
  S: "fatal", // silent treated as fatal
};

/** Map iOS messageType strings to our unified priority */
export const IOS_PRIORITY_MAP: Record<string, Priority> = {
  Default: "info",
  Notice: "info",
  Info: "info",
  Debug: "debug",
  Error: "error",
  Fault: "fatal",
  Warning: "warn",
};

// ── Platform ────────────────────────────────────────────────────────

export type Platform = "android" | "ios";

// ── Log entry ───────────────────────────────────────────────────────

export interface LogEntry {
  /** Unique auto-incrementing ID */
  id: number;
  /** ISO timestamp string */
  timestamp: string;
  /** Unified priority level */
  priority: Priority;
  /** Tag (Android) or subsystem/category (iOS) */
  tag: string;
  /** The log message body */
  message: string;
  /** Process ID */
  pid: number;
  /** Thread ID (0 if unavailable) */
  tid: number;
  /** Source platform */
  platform: Platform;
  /** Device identifier (serial / UDID) */
  deviceId: string;
}

// ── Device info ─────────────────────────────────────────────────────

export interface DeviceInfo {
  id: string;
  name: string;
  platform: Platform;
  state: "connected" | "booted" | "offline" | "unauthorized";
  /** e.g. "emulator-5554", "iPhone 15", UDID, etc. */
  details?: string;
}

// ── Log provider interface ──────────────────────────────────────────

export type LogCallback = (entry: LogEntry) => void;

export interface LogProvider {
  /** Platform this provider handles */
  platform: Platform;

  /** List available devices for this platform */
  listDevices(): Promise<DeviceInfo[]>;

  /**
   * Start streaming logs from a device.
   * @param deviceId - Device serial / UDID / "booted"
   * @param onLog - Callback invoked for each parsed log entry
   * @param options - Optional filters applied at the source level
   */
  startStreaming(
    deviceId: string,
    onLog: LogCallback,
    options?: StreamOptions,
  ): Promise<void>;

  /** Stop streaming for a specific device */
  stopStreaming(deviceId: string): Promise<void>;

  /** Stop all active streams */
  stopAll(): Promise<void>;

  /** Whether we are currently streaming from a device */
  isStreaming(deviceId: string): boolean;

  /** Clear the on-device log buffer (if supported) */
  clearDeviceLogs?(deviceId: string): Promise<void>;
}

export interface StreamOptions {
  /** Minimum priority to include */
  minPriority?: Priority;
  /** Filter by tag / subsystem (exact or substring) */
  tags?: string[];
  /** Filter by process name or PID */
  process?: string;
}

// ── Constants ───────────────────────────────────────────────────────

/** Default maximum entries held in the ring buffer */
export const DEFAULT_BUFFER_SIZE = 10_000;

/** Android threadtime regex */
export const ANDROID_THREADTIME_RE =
  /^(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFS])\s+(.+?)\s*:\s(.*)$/;

/** Lines to skip from adb logcat output */
export const ANDROID_SKIP_RE = /^-+\s+beginning of\s+/;
