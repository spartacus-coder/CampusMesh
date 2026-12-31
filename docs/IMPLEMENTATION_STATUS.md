# CampusMesh Implementation Status (Honest Audit)

Last updated on branch `docs/implementation-status-and-rns-guide` (stacked on `feat/e2ee-wiring` → `fix/calling-reliability` → `fix/do-mailbox` → `refactor/transport-manager` → `feat/nostr-transport`).

> **Policy:** A feature is only marked **Done** when its code is wired end to end AND covered by automated tests. Partial or deferred items are called out plainly.

| Area / Feature | Status | Verified by Test | Notes & Remaining Gaps |
| --- | --- | --- | --- |
| **Ed25519 / X25519 / BIP-39 identity & encrypted vault** | Done | Yes (`packages/crypto`, `packages/identity`, `apps/web`) | 24-word mnemonic, PBKDF2-encrypted keystore, backup export/import |
| **XChaCha20-Poly1305 Sealed Box & X3DH root KDF** | Done | Yes (`packages/crypto/src/sealed-box.test.ts`) | Uses audited MIT `@noble/ciphers` |
| **Canonical CBOR `SecureEnvelope` v1 & replay cache** | Done | Yes (`packages/protocol/src/secure-envelope.test.ts`) | Zero-dep RFC 8949 codec; rejects trailing bytes & `__proto__` |
| **`SessionManager` (Double Ratchet persistence & drop metrics)** | Done | Yes (`packages/messaging/src/session-manager.test.ts`) | Zero plaintext bytes leaked in transport mocks |
| **Web app E2EE wiring (`network.ts`)** | Done (direct/ACK/call/DTN) | Partial (unit tests in core; no Playwright E2E yet) | **Gap:** Shared Holepunch Autobase group log entries still await group epoch encryption; WebRTC `offer`/`answer`/`candidate` SDP relay frames on signaling still need `SecureEnvelope` wrapping |
| **Cloudflare WS Ed25519 challenge-response auth** | Done | Yes (`infrastructure/cloudflare/src/cloudflare.test.ts`) | Rejects forged `?fp=`, enforces owner-only `user_<fp>`, 5s auth timeout |
| **Cloudflare DO mailbox (storage-only, ack-before-delete, TTL alarm)** | Done | Yes (`infrastructure/cloudflare/src/cloudflare.test.ts`) | Tested across simulated hibernation restart; per-sender & per-room caps; `setWebSocketAutoResponse` configured. **Note:** Not yet tested under Miniflare/`@cloudflare/vitest-pool-workers` |
| **WebRTC 1-to-1 calling state machine** | Done | Yes (`packages/messaging/src/call-session.test.ts`) | `CONNECTING` before `CONNECTED`, 45s ring timeout, 5s offer resend, `call_ringing`, glare handling, per-callId ICE buffering, stable remote `MediaStream`, Opus FEC/DTX, ICE restart recovery |
| **Calling Custom TURN + ICE Probe + Stats UI** | Done (UI & store) | Partial (unit tested in core; **Playwright 2-context E2E pending**) | Env var `VITE_ICE_SERVERS` + Settings UI override. No hard-coded TURN credentials |
| **Android calling foreground service manifest** | Manifest updated | No (device build required) | Added `FOREGROUND_SERVICE_MICROPHONE`, `FOREGROUND_SERVICE_CAMERA`, `USE_FULL_SCREEN_INTENT`. **Pending:** Kotlin `AudioManager` earpiece/speaker routing & proximity wake-lock plugin methods |
| **DTN Epidemic Store-and-Forward (Data Mules)** | Done (core & delayed fallback) | Yes (`packages/messaging/src/dtn-router.test.ts`, `packages/storage/src/storage.test.ts`) | `network.ts` now queues encrypted DTN envelopes **only** after 8s unacked timeout |
| **Near-Ultrasound Acoustic Modem (18.2–19.9 kHz)** | Done (Web Audio M-FSK) | Yes (`packages/transport/src/acoustic-modem.test.ts`) | Headless codec verified; real-room acoustics depend on device speaker/mic hardware |
| **`ITransportPort` & `TransportManager`** | Done | Yes (`packages/transport/src/transport-manager.test.ts`) | Cost-rank routing, escalation on ack timeout, dedupe, fragmentation/reassembly. **Pending:** Migrating all remaining routes inside `network.ts` out to individual adapter classes |
| **Nostr Public Relay Adapter** | Adapter ready | Yes (`packages/transport/src/nostr-adapter.test.ts`) | Configurable wss:// relay list, NIP-40 24h `expiration`, dedupe. **Pending:** Wire concrete NIP-17/NIP-44/NIP-59 `NostrEventCodec` (e.g., `nostr-tools`) and integrate into `network.ts` / Settings |
| **Reticulum / LXMF transport** | Deferred (License gate) | No | Guide shipped at `docs/CAMPUS_TRANSPORT_NODE.md`. **Blocked on maintainer decision:** `@reticulum/core` & `@reticulum/lxmf` are **EUPL-1.2** |
| **LoRa / Meshtastic bridge** | Serial frame driver ready | Yes (`packages/transport/src/lora-serial-adapter.test.ts`) | WebSerial framed driver + Settings UI. **Pending:** `@meshtastic/core` protobuf protocol, Android BLE GATT bridge, and opt-in `mqtt.meshtastic.org` fallback |
| **Multi-device history sync** | Prototype wired | No (end-to-end test pending) | `HistorySyncRequest`/`Batch` wired over `cm-control` |
| **Playwright 2-browser call & E2EE tests in CI** | Deferred | No | Requires adding Playwright browser dependency & CI job |
