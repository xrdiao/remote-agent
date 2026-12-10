# Fusion Peer v616 candidate — authorization and binary transfer

Status: candidate implementation; **not released, real cross-machine native Worker acceptance incomplete**.
Baseline: lihe formal v616 e26f96eea9eb2dc4c7a0f5b88d722ed077819063. Candidate /home/lihe/atest/ra-fusion-peer-v616, branch fix/fusion-peer-v616. ChatGPT directly edited the candidate; the earlier delegated development task was not used.

## Root causes and changes
1. Peer target filtering hid the receiving local machine; blanket read-only rejection prevented binary pull. Existing transfer_file/manage_transfer is used through a receive-only local target; read tasks receive only into a discoverable dedicated .ra-fusion-analysis-<hash> directory. No generic local control is granted. Write tasks use their authorized scope. Push requires target write and a scope-checked local source. Stable request IDs and existing transfer/receipt machinery remain.
2. continue_task formerly reused a task without changing access/scope/grants. Explicit updates are bounded by the confirmed work plan and original peer grants; attempts snapshot permissions, require original native binding and report pending/confirmed native status. No automatic fallback to a new thread on permission-update attempts.
3. Codex now reads resolved native configuration, disables recognized inherited RA aliases using per-thread configuration, checks native MCP catalog and sandbox/approval readback before executing. Read is read-only/never; write is workspace-write/on-request. The user global TOML is not modified. Other drivers do not claim dynamic permission updates; unsupported updates fail explicitly. Native project-level sandbox is not per-file OS authorization; arbitrary third-party external plugins, custom wrappers, host OS credentials, and out-of-band access are not guaranteed isolated by RA. Linux existing descriptor-based agent transfer remains the platform boundary.
4. Direct Peer errors now retain a diagnostic separate from UNKNOWN: timeout, network/disconnect, malformed response/oversize, source/nonce mismatch, signature/fingerprint and internal exception. No automatic resend contract changes. Historical storage_002 exact cause remains unconfirmed; targeted formal journal query had no matching lines. The unrelated agent path concatenation error was not changed.

## Agent contract
- Worker list_peer_computers exposes effective remote access, local receive_only computer_id, root and receive_scope.
- Pull: ra_control transfer_file on local receive-only id; source_computer_id remote, source_path relative to its authorized root, destination_path under listed receive_scope, stable client_request_id.
- Push: ra_control transfer_file on authorized write remote id, source_computer_id local id, source_path in local task scope; remote receiver retains its paired root checks.
- Poll operation_status on receiving computer using original action + client_request_id or operation_id. manage_transfer uses original transfer_id and a new stable request ID. Existing sha256, expected_sha256 and checkpoint contract remains.
- Main can use ra_fusion action=peer with peer={tool:"list_peer_computers",arguments:{}} or existing ra_read/ra_control invocation in peer.arguments. WorkId disambiguates multiple work items.
- continue_task(taskId,prompt,access?,scope?,peerGrants?) retains original binding; peerGrants is computer_id -> read/write mapping; {} revokes all peers. Permission update requires native driver support; inspect detailed attempt permissions and native_permissions.

## Evidence
- node scripts/check.mjs: passed after final implementation.
- Full regression split at RA command 60 s timeout: 662 passed, zero failed from all reported suites including 20 mcp-agent-transfer tests; Windows ACL suite reports zero runnable tests on Linux. After final dedicated read-only analysis directory restriction, affected Fusion suites rerun: 49 passed, zero failed, including six peer tools tests. Full suite not rerun after that final restriction.
- Native Codex App Server isolated config probe: real config/read sees ra_peer; native thread/start with per-thread override confirmed ra_peer disabled and sandbox readOnly, approval never. Resume of empty thread failed because no rollout exists; this is not a real turn or same-thread permission cycle proof. See _shots/fusion-peer-v616/native-resume-probe.log.
- _shots/fusion-peer-v616/regression.log and regression-tail.log are split run evidence. Native schema and isolated test artifacts remain under _shots. Rust code unchanged; tests use the existing v616 core executable.
- sysu isolated fixture /home/sysu/atest/ra-fusion-peer-v616-qa/relay-home/authorized/sample.npz created. Cross-machine isolated Relay setup was blocked by a tool safety check; no bypass, no formal pairing change, no test Relay started. Real read-only pull/Python hash verification, remote write then downgrade, real Worker MCP catalog, live transfer conflict/idempotency/interruption recovery and measured before/after calls are not established. Do not infer those results from offline tests or historical v611 evidence.
- Contract-level happy path can be list + transfer + poll instead of model-mediated binary handling; permission change can be one continue_task instead of multi-message source assembly. These are expected usage paths, not measured performance.

## Release gate
Do not release on the basis of this candidate alone. Complete requested real native Worker cross-machine tests on authorized isolated lihe/sysu and check actual native permission application at both resume boundaries. Verify non-Codex capability limits and ask-mode behavior where applicable. Keep production service and global configuration untouched.
