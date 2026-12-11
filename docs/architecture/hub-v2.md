# Remote Agent Hub v2 Architecture & Contract (Agent-First)

> Historical design draft. The current implementation and registration protocol are documented in [Hub v3](hub-v3.md).
> Replaces the legacy Hub (`server/hub/*` v1/v2), Relay `paired_hub` hop routing, and legacy point-to-point `server/peer/*` workspace/task control. Backward compatibility with legacy `peer_grants`, `peer_revocations`, and Relay peer-hopping is explicitly **not** required.

## 1. Core Positioning & Design Principles

1. **Agent-First Control Plane**: Hub and its dedicated Hub-MCP (`/mcp`) are designed first and foremost for AI Agents to discover, select, dispatch, observe, and recover work across multiple computers with minimal token overhead and zero guesswork—matching the ergonomics of the optimized single-host `ra-mcp` (`server/integrations/ra-mcp/compact.mjs`).
2. **Phone as Display & Approval Window**: The mobile PWA / App is a real-time observation window (cluster topology, active tasks, live session viewer) and human trust approver (pairing approvals, policy change confirmations, alias/tag editing, principal revocation)—not a manual low-level ACL spreadsheet.
3. **Single Source of Truth Permissions**: All entry points (Hub-MCP Agents, phone window, CLI, and managed computer nodes) read, enforce, and display the **exact same** permission state stored in Hub. No split local-vs-Hub `control` flags, no hidden default-allow-with-blacklist rules.
4. **Explicit Target Selection (No Forced Cluster Dumps)**: Agents receive a tiny node index first and explicitly choose which computer (`target`) to inspect or control. Cross-node aggregation only happens when the Agent passes an explicit server-side filter (e.g., `state="WAITING"` or `app="claude"`).
5. **Initiator-Only Pairing**: Unsolicited node/client connection requests are always rejected. Only a user (phone window / CLI) or an explicitly authorized Agent (`can_initiate_pairing: true`) may open a short-lived pairing session.

## 2. Topology & Component Boundaries

- **Hub Server (`server/hub/`)**:
  - `/adapter` (WebSocket): Long-lived Ed25519-authenticated connections from managed computer nodes. Carries manifests, live summaries, task/approval events, MCP invocations, file transfers, and mobile proxy streams.
  - `/mcp` + `/oauth/*` + `/.well-known/*`: **Dedicated Hub-MCP endpoint** for external Agents and authorized node Agents.
  - `/api/hub-window/*` + `/c/<target>/...`: Mobile/PWA display & approval window HTTP/WS gateway (real-time event push + session proxy).
  - Local Unix Socket (`<dataDir>/hub-admin.sock`, `0600`): Live control plane for `npm run hub` CLI so all queries and mutations take effect immediately in the running Hub process.
- **Standalone Relay (`server/daemon.mjs` + `server/integrations/ra-mcp/`)**:
  - Manages only its **own** local computer (local debugging / offline fallback).
  - **Removes** `paired_hub` peer-hop forwarding from Relay MCP and removes legacy `server/peer/` point-to-point control.
  - Connects outbound to Hub via a simplified `server/hub/adapter.mjs` (physical connect/disconnect only; no separate local `control` flag).

## 3. Unified Permission Model (Single Source of Truth)

### 3.1 Node Permissions (`nodes`)
Each enrolled computer has one unified permission record managed in Hub (hot-updatable at runtime without re-pairing):
- `inbound`: `"off" | "read" | "control"` — Whether external/peer callers may read or control this computer.
- `can_control_peers`: `boolean` (default `false`) — Whether Agents running on / authenticated as this computer may control other computers through Hub.
- `peer_targets`: `string[]` (default `["*"]`, active only when `can_control_peers === true`) — Allowed target `computer_id`s, `alias`es, or `tag:<name>` selectors.

### 3.2 Principal Permissions (`principals`)
Every non-node caller has one unified record:
- `role`: `"owner"` (phone window / CLI) | `"agent"` (Hub-MCP client) | `"node_agent"` (a node acting as a caller, directly bound to and inheriting its `nodes.can_control_peers` and `nodes.peer_targets` with no duplicate config).
- `label`: Human-readable name (user-provided or client-provided, never hardcoded to a generic string).
- `scope`: `"read" | "control"`.
- `targets`: `string[]` (default `["*"]`) — Allowed target `computer_id`s, `alias`es, or `tag:<name>`.
- `can_initiate_pairing`: `boolean` (default `true` for `owner`, `false` for `agent` unless explicitly granted).

### 3.3 Single Evaluation Function (`evaluateAccess`)
For any request `principal -> target_node` requiring `required` (`"read" | "control"`):
1. If `target_node` does not exist -> `unknown_target`.
2. If `!target_node.online` -> `target_offline`.
3. If `principal.role === "node_agent"` and `!source_node.can_control_peers` -> `node_peer_control_disabled`.
4. If `target_node` does not match `principal.targets` (or `source_node.peer_targets`) -> `principal_target_not_allowed`.
5. If `target_node.inbound === "off"` -> `node_inbound_disabled`.
6. If `required === "control"` and `target_node.inbound === "read"` -> `node_inbound_read_only`.
7. If `required === "control"` and `principal.scope === "read"` -> `principal_scope_read_only`.

For every node returned to a caller, Hub precomputes:
- `effective_access`: `"control" | "read" | "none"`
- `blocked_reason`: exact error code above when `effective_access !== "control"` (omitted when `"control"`).

## 4. Controlled Pairing & Enrollment Flow

1. **Default Deny**: Any `/adapter` or `/api/hub-window/pair` attempt without a valid active `pairing_sessions` record is immediately rejected before creating any pending UI notification.
2. **Initiation**: Only `owner` (phone window / CLI) or an `agent` with `can_initiate_pairing: true` calls `initiate_pairing(kind: "node" | "agent" | "owner", preset?)`:
   - `preset` may include `alias`, `tags`, `inbound`, `can_control_peers`, `scope`, `targets`.
   - Hub generates a **6–8 character short PIN** (e.g., `482-917`, 5-minute TTL, single-use, rate-limited).
3. **Handshake**:
   - New node connects to `Hub URL` with the short PIN + its Ed25519 public key.
   - Hub verifies TLS + PIN + key signature, binds the node with the preset alias/tags/permissions, and immediately broadcasts updated node state to connected phone windows and event subscribers.
   - If `require_owner_confirm` is set (e.g., when initiated by an Agent), Hub pushes a real-time 6-digit confirmation card to `owner` phone windows before activating the node.

## 5. Node Manifest, Hot State Cache & Event Bus

- **Push-to-Hub Snapshot**: Upon `/adapter` registration and whenever local state changes (plus heartbeat keepalive), each node pushes:
  - **Manifest**: `computer_id`, `platform` (`linux` | `win32` | `darwin`), `root` (paired workspace root), `relay_version`, `supported_actions`.
  - **Live Summary**: `hardware` (compact memory + GPU list), `agents` (ready apps with `available`/`limit` slots; full readiness evidence only on `detail=true` / `fresh=true`), `active_tasks`, `waiting_approvals`, and active `task_ids`.
- **Task Routing Index**: Hub maintains an in-memory + persisted `task_id -> computer_id` (and `operation_id -> computer_id`) index from dispatched writes and node snapshots, allowing Agents to omit `target` on follow-up task/receipt calls.
- **Hub Event Bus**: Nodes emit `node_snapshot`, `task_event` (completed / failed / waiting approval), and `approval_needed` over `/adapter`. Hub assigns monotonic `event_seq` IDs in a bounded ring buffer, feeding both:
  1. Agent `pull_events(id, wait_ms)` long-polling, and
  2. Real-time WebSocket updates to phone windows (eliminating manual refresh).

## 6. Agent-First Hub-MCP Tool Contract (`ra_read` & `ra_control`)

Retains the compact 2-tool surface (`ra_read`, `ra_control`) + `describe(action, detail?)` aligned with `server/integrations/ra-mcp/compact.mjs`.

### 6.1 Addressing & Auto-Routing
- Top-level `target` (beside `action` and `params`) accepts either a unique `alias` (e.g., `"lihe"`, `"nuc"`, `"dxr"`) or a 16-hex `computer_id`.
- For task/receipt actions (`get_task`, `read_task_output`, `approve_task`, `cancel_task`, `retry_task`, `submit_task(continue_task_id)`, `operation_status`), `target` is **optional**—Hub auto-routes via its `task_id`/`operation_id` index (and validates consistency if `target` is also provided).

### 6.2 Hub-Native & Cluster-Aware Actions
- `ra_read`:
  - `list_nodes`:
    - No args -> returns **ultra-compact index** (`alias`, `computer_id`, `online`, `effective_access`, `blocked_reason?`, `platform`, `root`, `tags`, `ready_apps`, `active_tasks`, `waiting_approvals`) from Hub hot cache (<50 ms).
    - `target: "<alias|id>"` -> returns full single-node detail (hardware, per-agent slots & readiness, unified permissions, latency, relay version).
    - `targets: [...]` -> returns details for only the specified subset.
    - Filters (`app`, `tag`, `online`, `effective_access`) -> server-side filtered subset only.
    - `fresh: true` -> forces live probe to the targeted node(s) instead of cache.
  - `list_tasks` / `list_sessions`:
    - With `target` -> forwards directly to that single node.
    - Without `target` -> requires an explicit server-side filter (e.g., `state="WAITING"` or `state="RUNNING"` or `app="codex"`) so Hub never dumps unfiltered cluster-wide noise.
  - `list_event_subscriptions` / `pull_events(id, cursor?, wait_ms?)`:
    - Hub-native event subscriptions with **`wait_ms` long-polling** (up to 30,000 ms), waking immediately on any subscribed task completion, failure, or pending approval.
  - All standard single-node `ra_read` actions forwarded cleanly to `target`.
- `ra_control`:
  - `update_event_subscription(op: "subscribe" | "unsubscribe" | "ack", task_id? | task_ids? | target?, replay?, client_request_id?, event_id? | cursor?)`: Hub-native subscription management. Default replay is from_now; retained replays the available event ring. Stable request IDs deduplicate mutations within the current Hub process; ACK accepts an event ID from the current epoch or a numeric cursor.
  - `hub_manage(op: "initiate_pairing" | "set_node" | "request_policy", ...)`:
    - `initiate_pairing`: opens a short-PIN pairing session (requires `can_initiate_pairing`).
    - `set_node`: updates node `alias` or `tags`.
    - `request_policy`: submits a permission change (`inbound`, `can_control_peers`, `peer_targets`) that pushes an approval card to the phone window (or applies directly if caller is `owner`).
  - `transfer_file(from_target, from_path, to_target, to_path, expected_sha256?, client_request_id)`: Hub-orchestrated explicit source-to-destination transfer across two authorized nodes. The destination parent directory must already exist; replacement requires the expected destination SHA-256.
  - All standard single-node `ra_control` actions forwarded cleanly to `target` with `client_request_id` idempotency.

### 6.3 Self-Healing Error Contract
Every Hub-layer error must follow `compact.mjs` conventions (`error`, `hint`, optional `next_call`, `fields`, `candidates`):
- `unknown_target` -> includes `candidates` (known `alias -> computer_id` list) and `next_call: list_nodes`.
- `target_offline` -> includes `hint` + online nodes with matching capability if applicable + `next_call: list_nodes(online=true)`.
- `node_inbound_read_only` / `node_peer_control_disabled` / `principal_target_not_allowed` -> states exact missing permission and which toggle in the phone window resolves it.
- `unsupported_tool_action` -> includes `correct_tool` and ready-to-call `next_call`.
- `operation_receipt_unconfirmed` -> includes ready-to-call `operation_status` `next_call` with original `client_request_id` and `target`.

## 7. Storage Schema & CLI Control Plane

### 7.1 SQLite Schema (6 Tables in `<dataDir>/hub.sqlite`)
1. `hub_meta(id CHECK(id=1), private_key, public_key, recovery_digest, created_at)`
2. `nodes(computer_id PK, public_key UNIQUE, alias UNIQUE, tags_json, inbound, can_control_peers, peer_targets_json, platform, root, relay_version, last_seen_at, created_at)`
3. `principals(id PK, role, label, public_key_or_client, origin, scope, targets_json, can_initiate_pairing, last_seen_at, created_at)`
4. `pairing_sessions(pin_digest PK, kind, initiated_by, preset_json, require_owner_confirm, state, pending_payload_json, confirm_code, expires_at, created_at, principal_id)`. Newly enrolled principals have independently random IDs; previous issued IDs remain valid.
5. `receipts(id PK, computer_id, principal_id, action, operation_id, request_digest, intent_digest, created_at, expires_at)`
   - **Rolling cleanup**: Delete `expires_at <= now` (default 7-day TTL) and LRU-prune oldest rows when count exceeds 50,000. Never hard-brick writes at 10,000 rows.
6. `task_index(task_id, computer_id, last_seen_at, expires_at, PRIMARY KEY(task_id,computer_id))` — independent 50,000-row / 7-day snapshot route index; never consumes receipt capacity.

### 7.2 Control Plane IPC & `npm run hub`
- Hub serves a local Unix socket (`<dataDir>/hub-admin.sock`, mode `0600`) for live CLI administration. Startup probes stale sockets before unlinking; active sockets and non-socket paths are preserved.
- Add `"hub": "node server/hub/main.mjs"` to `package.json`:
  - `npm run hub -- serve | init | status | nodes | principals | pair <kind> | approve <id> | set-node <target> ... | revoke <kind> <id>`
  - Mutations immediately update running Hub state, kick revoked sockets, and push updates to phone windows and nodes.

## 8. Phone Display & Approval Window (`app/`)

- Connects via WebSocket to Hub event stream (no manual refresh button required).
- Displays live cluster overview: node alias/tags, online/latency, `inbound` & `can_control_peers` toggles (hot-updatable), active tasks & waiting approvals, and one-tap jump into live computer sessions via Hub proxy for control nodes. Read-only nodes retain overview, session summaries and display sockets; native control commands and POST proxy requests are denied.
- Displays real-time pairing/policy approval popups with 6-digit verification code and one-tap Approve/Deny.
- Provides one-tap short-PIN generator (with copy button, QR code linking to the verified PWA origin with a prefilled fragment, and live countdown) and full `principals` list (including all paired phone windows & Agent OAuth clients) with confirmation dialogs before any destructive revoke/disconnect.

## 9. Phased Implementation Plan (`ra-dev`)

- **M1 — Hub v2 Core, Storage, Unified Auth & Node Adapter**:
  - Rewrite `server/hub/` storage (6 tables + rolling `receipts`), `evaluateAccess`, hot node cache, task routing index, event bus, short-PIN pairing flow, Unix socket IPC + `npm run hub`, and simplified `server/hub/adapter.mjs`.
- **M2 — Dedicated Agent-First Hub-MCP & Relay Cleanup**:
  - Implement Hub-MCP `list_nodes`, filtered `list_tasks`/`list_sessions`, `update_event_subscription` + `pull_events(wait_ms)`, `hub_manage`, `alias` & `task_id` auto-routing, new `transfer_file`, and full `hint + next_call` error contract.
  - Remove `paired_hub` peer-hop routing from standalone Relay MCP and clean up legacy `server/peer/` dead code.
- **M3 — Phone Display & Approval Window + Contract & Regression Tests**:
  - Update `app/js/hub-mobile.js` and `app/js/sheet-devices.js` to consume the new unified permission API and live WS event stream; remove legacy peer-grant forms.
  - Add contract tests covering unified permissions (`inbound` + `can_control_peers`), initiator-only short-PIN pairing, rolling `receipts`, `list_nodes` compact vs targeted views, `task_id` auto-routing, and `pull_events(wait_ms)`.
