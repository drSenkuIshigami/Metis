# Original LAN sync proposal

For the current Windows and Android implementation, see the [selective sync roadmap](lan-sync/SELECTIVE-SYNC.md) and the [Wi-Fi pairing guide](lan-sync/README.md).

Based on your objective—a local-first, LAN-only sync system between a Windows-based web app and an Android app—the plan below is structured around **reusing Super Productivity’s existing operation-based sync engine** and **adopting a proven LAN discovery/transport protocol** (specifically the LocalSend protocol) rather than building peer-to-peer networking from scratch.

---

## 🔍 Baseline: What Super Productivity Already Provides

Super Productivity is not a blank slate. It already has a sophisticated, **local-first, operation-based sync architecture** that is independent of any specific transport. Its data layer records state transitions as a bounded operation log (in `src/app/op-log/`), with dedicated packages for sync logic (`packages/sync-core/`, `packages/sync-providers/`) and a reference server (`packages/super-sync-server/`). The existing sync providers (WebDAV, Dropbox, local file) treat the remote side as “dumb” storage; no server-side merge logic is required. Crucially, the app is already transitioning from file-based blobs to **operation-based sync** via the SuperSync provider, and the infrastructure for vector-clock conflict detection is documented and implemented.

This means the core synchronization logic—capturing operations, merging, conflict resolution—**does not need to be reinvented**. The missing piece is a **transport adapter** that can discover the other device on the local Wi-Fi network and exchange operations directly, without a cloud intermediary.

---

## 🧩 Proposed Architecture: Super Productivity Core + LAN Transport Layer

The architecture has three layers:

1.  **Application Layer (Super Productivity UI & Redux/NgRx state)**  
    Runs as a local web app on Windows (e.g., `localhost:4200` via `ng serve`) and as the Android app (Capacitor or a native wrapper around the existing Angular codebase). Both instances operate fully offline against their local operation logs.

2.  **Sync Engine Layer (Reused from Super Productivity)**  
    The existing `sync-core` and `sync-providers` packages remain responsible for:
    - Generating operation envelopes from local state changes.
    - Applying remote operations to the local log.
    - Vector-clock-based conflict classification (`classifyOpAgainstSyncImport`, etc.).
    - Schema migration for cross-version compatibility (`A.7.11` in the architecture doc).

3.  **LAN Transport Layer (New Adapter)**  
    A new sync provider that implements the `sync-providers` interface but instead of writing to WebDAV or a file, it:
    - **Discovers** the peer on the same Wi-Fi network using multicast UDP.
    - **Establishes** a direct HTTP(S) connection between the two devices.
    - **Exchanges** operation batches (or a full-state envelope plus operations) using a simple REST contract.

This layered approach means the existing sync semantics remain intact; only the “remote side” changes from a cloud folder to a peer device on the LAN.

---

## 📡 Choosing the LAN Transport Protocol: LocalSend Protocol as the Foundation

The **LocalSend Protocol v2.2** is an ideal fit because it was designed specifically for direct device-to-device communication on a local network, with no external servers, and it explicitly handles the quirks of Android multicast.

| Requirement | How LocalSend Protocol addresses it |
| :--- | :--- |
| **Device discovery on Wi-Fi** | Multicast UDP announcement to `224.0.0.167:53317`; devices respond with their metadata (alias, port, protocol, fingerprint). A unicast HTTP fallback exists if multicast is blocked. |
| **Direct transport without cloud** | HTTP/TCP REST endpoints on port `53317`; the protocol only requires one party to run an HTTP server. |
| **Android compatibility** | The default multicast group (`224.0.0.0/24`) is chosen specifically because some Android devices reject other groups. |
| **Security** | Optional HTTPS with per-device TLS certificates; fingerprint prevents self-discovery and enables device pinning. |
| **Simplicity** | A minimal REST surface (`/register`, `/send`, etc.) that can be implemented in TypeScript for the web/desktop side and in Kotlin for Android. |

**Alternative consideration:** *P2pKit* is a Kotlin Multiplatform library that offers authenticated peer discovery (JmDNS/Bonjour) and durable file transfer over TCP, with Android and JVM/Desktop support. It is more feature-rich (Noise protocol encryption, SHA-256 verification, reconnect logic) but introduces a heavier dependency and may be overkill for an operation-stream sync where the payloads are small JSON envelopes rather than large files. LocalSend Protocol is leaner and its REST model maps more naturally onto the existing `sync-providers` abstraction. *Syncthing* is another robust option, but it is a folder-sync engine with its own device-ID model and would require treating the operation log as a shared folder—possible, but less aligned with the operation-based sync already present in Super Productivity.

---

## 🗺️ Development Roadmap

### Phase 0 — Preparation & Proof of Concept (Weeks 1–2)

**Goal:** Validate that Super Productivity’s operation envelopes can be transported over a raw socket between two Node.js processes on the same machine (simulating two devices).

- **Tasks:**
    1.  Fork the Super Productivity repository and set up a local development environment (Node.js, Angular, Capacitor for Android).
    2.  Trace the `sync-providers` interface: identify the exact methods a provider must implement (e.g., `uploadOperations`, `downloadOperations`, `getDeviceId`).
    3.  Extract a single operation envelope from the `op-log` and verify that it can be serialized and deserialized independently.
    4.  Write a minimal Node.js script that starts an HTTP server and exchanges a dummy operation envelope with a second Node.js client on `localhost`. This proves the envelope format works outside the existing provider stack.
- **Reusable code:** `packages/sync-core/`, `packages/shared-schema/`, and the `op-log` serialization utilities from the Super Productivity repository.
- **Risk mitigation:** If the envelope format is tightly coupled to the existing provider internals, document the coupling points and plan a thin adapter rather than modifying the core.

### Phase 1 — Android App Build & Baseline Sync (Weeks 3–4)

**Goal:** Produce a working Android build of Super Productivity that can run independently and generate operation logs locally.

- **Tasks:**
    1.  Use the existing Capacitor (or equivalent) setup to build the Android APK from the Angular codebase.
    2.  Verify that the Android app can create tasks, track time, and persist operations to its local `op-log` without any sync provider configured.
    3.  Confirm that the Android app exposes the `sync-providers` interface in a way that a custom provider can be registered (check for dependency injection or provider registration hooks).
    4.  Build the Windows web app (`ng serve --host 0.0.0.0` or a packaged Electron build) and confirm it also runs fully offline.
- **Reusable code:** The existing Android wrapper and build scripts in the Super Productivity repository (if present), or the standard Capacitor Android integration for Angular.
- **Deliverable:** Two independently functional apps (Android and Windows web) that each maintain a local operation log.

### Phase 2 — LAN Discovery Module (Weeks 5–6)

**Goal:** Both devices can discover each other on the same Wi-Fi network without any manual IP entry.

- **Tasks:**
    1.  **Web/Desktop side (TypeScript):** Implement a UDP multicast listener/sender on port `53317` (or a configurable port). On startup, send an announcement packet containing `{ deviceId, alias, port, protocol }`. Listen for peer announcements and maintain a list of discovered peers. Use the `dgram` module in Node.js (available in Electron and in a local web app running via Node).
    2.  **Android side (Kotlin/Java):** Implement the same multicast announcement using Android’s `MulticastSocket` or the `NsdManager` (Network Service Discovery) API. The LocalSend protocol’s multicast group (`224.0.0.167`) should be used to maximize compatibility.
    3.  **Fallback discovery:** Implement the LocalSend HTTP fallback: if no multicast response is received within a timeout, scan the local subnet by sending unicast `POST /api/localsend/v2/register` requests to each IP in the `/24` range. This ensures discovery works even on networks that block multicast.
- **Reusable code:** The LocalSend protocol specification is public; the announcement and response message schemas can be copied directly. For Android, the `NsdManager` is part of the Android SDK; no third-party library is required, though `flutter_nsd` or `P2pKit` could be referenced for patterns.
- **Deliverable:** A standalone “discovery” module that, when run on both devices, prints the peer’s IP address and port.

### Phase 3 — LAN Sync Provider Implementation (Weeks 7–9)

**Goal:** A new `LanSyncProvider` that plugs into Super Productivity’s `sync-providers` interface and exchanges operation envelopes directly with the peer.

- **Tasks:**
    1.  **Define the REST contract:** Reuse the LocalSend protocol’s `/register` and `/send` endpoints for metadata exchange, but define a new endpoint (e.g., `/sync/operations`) for operation batches. The payload should be a JSON array of operation envelopes (or a multipart envelope containing state + operations, matching the existing file-provider contract). The contract must include:
        - `POST /sync/operations` — upload a batch of local operations.
        - `GET /sync/operations?since=<cursor>` — download operations from the peer since a given cursor.
        - `GET /sync/state` — fetch the peer’s current sync frontier (vector clock summary) to determine what needs to be sent.
    2.  **Implement the provider (TypeScript for web/desktop):** Extend the existing `SyncProvider` abstract class (or implement the interface) to use HTTP requests to the discovered peer’s base URL. Map `uploadOperations` to `POST /sync/operations` and `downloadOperations` to `GET /sync/operations`.
    3.  **Implement the provider (Kotlin/Java for Android):** The Android app’s sync provider should be implemented in the native layer (or via a Capacitor plugin) to handle HTTP requests and integrate with the Android app’s `op-log`. If the Angular codebase is shared, a TypeScript implementation running inside the Android WebView can also work, provided it can access the network.
    4.  **Conflict handling:** Rely entirely on the existing `sync-core` merge logic. The transport layer is agnostic to vector clocks; it simply moves envelopes. After receiving remote operations, invoke the same `applyRemoteOperations` path used by existing providers.
- **Reusable code:** The `sync-core` merge and conflict-resolution functions from Super Productivity (`classifyOpAgainstSyncImport`, vector-clock comparison). The HTTP client patterns from the existing WebDAV provider can be adapted. The LocalSend protocol’s registration and fingerprinting logic can be reused for peer identity.
- **Deliverable:** A functional sync provider that, when configured on both devices and with both on the same Wi-Fi, exchanges operations and converges to the same state.

### Phase 4 — UI Integration & User Experience (Weeks 10–11)

**Goal:** Make LAN sync a first-class provider in the Super Productivity settings, with clear status indicators.

- **Tasks:**
    1.  Add **“LAN Sync (Local Network)”** to the sync provider dropdown in the settings UI, alongside WebDAV, Dropbox, and SuperSync.
    2.  Build a **peer discovery panel** that shows discovered devices (alias, IP, last seen) and allows the user to select a peer to pair with.
    3.  Implement **pairing/trust:** On first connection, exchange TLS certificates (if using HTTPS) or a shared secret, and store the peer’s fingerprint. Show a confirmation dialog (“Device X wants to sync with you”) to prevent unauthorized devices on the same network from syncing.
    4.  Add **sync status indicators:** “Searching for peer…”, “Connected to [device]”, “Syncing… (N operations)”, “Up to date”.
    5.  Provide a **manual “Sync Now”** button and an option for automatic sync when both devices are on the same network and the app is open.
- **Reusable code:** The existing settings UI components and sync status components from Super Productivity can be extended. The LocalSend protocol’s fingerprint model can inform the pairing UX.

### Phase 5 — Hardening, Testing & Edge Cases (Weeks 12–14)

**Goal:** Make the system robust against real-world Wi-Fi conditions.

- **Tasks:**
    1.  **Network change handling:** Detect when the device switches Wi-Fi networks or loses connectivity; pause sync and resume when a trusted peer is rediscovered.
    2.  **Firewall and multicast blocking:** Test on networks where multicast is blocked; ensure the HTTP fallback discovery works. Document that Windows Firewall may need an inbound rule for the chosen port.
    3.  **Large operation batches:** Test with a large backlog of operations (e.g., weeks of offline edits) and ensure the HTTP transport handles chunking or pagination without timeout. Use the existing `BatchedTimeSyncAccumulator` pattern if needed.
    4.  **Concurrent edits:** Simulate both devices editing the same task simultaneously while offline, then syncing. Verify that the vector-clock merge produces the expected result without data loss.
    5.  **Security review:** Ensure that the LAN transport does not expose operations to other devices on the network. If HTTPS is used, validate certificate pinning. If HTTP is used, restrict the server to the local subnet and require a pairing token.
- **Reusable code:** Super Productivity’s existing sync tests and conflict-resolution test suites can be adapted to run over the LAN transport. The vector-clock documentation provides the expected merge semantics for test cases.

### Phase 6 — Packaging & Release (Weeks 15–16)

**Goal:** Produce distributable builds.

- **Tasks:**
    1.  **Windows web app:** Package the Angular app with a lightweight local server (Electron or a Node.js static server) that includes the UDP discovery and HTTP sync server. Provide an installer or a portable executable.
    2.  **Android app:** Produce a signed APK (or AAB) with the LAN sync provider included. Ensure the app requests the necessary network permissions (`INTERNET`, `ACCESS_NETWORK_STATE`, and potentially `CHANGE_WIFI_MULTICAST_STATE` for multicast).
    3.  **Documentation:** Write a setup guide explaining how to enable LAN sync, pair devices, and troubleshoot common issues (firewall, multicast, IP changes).
    4.  **Optional:** Publish the fork on GitHub under a compatible license (Super Productivity is MIT, so your fork can also be MIT).

---

## ⚠️ Key Risks and Mitigation Strategies

| Risk | Mitigation |
| :--- | :--- |
| **Multicast is blocked on some Wi-Fi networks (e.g., enterprise, guest networks).** | Implement the LocalSend HTTP fallback (subnet scan) and document manual IP entry as a last resort. |
| **Android background execution limits kill the sync service.** | Perform sync only when the app is in the foreground, or use a foreground service with a persistent notification if background sync is required later. |
| **Super Productivity’s `sync-providers` interface is tightly coupled to file-based semantics.** | Phase 0 proof-of-concept will reveal this early. If coupling is high, implement the LAN provider as a **file-provider adapter** that writes operation envelopes to a virtual “network file” backed by HTTP, rather than modifying the core interface. |
| **Windows Firewall blocks inbound connections.** | The installer or first-run setup should prompt the user to add a firewall rule. Document the port (default `53317`) clearly. |
| **Data loss during concurrent offline edits.** | The existing vector-clock merge is designed for this; Phase 5 must include rigorous concurrent-edit tests. Do not replace the merge logic with a simpler last-write-wins approach. |

---

## 💎 Summary

The roadmap leverages the most valuable asset you already have: **Super Productivity’s operation-based sync engine**, which is explicitly designed to work with “dumb” remote storage and to handle offline-first concurrent edits without silent data loss. By adding a **LAN transport adapter** based on the LocalSend protocol—a lightweight, Android-compatible, serverless REST protocol for local discovery and transfer—you can achieve the SHAREit-style connectivity model without building peer-to-peer networking from scratch. The phased approach starts with a proof-of-concept on a single machine, validates the Android build early, and progressively adds discovery, transport, UI, and hardening. The result is a fork of Super Productivity that syncs directly between a Windows web app and an Android app over Wi-Fi, with no cloud dependency and no vendor lock-in.