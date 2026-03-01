# logcat-mcp

MCP server for streaming and querying device logs from **Android** (`adb logcat`) and **iOS** (simulator `log stream` + physical device `idevicesyslog`).

## Prerequisites

- **Node.js** >= 18
- **Android**: `adb` in PATH (Android SDK Platform Tools)
- **iOS Simulators**: Xcode with `xcrun simctl`
- **iOS Physical Devices** (optional): `brew install libimobiledevice`

## Setup

```bash
npm install
npm run build
```

## MCP Client Configuration

### Claude Desktop / OpenCode

Add to your MCP config:

```json
{
  "mcpServers": {
    "logcat": {
      "command": "node",
      "args": ["/absolute/path/to/logcatmcp/build/index.js"]
    }
  }
}
```

## Tools

| Tool | Description |
|------|-------------|
| `list_devices` | List connected Android/iOS devices |
| `start_streaming` | Start capturing logs from a device |
| `stop_streaming` | Stop capturing logs (or stop all with `deviceId: "all"`) |
| `get_logs` | Query captured logs with filters (priority, tag, platform, device, pagination) |
| `search_logs` | Full-text search across log messages and tags |
| `get_log_stats` | Summary statistics (count by priority, platform, device) |
| `clear_logs` | Clear the in-memory log buffer |
| `clear_device_logs` | Clear on-device log buffer (Android only) |

## Resources

| URI | Description |
|-----|-------------|
| `logcat://status` | Active streams and buffer stats (JSON) |
| `logcat://logs/latest` | Most recent 100 log entries |
| `logcat://logs/errors` | Recent error/fatal entries |
| `logcat://logs/{platform}` | Logs filtered by `android` or `ios` |
| `logcat://device/{deviceId}` | Logs from a specific device |

## Usage Example

```
1. list_devices                              → see what's connected
2. start_streaming(platform: "android",
                   deviceId: "emulator-5554") → begin capture
3. get_logs(limit: 20, minPriority: "warn")  → view recent warnings+
4. search_logs(query: "crash")               → find crash-related entries
5. stop_streaming(deviceId: "all")           → stop when done
```

## Architecture

```
src/
  types.ts             Shared types, constants, regex patterns
  android-provider.ts  Android adb logcat streaming + parsing
  ios-provider.ts      iOS simulator/physical device log streaming
  log-store.ts         In-memory ring buffer with query/search/stats
  index.ts             MCP server entry point (tools + resources + stdio transport)
```

## License

MIT
