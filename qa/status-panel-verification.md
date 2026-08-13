# MeshSync status panel verification

Date: 2026-08-13
Version: 0.4.3

| ID | Acceptance requirement | Evidence | Result |
| --- | --- | --- | --- |
| UI1 | Overall state distinguishes off, starting, scanning, connecting, authenticated, restarting, stopping, and failed. | `SyncStatusStore` state model and `tests/status.test.ts`. | Automated model test passes; physical UI review remains open. |
| UI2 | Connection stages show desktop discovery, mobile bridge, TCP/WebSocket opening, authentication, reconnecting, and errors. | Transport state events from all three transport implementations. | TypeScript and lint pass; real mobile stage review remains open. |
| UI3 | Authenticated devices list name, transport, address, and connection time. | Peer metadata is propagated through transport, hub, engine, store, and view. | Automated store test passes. |
| UI4 | Every transfer says which side sends and which side receives. | Incoming and outgoing sessions render as `peer → this device` or `this device → peer`. | Automated direction test passes. |
| UI5 | Catch-up shows total, processed, updated, kept, failed, and current path. | `syncPlan` frame plus per-file sent/received decisions. | Integration suite passes; large physical vault progress review remains open. |
| UI6 | File results explain whether a file was added, replaced by a newer remote version, retained because local is newer, skipped as identical, or failed. | `SyncEngine.applyRemoteFile` emits explicit decisions; view keeps the latest 20. | Automated decision test passes. |
| UI7 | Restart cannot overlap, and failed startup closes partially opened transports. | Single in-flight restart promise and startup cleanup in `main.ts`. | Static and automated build checks pass; repeated-click UI trial remains open. |
| UI8 | Deletions carry timestamps and stale counterparts remain recoverable. | Tombstones are persisted and remote deletions move files into `.cimu-lan-sync/quarantine`. | Encrypted WebSocket integration passes; physical folder-deletion trial remains open. |
| UI9 | QR pairing transfers vault, private LAN IP, port, sync key, and the manually selected first-sync baseline. | Obsidian protocol handler, QR modal, payload validation, and pairing tests. | Payload tests pass; physical phone camera handoff remains open. |
| UI10 | The user can select the computer or phone as the first-sync baseline; two-way timestamp resolution begins automatically afterward. | QR payload carries the choice, authoritative baseline frames override stale timestamps, and absent paths move to recovery quarantine. | Both directions covered by encrypted WebSocket integration tests; physical mobile trial remains open. |
| UI11 | Older clients cannot reconnect with incompatible transfer behavior. | Protocol version 5 covers explicit baseline direction, per-file acknowledgement, filter exchange, and zero-byte safety metadata. | Covered by protocol equality checks; mixed physical-version trial remains open. |
| UI12 | Restart progress retains the whole-job position. | Manifest comparison reports total universe plus already-resolved count; a 10-file fixture with 4 present resumes at 4/10. | Automated encrypted WebSocket integration passes. |
| UI13 | File delivery is acknowledged and retried. | Protocol 5 file ACK, two-file worker pool, 30-second timeout, and three attempts. | Deliberately dropped first ACK recovered in 66 ms with a shortened test timeout. |
| UI14 | Whitelist and blacklist accept individual files and folders. | Encrypted manifests carry both filters; storage, live events, uploads, downloads, and deletions use the same path predicate. | Exact-file whitelist, file blacklist, folder blacklist, and override tests pass. |
| UI15 | VPN and proxy adapters cannot replace the physical LAN address. | Shared adapter selection excludes common VPN and virtual interfaces; desktop UDP, TCP, WebSocket listener, and QR data use the selected physical address. | Unit selection test passes; live Mac listeners verified on `en0` at `192.168.6.221`. |
| UI16 | Desktop network changes recover automatically. | A local-only five-second adapter check restarts transports when the selected physical address changes. | Static and automated checks pass; physical Wi-Fi-to-hotspot switch remains open. |

## Network traffic check

- Status updates are event-driven and the view redraw is locally throttled to at most once per 100 ms. The panel adds no network polling.
- Catch-up adds one encrypted `syncPlan` frame per peer reconciliation so the receiver can display a total.
- Measured mobile reconnect scenario: 15 total WebSocket frames across the desktop endpoint, 3,357 bytes, including live changes and catch-up.
- Established idle WebSocket: zero additional frames during the measured idle window.
- Desktop discovery remains three startup announcements followed by one UDP announcement every five seconds. It uses multicast first and the physical subnet broadcast as a fallback. The 5.2-second two-peer run measured four successful packets and 852–868 payload bytes per peer.
- Physical-adapter change detection reads local operating-system interface state every five seconds and sends no network requests.
- A 100-file acknowledgement-window fixture completed in about 21 ms on two local endpoints. It used 103 WebSocket frames each way; acknowledgements added about 36 KB. This is protocol-overhead evidence, not physical-phone throughput.
