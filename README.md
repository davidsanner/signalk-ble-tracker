# signalk-ble-tracker

Signal K consumer plugin and webapp for discovering Bluetooth Low Energy (BLE) devices, managing a tracked roster, logging connection state transitions with vessel position, and raising Man Overboard (`MOB`) emergency alerts, general Signal K notifications, or executable hooks when a tracked device loses signal.

Uses the Signal K v2 BLE Manager API (`app.bleApi.onAdvertisement` and `app.bleApi.getDevices`) with zero external dependencies and no direct BlueZ adapter access.

## Requirements

1. **Enable Signal K BLE Manager** in **Server -> Settings** (`useBLEManager` enabled).
2. **Configure a Bluetooth provider** under the **Bluetooth** settings panel:
   - Turn **Local Bluetooth Adapter** to **ON** to use the server's built-in Bluetooth adapter for BLE scanning and GATT connections (and leave **Max GATT Connections** at its default, e.g. `3`, or adjust as needed for other plugins; `signalk-ble-tracker` itself listens passively and does not open GATT connections), **and/or**
   - Connect remote BLE gateways registered with the Signal K BLE Manager.
3. Click **Save** and restart Signal K Server if prompted.

## Features
- Automatically prunes unmanaged discovered devices older than 48 hours and caps the list at the 40 most recently seen

- Shares the merged advertisement stream from local adapters and remote BLE gateways registered with Signal K.
- Tracks devices by static MAC address (`Watch MAC`) or by advertisement manufacturer/service payload hex (`Watch Payload`) for rotating-MAC devices.
- Pre-acquisition startup handling: watched devices start in `missing (not yet acquired)` state and do not alert until heard at least once.
- Logs state transition events (`followed`, `acquired`, and `signal-lost`) with ISO timestamps and `navigation.position` (up to the last 50 events per device) to `roster.json` only on state/config changes, plus `firstWatchedPosition` and graceful-shutdown `lastShutdownPosition`.
- Emits Man Overboard (`MOB`) emergency notifications at `notifications.mob.<name>` (`state: emergency`, `method: ["visual", "sound"]`) by default when the per-device **MOB** checkbox is enabled in the Web UI, or falls back to `notifications.bleTracker.<id>` with configurable severity (`none`, `normal`, `warn`, `alert`, `alarm`, `emergency`) when unchecked, plus optional executable hooks.
- Supports global defaults and per-identifier overrides (`identifierOverrides`) in Signal K Plugin Config.

## Installation

Extract the `signalk-ble-tracker` directory into `~/.signalk/node_modules/signalk-ble-tracker` (or install from a local folder with `npm install <path>` inside `~/.signalk`), then restart Signal K Server.

- Plugin Config: **Server -> Plugin Config -> BLE Tracker**
- Web UI: `http://<your-signalk-host>:3000/plugins/signalk-ble-tracker/`
- Roster & Event Log: `<signalk-config-dir>/plugin-config-data/signalk-ble-tracker/roster.json`

## Event Types

- `followed`: recorded when a device enters `watched` state from unmanaged or `paused`.
- `acquired`: recorded on first detection after startup/follow, and again whenever a device returns after `signal-lost`.
- `signal-lost`: recorded when an acquired device exceeds its missing timeout (using its last heard `navigation.position` when available).

## Development & Tests

```bash
npm test
```

## License

MIT
