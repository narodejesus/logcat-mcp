#!/usr/bin/env node

/**
 * logcat-mcp — MCP server for streaming Android & iOS device logs.
 *
 * Tools:
 *   - list_devices        List connected Android/iOS devices
 *   - start_streaming     Start log capture from a device
 *   - stop_streaming      Stop log capture for a device
 *   - get_logs            Query captured logs with filters
 *   - search_logs         Full-text search across log messages
 *   - get_log_stats       Get summary statistics of captured logs
 *   - clear_logs          Clear the in-memory log buffer
 *   - clear_device_logs   Clear on-device log buffer (Android only)
 *
 * Resources:
 *   - logcat://status              Streaming status overview
 *   - logcat://logs/latest         Most recent 100 log entries
 *   - logcat://logs/errors         Recent error/fatal entries
 *   - logcat://logs/{platform}     Logs filtered by platform
 *   - logcat://device/{deviceId}   Logs from a specific device
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { AndroidLogProvider } from "./android-provider.js";
import { IOSLogProvider } from "./ios-provider.js";
import { LogStore } from "./log-store.js";
import type { LogProvider, Priority, Platform, LogEntry } from "./types.js";

// ── State ─────────────────────────────────────────────────────────

const store = new LogStore();
const androidProvider = new AndroidLogProvider();
const iosProvider = new IOSLogProvider();
const providers: LogProvider[] = [androidProvider, iosProvider];

function getProvider(platform: Platform): LogProvider {
  return platform === "android" ? androidProvider : iosProvider;
}

function formatEntry(e: LogEntry): string {
  const p = e.priority.charAt(0).toUpperCase();
  return `[${e.timestamp}] ${p}/${e.tag} (${e.pid}) [${e.platform}:${e.deviceId}]: ${e.message}`;
}

function formatEntries(entries: LogEntry[]): string {
  if (entries.length === 0) return "No log entries found.";
  return entries.map(formatEntry).join("\n");
}

// ── Server setup ──────────────────────────────────────────────────

const server = new McpServer({
  name: "logcat-mcp",
  version: "1.0.0",
});

// ── Tools ─────────────────────────────────────────────────────────

server.registerTool(
  "list_devices",
  {
    title: "List Devices",
    description:
      "List all connected Android devices/emulators and iOS simulators/physical devices. Returns device ID, name, platform, and state.",
    inputSchema: {
      platform: z
        .enum(["android", "ios", "all"])
        .optional()
        .describe(
          'Filter by platform. Use "all" or omit to list devices from both platforms.',
        ),
    },
  },
  async ({ platform }) => {
    const targetProviders =
      platform && platform !== "all"
        ? [getProvider(platform as Platform)]
        : providers;

    const results = await Promise.all(
      targetProviders.map((p) => p.listDevices()),
    );
    const devices = results.flat();

    if (devices.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No devices found. Make sure adb is running (Android) or Xcode/simulators are set up (iOS).",
          },
        ],
      };
    }

    const lines = devices.map(
      (d) =>
        `${d.platform.toUpperCase()} | ${d.id} | ${d.name} | ${d.state}${d.details ? ` | ${d.details}` : ""}`,
    );

    return {
      content: [
        {
          type: "text",
          text: `Found ${devices.length} device(s):\n\n${lines.join("\n")}`,
        },
      ],
    };
  },
);

server.registerTool(
  "start_streaming",
  {
    title: "Start Log Streaming",
    description:
      'Start capturing logs from a device. Logs are stored in an in-memory buffer and can be queried with get_logs or search_logs. For iOS simulators, use "booted" as the device ID to target the currently booted simulator.',
    inputSchema: {
      platform: z
        .enum(["android", "ios"])
        .describe("The platform of the target device."),
      deviceId: z
        .string()
        .describe(
          'Device serial (Android), UDID (iOS), or "booted" (iOS simulator).',
        ),
      minPriority: z
        .enum(["verbose", "debug", "info", "warn", "error", "fatal"])
        .optional()
        .describe("Minimum log priority to capture. Defaults to all."),
      tags: z
        .array(z.string())
        .optional()
        .describe(
          "Filter by tag (Android) or subsystem (iOS). Only matching entries are captured.",
        ),
      process: z
        .string()
        .optional()
        .describe("Filter by process name or PID."),
    },
  },
  async ({ platform, deviceId, minPriority, tags, process: proc }) => {
    const provider = getProvider(platform as Platform);

    if (provider.isStreaming(deviceId)) {
      return {
        content: [
          {
            type: "text",
            text: `Already streaming from ${platform}:${deviceId}. Stop it first if you want to restart.`,
          },
        ],
      };
    }

    try {
      await provider.startStreaming(deviceId, (entry) => store.push(entry), {
        minPriority: minPriority as Priority | undefined,
        tags,
        process: proc,
      });

      return {
        content: [
          {
            type: "text",
            text: `Started streaming logs from ${platform}:${deviceId}. Use get_logs to retrieve captured entries.`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Failed to start streaming: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "stop_streaming",
  {
    title: "Stop Log Streaming",
    description:
      'Stop capturing logs from a device, or stop all active streams with deviceId "all".',
    inputSchema: {
      platform: z
        .enum(["android", "ios"])
        .optional()
        .describe('Platform. Required unless deviceId is "all".'),
      deviceId: z
        .string()
        .describe(
          'Device ID to stop, or "all" to stop every active stream.',
        ),
    },
  },
  async ({ platform, deviceId }) => {
    if (deviceId === "all") {
      await Promise.all(providers.map((p) => p.stopAll()));
      return {
        content: [
          { type: "text", text: "Stopped all active log streams." },
        ],
      };
    }

    if (!platform) {
      return {
        content: [
          {
            type: "text",
            text: 'Platform is required when deviceId is not "all".',
          },
        ],
        isError: true,
      };
    }

    const provider = getProvider(platform as Platform);
    await provider.stopStreaming(deviceId);

    return {
      content: [
        {
          type: "text",
          text: `Stopped streaming from ${platform}:${deviceId}.`,
        },
      ],
    };
  },
);

server.registerTool(
  "get_logs",
  {
    title: "Get Logs",
    description:
      "Retrieve captured log entries with optional filters. Returns the most recent entries matching the criteria. Use start_streaming first to begin capturing logs.",
    inputSchema: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Maximum number of entries to return (default: 50, max: 1000)."),
      minPriority: z
        .enum(["verbose", "debug", "info", "warn", "error", "fatal"])
        .optional()
        .describe("Minimum priority level to include."),
      platform: z
        .enum(["android", "ios"])
        .optional()
        .describe("Filter by platform."),
      deviceId: z.string().optional().describe("Filter by device ID."),
      tag: z
        .string()
        .optional()
        .describe("Filter by tag/subsystem (substring match, case-insensitive)."),
      afterId: z
        .number()
        .int()
        .optional()
        .describe(
          "Return only entries with ID greater than this (for pagination / polling).",
        ),
      since: z
        .string()
        .optional()
        .describe("Only entries newer than this ISO timestamp."),
    },
  },
  async ({ limit, minPriority, platform, deviceId, tag, afterId, since }) => {
    const entries = store.query({
      limit: limit ?? 50,
      minPriority: minPriority as Priority | undefined,
      platform: platform as Platform | undefined,
      deviceId,
      tag,
      afterId,
      since,
    });

    return {
      content: [
        {
          type: "text",
          text: formatEntries(entries),
        },
      ],
    };
  },
);

server.registerTool(
  "search_logs",
  {
    title: "Search Logs",
    description:
      "Search captured logs by text. Matches against both the message body and tags (case-insensitive substring match).",
    inputSchema: {
      query: z.string().describe("Text to search for in log messages and tags."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Max results (default: 50)."),
      minPriority: z
        .enum(["verbose", "debug", "info", "warn", "error", "fatal"])
        .optional()
        .describe("Minimum priority level."),
      platform: z.enum(["android", "ios"]).optional().describe("Filter by platform."),
      deviceId: z.string().optional().describe("Filter by device ID."),
    },
  },
  async ({ query, limit, minPriority, platform, deviceId }) => {
    const entries = store.query({
      search: query,
      limit: limit ?? 50,
      minPriority: minPriority as Priority | undefined,
      platform: platform as Platform | undefined,
      deviceId,
    });

    return {
      content: [
        {
          type: "text",
          text:
            entries.length === 0
              ? `No logs matching "${query}".`
              : `Found ${entries.length} matching entries:\n\n${formatEntries(entries)}`,
        },
      ],
    };
  },
);

server.registerTool(
  "get_log_stats",
  {
    title: "Log Statistics",
    description:
      "Get summary statistics about captured logs: total count, breakdown by priority, platform, and device.",
    inputSchema: {},
  },
  async () => {
    const s = store.stats();

    const lines = [
      `Total entries: ${s.total}`,
      "",
      "By priority:",
      ...Object.entries(s.byPriority).map(([k, v]) => `  ${k}: ${v}`),
      "",
      "By platform:",
      ...Object.entries(s.byPlatform).map(([k, v]) => `  ${k}: ${v}`),
      "",
      "By device:",
      ...Object.entries(s.byDevice).map(([k, v]) => `  ${k}: ${v}`),
    ];

    // Show active streams
    const activeStreams: string[] = [];
    for (const p of providers) {
      const devices = await p.listDevices();
      for (const d of devices) {
        if (p.isStreaming(d.id)) {
          activeStreams.push(`${d.platform}:${d.id} (${d.name})`);
        }
      }
    }
    if (activeStreams.length > 0) {
      lines.push("", "Active streams:", ...activeStreams.map((s) => `  ${s}`));
    } else {
      lines.push("", "No active streams.");
    }

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  },
);

server.registerTool(
  "clear_logs",
  {
    title: "Clear Log Buffer",
    description:
      "Clear the in-memory log buffer. This does not stop any active streams — new entries will continue to be captured.",
    inputSchema: {},
  },
  async () => {
    const count = store.size;
    store.clear();
    return {
      content: [
        {
          type: "text",
          text: `Cleared ${count} log entries from buffer.`,
        },
      ],
    };
  },
);

server.registerTool(
  "clear_device_logs",
  {
    title: "Clear Device Logs",
    description:
      "Clear the on-device log buffer. Currently supported on Android only (runs `adb logcat -c`).",
    inputSchema: {
      platform: z.enum(["android"]).describe("Platform (currently only Android)."),
      deviceId: z.string().describe("Device serial number."),
    },
  },
  async ({ platform, deviceId }) => {
    const provider = getProvider(platform as Platform);
    if (!provider.clearDeviceLogs) {
      return {
        content: [
          {
            type: "text",
            text: `Clearing device logs is not supported on ${platform}.`,
          },
        ],
        isError: true,
      };
    }

    try {
      await provider.clearDeviceLogs(deviceId);
      return {
        content: [
          {
            type: "text",
            text: `Cleared on-device log buffer for ${platform}:${deviceId}.`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Failed to clear device logs: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  },
);

// ── Resources ─────────────────────────────────────────────────────

server.registerResource(
  "status",
  "logcat://status",
  {
    title: "Streaming Status",
    description: "Overview of active log streams and buffer statistics.",
    mimeType: "application/json",
  },
  async (uri) => {
    const stats = store.stats();
    const activeStreams: Record<string, boolean> = {};

    for (const p of providers) {
      const devices = await p.listDevices();
      for (const d of devices) {
        if (p.isStreaming(d.id)) {
          activeStreams[`${d.platform}:${d.id}`] = true;
        }
      }
    }

    return {
      contents: [
        {
          uri: uri.href,
          text: JSON.stringify(
            { ...stats, activeStreams: Object.keys(activeStreams) },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.registerResource(
  "latest-logs",
  "logcat://logs/latest",
  {
    title: "Latest Logs",
    description: "The most recent 100 captured log entries across all devices.",
    mimeType: "text/plain",
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        text: formatEntries(store.query({ limit: 100 })),
      },
    ],
  }),
);

server.registerResource(
  "error-logs",
  "logcat://logs/errors",
  {
    title: "Error Logs",
    description: "Recent error and fatal log entries.",
    mimeType: "text/plain",
  },
  async (uri) => ({
    contents: [
      {
        uri: uri.href,
        text: formatEntries(
          store.query({ limit: 100, minPriority: "error" }),
        ),
      },
    ],
  }),
);

// Resource template: logs by platform
server.registerResource(
  "platform-logs",
  new ResourceTemplate("logcat://logs/{platform}", { list: undefined }),
  {
    title: "Logs by Platform",
    description: 'Logs filtered by platform ("android" or "ios").',
    mimeType: "text/plain",
  },
  async (uri, { platform }) => ({
    contents: [
      {
        uri: uri.href,
        text: formatEntries(
          store.query({
            limit: 100,
            platform: platform as Platform,
          }),
        ),
      },
    ],
  }),
);

// Resource template: logs by device
server.registerResource(
  "device-logs",
  new ResourceTemplate("logcat://device/{deviceId}", { list: undefined }),
  {
    title: "Logs by Device",
    description: "Logs from a specific device by its ID.",
    mimeType: "text/plain",
  },
  async (uri, { deviceId }) => ({
    contents: [
      {
        uri: uri.href,
        text: formatEntries(
          store.query({ limit: 100, deviceId: deviceId as string }),
        ),
      },
    ],
  }),
);

// ── Main ──────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("logcat-mcp server running on stdio");

  // Graceful shutdown
  const shutdown = async () => {
    console.error("Shutting down...");
    await Promise.all(providers.map((p) => p.stopAll()));
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
