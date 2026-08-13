# LAN sync MVP verification

Date: 2026-08-13

## Acceptance results

| ID | Requirement | Evidence | Result |
| --- | --- | --- | --- |
| A1 | Two desktop peers discover each other on one LAN without entering an IP address. | Real UDP multicast and TCP sockets in `tests/integration.test.ts`; measured discovery was 10.08 ms. | Pass on one macOS host with two processes. Mac-to-Windows hardware verification remains open. |
| A2 | A saved create/modify event reaches the connected peer in under one second. | A real encrypted TCP transfer completed in 88.14 ms, including the configured 80 ms debounce. | Pass in the two-process test. |
| A3 | An empty peer receives files already held by the current peer. | `catches up a peer that joins with an empty vault` integration test. | Pass. |
| A4 | Traffic stays on the local network and has low idle overhead. | Multicast TTL is 1; transport opens no internet endpoints. During 5.2 idle seconds each peer sent four discovery packets: 848 B and 864 B respectively. | Pass by code inspection and local socket measurement. |
| A5 | File payloads and manifests are not plaintext on the wire. | AES-256-GCM round-trip and tamper-rejection tests; discovery packets use HMAC authentication. | Pass. |
| A6 | A connected phone and desktop exchange new and modified files in both directions. | A browser WebSocket client and real desktop WebSocket server exchanged encrypted frames in `tests/mobileIntegration.test.ts`; the 0.2.1 gate measured phone-to-desktop propagation at 86.55 ms including the 80 ms debounce. | Pass in the two-endpoint integration test. Android and iOS hardware verification remains open. |
| A7 | A phone edit made while disconnected reaches the desktop after reconnecting to its LAN. | The mobile endpoint disconnected, modified an existing file, reconnected, exchanged manifests, and updated the desktop in 11.25 ms in the 0.2.1 gate. | Pass in the two-endpoint integration test. Network-switch and app-resume tests on physical phones remain open. |
| A8 | The mobile plugin bundle loads without executing desktop Node modules. | `npm run check:mobile-load` evaluates `main.js` in a restricted mobile-like context that rejects every module except `obsidian`; only `obsidian` was requested. | Pass as a bundle smoke test. Loading inside Obsidian Mobile remains open. |
| A9 | An established mobile connection has no polling traffic while idle. | After reconciliation settled, WebSocket frame and byte counters remained unchanged for 500 ms. The complete reconnect test transferred 11 encrypted frames and about 2.48 KB at the desktop endpoint. | Pass in the transport integration test. Disconnected retries back off from 1.5 s to 30 s and app visibility triggers one immediate retry. |

## Test summary

- TypeScript compile: pass.
- Production bundle: pass; `main.js` is about 25 KB.
- Automated suite: 8 tests across Web Crypto, framing, authenticated discovery, desktop transfer, mobile bidirectional transfer, reconnect catch-up, and idle traffic.
- Mobile bundle load smoke test: pass; desktop Node modules remained lazy.
- Community release gate: GPL-3.0 detected by GitHub; Release 0.2.1 contains only `main.js` and `manifest.json`; GitHub Actions run 31697055942 built both assets and completed provenance-attestation steps successfully.
- Actual Obsidian Mac/Windows process pair: pending.
- Android/iOS hardware runs, deletion propagation, conflict copies, and phone-to-phone transfer: pending or deferred.

## Traffic interpretation

The production idle schedule sends three startup announcements at 0, 250, and 1000 ms, then one announcement every five seconds. The measured packet payload is about 212–216 B per device, equivalent to about 43 B/s of steady discovery payload before UDP/IP overhead. File transfer is event-driven and uses an existing TCP connection.

The mobile bridge is event-driven and sends no polling frames on an established idle WebSocket. When the desktop cannot be reached, connection attempts use exponential backoff up to 30 seconds. Returning the app to the foreground requests an immediate reconnect so a phone that has rejoined the desktop LAN can exchange manifests promptly.
