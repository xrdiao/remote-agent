const defaults = Object.freeze({
  agy_rpc: 12000,
  devin_acp_rpc: 15000,
  devin_acp_acceptance: 15000,
  agy_acceptance: 15000,
  agy_reconnect: 5000,
  desktop_routing_read: 4000,
  claude_cli_probe: 3500,
  codex_native_directory_rpc: 3000,
  codex_settings_open: 30000,
  codex_settings_open_poll: 120,
  codex_settings_move_poll: 30,
  settings_readback: 1200,
  settings_readback_poll: 30,
  codex_sidebar_ready: 25000,
  codex_sidebar_retry: 5000,
  codex_sidebar_poll: 150,
  cursor_acp_rpc: 15000,
  cursor_acp_acceptance: 15000,
  cursor_acp_probe: 5000,
  cursor_composer_ready: 1800,
  cursor_composer_poll: Object.freeze([25, 35, 50, 75, 100, 150]),
  fusion_reply_poll: 250,
  desktop_prompt_ack: 5000,
  desktop_prompt_poll: 125,
  read_poll: Object.freeze([25, 40, 60, 100, 150]),
  cdp_connect: 10000,
  cdp_rpc: 15000,
  cdp_evaluate: 30000,
  dispatch_observation: 30000,
  cancel_confirmation: 10000,
  task_progress_read: 10000,
  idle_queue_poll: 2000,
  late_receipt_delays: Object.freeze([250, 750, 2000, 4000, 8000]),
  late_receipt_deadline: 30000,
  late_receipt_read: 10000,
  task_long_poll: 25000,
  task_long_poll_auth: 250,
  task_long_poll_read: 400,
  desktop_signal_poll: 6000,
  desktop_create_ready: 3000,
  desktop_create_poll: 100,
  desktop_target_read: 4000,
  desktop_event_ack_attempts: 45,
  desktop_event_ack_poll: 100,
  desktop_context_read: 10000,
  desktop_context_budget: 4000,
  desktop_context_eval: 3900,
  initial_attach: 30000,
  codex_rpc: 30000,
  codex_start: 8000,
  codex_decision: 15000,
  codex_writer: 15000,
  codex_interrupt: 15000,
  codex_late_submission: 30000,
  codex_initialize_mode_rpc: 3000,
  codex_initialize_mode_read: 1500,
  codex_read_receipt: 3000,
  codex_window_request: 10000,
  codex_progress_read: 8000,
  codex_owner_read: 3000,
  codex_window_receipt_transport: 6000,
  cursor_steer_ready: 600,
  devin_history_match: 30000,
  devin_cancel_transport: 3000,
  devin_queue_receipt: 5000,
  claude_decision: 4500,
  claude_ack: 20000,
  claude_append_wait: 2500,
  claude_foreign_write: 10000,
  claude_metadata: 20000,
  claude_auth_age: 5000,
  fusion_tool_receipt: 3000,
  claude_queue_poll: 3000,
  opencode_control: 10000,
  opencode_ack: 4500,
  opencode_submit_rpc: 30000,
  opencode_event_wait: 3000,
  opencode_event_poll: 100,
  opencode_history_min: 250,
  opencode_progress: 8000,
  opencode_initialize: 10000,
  opencode_state_read: 10000,
  opencode_health: 1200,
  opencode_probe: 1500,
  opencode_pwa_readback: 15000,
  opencode_pwa_retry: 3000,
  fusion_receipt_grace: 5000,
  fusion_receipt: 30000,
  fusion_usage: 5000,
  fusion_routing: 5000,
  fusion_peer_deadline: 600000,
  fusion_peer_poll: 600,
  codex_window_receipt: 5000,
  codex_window_setting: 1500,
  cursor_queue_send_attempts: 80,
  cursor_submit_yield: 50,
  cursor_submit_attempts: 120,
  cursor_submit_poll: 50,
  cursor_control_retries: 8,
  cursor_control_poll: 35,
  cursor_queue_poll: 50,
  devin_load: 15000,
  devin_composer_ready: 1000,
  devin_send_control_ready: 4000,
  devin_composer_poll: 25,
  devin_cancel_receipt: 5000,
  desktop_catalog_read: 3500,
});

const maxTimer = 2147483647;
const legacy = {
  dispatch_observation: ['RA_DISPATCH_OBSERVATION_INTERVAL_MS', 1073741823],
  cancel_confirmation: ['RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS', maxTimer],
};
let configuredText, configured = {};

function overrides() {
  const raw = process.env.RA_TASK_TIMING;
  if (configuredText !== raw) {
    configuredText = raw;
    try {
      const value = raw ? JSON.parse(raw) : null;
      configured = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { configured = {}; }
  }
  return configured;
}

export function timing(name) {
  const fallback = defaults[name];
  if (fallback === undefined) throw new TypeError('Unknown task timing: ' + name);
  const [env, limit] = legacy[name] || [null, maxTimer];
  const valid = value => Number.isSafeInteger(value) && value > 0 && value <= limit;
  if (env && valid(Number(process.env[env]))) return Number(process.env[env]);
  const value = overrides()[name];
  if (Array.isArray(fallback))
    return Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(valid)
      ? Object.freeze([...value]) : fallback;
  return valid(value) ? value : fallback;
}

export function rendererTiming() {
  return Object.fromEntries([
    'codex_window_receipt',
    'codex_window_setting',
    'fusion_tool_receipt',
    'cursor_queue_send_attempts',
    'cursor_submit_yield',
    'cursor_submit_attempts',
    'cursor_submit_poll',
    'cursor_control_retries',
    'cursor_control_poll',
    'cursor_queue_poll',
    'devin_load',
    'devin_composer_ready',
    'devin_send_control_ready',
    'devin_composer_poll',
    'devin_cancel_receipt',
    'desktop_catalog_read',
  ].map(name => [name, timing(name)]));
}
