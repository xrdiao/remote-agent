import { agentDefinitions } from '../../agents/definitions.mjs';

export function desktopTerminalType(row) {
  if (!agentDefinitions[row.app]?.task?.legacyDesktopCallback || !row.window_id || !row.thread_id || row.native_queued !== false
      || row.native_request_id !== row.task_id || !row.native_message_id || row.native_last_user_message_id !== row.native_message_id
      || !(typeof row.native_turn_id === 'string' && row.native_turn_id || Number.isSafeInteger(row.native_turn_id))) return;
  if (row.state === 'COMPLETED' && Number.isFinite(row.completed) && row.completed > 0) return 'completed';
  if (row.state === 'FAILED') return 'failed';
  if (row.state === 'CANCELLED' && row.note === 'native_turn_interruption_confirmed') return 'cancelled';
}
