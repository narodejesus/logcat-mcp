/**
 * iOS log provider — streams logs from simulators (xcrun simctl log stream)
 * and physical devices (idevicesyslog).
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  type LogProvider,
  type LogCallback,
  type DeviceInfo,
  type StreamOptions,
  type LogEntry,
  IOS_PRIORITY_MAP,
  PRIORITY_ORDER,
} from "./types.js";

const execFileAsync = promisify(execFile);

let nextId = 1;

interface SimulatorDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
  deviceTypeIdentifier?: string;
}

export class IOSLogProvider implements LogProvider {
  readonly platform = "ios" as const;
  private streams = new Map<string, ChildProcess>();

  // ── Device discovery ────────────────────────────────────────────

  async listDevices(): Promise<DeviceInfo[]> {
    const devices: DeviceInfo[] = [];

    // 1. Simulators
    try {
      const { stdout } = await execFileAsync("xcrun", [
        "simctl",
        "list",
        "devices",
        "-j",
      ]);
      const data = JSON.parse(stdout) as {
        devices: Record<string, SimulatorDevice[]>;
      };

      for (const [runtime, sims] of Object.entries(data.devices)) {
        for (const sim of sims) {
          if (!sim.isAvailable) continue;
          const runtimeLabel = runtime.replace(
            /^com\.apple\.CoreSimulator\.SimRuntime\./,
            "",
          ).replace(/-/g, " ");

          devices.push({
            id: sim.udid,
            name: `${sim.name} (${runtimeLabel})`,
            platform: "ios",
            state: sim.state === "Booted" ? "booted" : "offline",
            details: `simulator, ${sim.deviceTypeIdentifier ?? ""}`,
          });
        }
      }
    } catch {
      // xcrun not available (non-macOS or Xcode not installed)
    }

    // 2. Physical devices via idevice_id
    try {
      const { stdout } = await execFileAsync("idevice_id", ["-l"]);
      const udids = stdout.trim().split("\n").filter(Boolean);

      for (const udid of udids) {
        let name = udid;
        try {
          const { stdout: nameOut } = await execFileAsync("ideviceinfo", [
            "-u",
            udid,
            "-k",
            "DeviceName",
          ]);
          name = nameOut.trim() || udid;
        } catch {
          // ideviceinfo may not be available
        }

        devices.push({
          id: udid,
          name,
          platform: "ios",
          state: "connected",
          details: "physical device",
        });
      }
    } catch {
      // libimobiledevice not installed
    }

    return devices;
  }

  // ── Streaming ───────────────────────────────────────────────────

  async startStreaming(
    deviceId: string,
    onLog: LogCallback,
    options?: StreamOptions,
  ): Promise<void> {
    if (this.streams.has(deviceId)) {
      await this.stopStreaming(deviceId);
    }

    // Determine if this is a simulator or physical device
    const isSimulator = await this.isSimulator(deviceId);

    if (isSimulator) {
      await this.startSimulatorStream(deviceId, onLog, options);
    } else {
      await this.startPhysicalDeviceStream(deviceId, onLog, options);
    }
  }

  private async startSimulatorStream(
    deviceId: string,
    onLog: LogCallback,
    options?: StreamOptions,
  ): Promise<void> {
    const args = ["simctl", "spawn", deviceId, "log", "stream", "--style=ndjson"];

    // Level filter
    if (options?.minPriority) {
      // iOS log stream level maps: debug captures all, info skips debug, default skips info+debug
      const level = this.priorityToIOSLevel(options.minPriority);
      args.push(`--level=${level}`);
    } else {
      args.push("--level=debug"); // capture everything by default
    }

    // Predicate filters
    const predicates: string[] = [];
    if (options?.tags?.length) {
      const tagPredicates = options.tags.map(
        (t) => `subsystem CONTAINS "${t}" OR category CONTAINS "${t}"`,
      );
      predicates.push(`(${tagPredicates.join(" OR ")})`);
    }
    if (options?.process) {
      predicates.push(`process == "${options.process}"`);
    }
    if (predicates.length > 0) {
      args.push("--predicate", predicates.join(" AND "));
    }

    const proc = spawn("xcrun", args, { stdio: ["ignore", "pipe", "pipe"] });
    this.streams.set(deviceId, proc);

    let buffer = "";

    proc.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.finished) continue;

          const entry = this.parseNDJSON(obj, deviceId);
          if (!entry) continue;

          // Apply priority filter (double-check)
          if (options?.minPriority) {
            if (PRIORITY_ORDER[entry.priority] < PRIORITY_ORDER[options.minPriority]) {
              continue;
            }
          }

          onLog(entry);
        } catch {
          // Non-JSON line; skip
        }
      }
    });

    proc.stderr!.on("data", (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[ios-sim:${deviceId}] ${msg}`);
    });

    proc.on("close", (code) => {
      this.streams.delete(deviceId);
      if (code !== null && code !== 0) {
        console.error(`[ios-sim:${deviceId}] log stream exited with code ${code}`);
      }
    });

    proc.on("error", (err) => {
      this.streams.delete(deviceId);
      console.error(`[ios-sim:${deviceId}] spawn error: ${err.message}`);
    });
  }

  private async startPhysicalDeviceStream(
    deviceId: string,
    onLog: LogCallback,
    options?: StreamOptions,
  ): Promise<void> {
    const args = ["-u", deviceId, "--no-colors"];

    if (options?.process) {
      args.push("-p", options.process);
    }

    const proc = spawn("idevicesyslog", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.streams.set(deviceId, proc);

    let buffer = "";

    // Regex for idevicesyslog output (iOS 9+ os_trace_relay format)
    const lineRe =
      /^(\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(\S+?)(?:\((\S+)\))?\[(\d+)\]\s+<(\w+)>:\s(.*)$/;

    proc.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) {
        if (!line.trim()) continue;
        if (line.startsWith("[connected:") || line.startsWith("[disconnected:"))
          continue;

        const m = lineRe.exec(line);
        if (!m) continue;

        const [, timestamp, process, sender, pidStr, level, message] = m;
        const priority = IOS_PRIORITY_MAP[level] ?? "info";

        // Apply priority filter
        if (options?.minPriority) {
          if (PRIORITY_ORDER[priority] < PRIORITY_ORDER[options.minPriority]) {
            continue;
          }
        }

        // Apply tag filter on process/sender
        if (options?.tags?.length) {
          const combined = `${process} ${sender ?? ""}`.toLowerCase();
          const match = options.tags.some((t) =>
            combined.includes(t.toLowerCase()),
          );
          if (!match) continue;
        }

        const entry: LogEntry = {
          id: nextId++,
          timestamp: this.parseIOSTimestamp(timestamp),
          priority,
          tag: sender ? `${process}/${sender}` : process,
          message,
          pid: parseInt(pidStr, 10),
          tid: 0,
          platform: "ios",
          deviceId,
        };

        onLog(entry);
      }
    });

    proc.stderr!.on("data", (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[ios-dev:${deviceId}] ${msg}`);
    });

    proc.on("close", (code) => {
      this.streams.delete(deviceId);
      if (code !== null && code !== 0) {
        console.error(`[ios-dev:${deviceId}] idevicesyslog exited with code ${code}`);
      }
    });

    proc.on("error", (err) => {
      this.streams.delete(deviceId);
      console.error(`[ios-dev:${deviceId}] spawn error: ${err.message}`);
    });
  }

  async stopStreaming(deviceId: string): Promise<void> {
    const proc = this.streams.get(deviceId);
    if (proc) {
      proc.kill("SIGTERM");
      this.streams.delete(deviceId);
    }
  }

  async stopAll(): Promise<void> {
    for (const [id] of this.streams) {
      await this.stopStreaming(id);
    }
  }

  isStreaming(deviceId: string): boolean {
    return this.streams.has(deviceId);
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private async isSimulator(deviceId: string): Promise<boolean> {
    if (deviceId === "booted") return true;
    try {
      const { stdout } = await execFileAsync("xcrun", [
        "simctl",
        "list",
        "devices",
        "-j",
      ]);
      const data = JSON.parse(stdout) as {
        devices: Record<string, SimulatorDevice[]>;
      };
      for (const sims of Object.values(data.devices)) {
        if (sims.some((s) => s.udid === deviceId)) return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  private parseNDJSON(
    obj: Record<string, unknown>,
    deviceId: string,
  ): LogEntry | null {
    const messageType = (obj.messageType as string) ?? "Default";
    const priority = IOS_PRIORITY_MAP[messageType] ?? "info";
    const processPath = (obj.processImagePath as string) ?? "";
    const processName = processPath.split("/").pop() ?? "unknown";
    const subsystem = (obj.subsystem as string) ?? "";
    const category = (obj.category as string) ?? "";
    const tag =
      subsystem && category
        ? `${subsystem}:${category}`
        : subsystem || processName;

    return {
      id: nextId++,
      timestamp: (obj.timestamp as string) ?? new Date().toISOString(),
      priority,
      tag,
      message: (obj.eventMessage as string) ?? "",
      pid: (obj.processID as number) ?? 0,
      tid: (obj.threadID as number) ?? 0,
      platform: "ios",
      deviceId,
    };
  }

  private priorityToIOSLevel(
    p: string,
  ): "debug" | "info" | "default" {
    switch (p) {
      case "verbose":
      case "debug":
        return "debug";
      case "info":
        return "info";
      default:
        return "default";
    }
  }

  private parseIOSTimestamp(raw: string): string {
    // Convert "Jan 15 10:30:45.123456" to ISO-ish format
    const year = new Date().getFullYear();
    const d = new Date(`${raw} ${year}`);
    return isNaN(d.getTime()) ? raw : d.toISOString();
  }
}
