/**
 * Android log provider — streams and parses `adb logcat` output.
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  type LogProvider,
  type LogCallback,
  type DeviceInfo,
  type StreamOptions,
  type LogEntry,
  type Priority,
  ANDROID_THREADTIME_RE,
  ANDROID_SKIP_RE,
  ANDROID_PRIORITY_MAP,
  PRIORITY_ORDER,
} from "./types.js";

const execFileAsync = promisify(execFile);

let nextId = 1;

export class AndroidLogProvider implements LogProvider {
  readonly platform = "android" as const;
  private streams = new Map<string, ChildProcess>();

  // ── Device discovery ────────────────────────────────────────────

  async listDevices(): Promise<DeviceInfo[]> {
    try {
      const { stdout } = await execFileAsync("adb", ["devices", "-l"]);
      const devices: DeviceInfo[] = [];

      for (const line of stdout.split("\n")) {
        // e.g. "emulator-5554          device product:sdk_gphone64 model:sdk_gphone64 ..."
        const match = line.match(
          /^(\S+)\s+(device|offline|unauthorized|no permissions)\b(.*)$/,
        );
        if (!match) continue;

        const [, serial, state, rest] = match;
        const modelMatch = rest.match(/model:(\S+)/);
        const name = modelMatch ? modelMatch[1].replace(/_/g, " ") : serial;

        devices.push({
          id: serial,
          name,
          platform: "android",
          state: state === "device" ? "connected" : (state as DeviceInfo["state"]),
          details: rest.trim() || undefined,
        });
      }

      return devices;
    } catch {
      // adb not installed or not running
      return [];
    }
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

    const args: string[] = ["-s", deviceId, "logcat", "-v", "threadtime"];

    // Apply priority filter at the source level
    if (options?.minPriority) {
      const letter = this.priorityToLetter(options.minPriority);
      if (options?.tags?.length) {
        // Tag-specific priority filters
        for (const tag of options.tags) {
          args.push(`${tag}:${letter}`);
        }
        args.push("*:S"); // silence everything else
      } else {
        args.push(`*:${letter}`);
      }
    } else if (options?.tags?.length) {
      for (const tag of options.tags) {
        args.push(`${tag}:V`);
      }
      args.push("*:S");
    }

    const proc = spawn("adb", args, { stdio: ["ignore", "pipe", "pipe"] });
    this.streams.set(deviceId, proc);

    let buffer = "";

    proc.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!; // keep incomplete line

      for (const line of lines) {
        if (!line.trim() || ANDROID_SKIP_RE.test(line)) continue;

        const entry = this.parseLine(line, deviceId);
        if (!entry) continue;

        // Apply process filter (not supported natively on older adb)
        if (options?.process) {
          const proc = options.process;
          if (
            entry.pid.toString() !== proc &&
            !entry.tag.toLowerCase().includes(proc.toLowerCase())
          ) {
            continue;
          }
        }

        // Double-check priority if needed
        if (options?.minPriority) {
          if (PRIORITY_ORDER[entry.priority] < PRIORITY_ORDER[options.minPriority]) {
            continue;
          }
        }

        onLog(entry);
      }
    });

    proc.stderr!.on("data", (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) {
        console.error(`[android:${deviceId}] ${msg}`);
      }
    });

    proc.on("close", (code) => {
      this.streams.delete(deviceId);
      if (code !== null && code !== 0) {
        console.error(`[android:${deviceId}] logcat exited with code ${code}`);
      }
    });

    proc.on("error", (err) => {
      this.streams.delete(deviceId);
      console.error(`[android:${deviceId}] spawn error: ${err.message}`);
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

  // ── Clear device buffer ─────────────────────────────────────────

  async clearDeviceLogs(deviceId: string): Promise<void> {
    await execFileAsync("adb", ["-s", deviceId, "logcat", "-c"]);
  }

  // ── Parsing ─────────────────────────────────────────────────────

  private parseLine(line: string, deviceId: string): LogEntry | null {
    const m = ANDROID_THREADTIME_RE.exec(line);
    if (!m) return null;

    const [, date, time, pidStr, tidStr, priorityChar, tag, message] = m;
    const priority = ANDROID_PRIORITY_MAP[priorityChar] ?? "info";

    // Build an ISO-ish timestamp (year is not in logcat, use current year)
    const year = new Date().getFullYear();
    const timestamp = `${year}-${date}T${time}`;

    return {
      id: nextId++,
      timestamp,
      priority,
      tag: tag.trim(),
      message,
      pid: parseInt(pidStr, 10),
      tid: parseInt(tidStr, 10),
      platform: "android",
      deviceId,
    };
  }

  private priorityToLetter(p: Priority): string {
    const map: Record<Priority, string> = {
      verbose: "V",
      debug: "D",
      info: "I",
      warn: "W",
      error: "E",
      fatal: "F",
    };
    return map[p];
  }
}
