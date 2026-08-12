# Desktop LAN MVP verification

Date: 2026-08-12

## Acceptance results

| ID | Requirement | Evidence | Result |
| --- | --- | --- | --- |
| A1 | Two desktop peers discover each other on one LAN without entering an IP address. | Real UDP multicast and TCP sockets in `tests/integration.test.ts`; measured discovery was 10.08 ms. | Pass on one macOS host with two processes. Mac-to-Windows hardware verification remains open. |
| A2 | A saved create/modify event reaches the connected peer in under one second. | A real encrypted TCP transfer completed in 88.14 ms, including the configured 80 ms debounce. | Pass in the two-process test. |
| A3 | An empty peer receives files already held by the current peer. | `catches up a peer that joins with an empty vault` integration test. | Pass. |
| A4 | Traffic stays on the local network and has low idle overhead. | Multicast TTL is 1; transport opens no internet endpoints. During 5.2 idle seconds each peer sent four discovery packets: 848 B and 864 B respectively. | Pass by code inspection and local socket measurement. |
| A5 | File payloads and manifests are not plaintext on the wire. | AES-256-GCM round-trip and tamper-rejection tests; discovery packets use HMAC authentication. | Pass. |

## Test summary

- TypeScript compile: pass.
- Production bundle: pass; `main.js` is about 25 KB.
- Automated suite: 8 tests across crypto, framing, discovery, live transfer, catch-up, and idle traffic.
- Actual Obsidian Mac/Windows process pair: pending.
- Phone transport, deletion propagation, conflict copies, and network-switch recovery: deferred.

## Traffic interpretation

The production idle schedule sends three startup announcements at 0, 250, and 1000 ms, then one announcement every five seconds. The measured packet payload is about 212–216 B per device, equivalent to about 43 B/s of steady discovery payload before UDP/IP overhead. File transfer is event-driven and uses an existing TCP connection.
