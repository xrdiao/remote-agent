import { computerId } from '../../lib/auth.mjs';
import { checkArgs, definitions, eventActions, phoneNames, usesSessionAddress } from '../integrations/ra-mcp/schemas.mjs';
import { terminalService } from '../terminal-service.mjs';
import { exactSessionArgs } from './mcp-session-reads.mjs';
import { getValidDevice } from './operation-receipt.mjs';
import { executeHostTool, hostActions } from './host-tools.mjs';

const observedReads = new Set(['operation_status', 'get_host_resources', 'list_cluster_overview', 'read_session', 'get_task', 'list_app_capabilities']);

export function createToolDispatch(exec) {
  return async function runTool(device,scope,name,args,options) {
    const d=definitions.find(x=>x.name===name);
    if(!d)throw Error('tool_not_found');
    checkArgs(d,args);
    if(!String(scope||'').split(/\s+/).includes('ra:control')&&!d.annotations.readOnlyHint)throw Error('write_scope_required');
    if ((observedReads.has(name) || eventActions.has(name) || ['read_task_diagnostics'].includes(name) || phoneNames.has(name)) && !String(scope || '').split(/\s+/).some(value => value === 'ra:read' || value === 'ra:control'))
      throw Error('scope_required');
    getValidDevice(device.id);
    if (usesSessionAddress(name)) {
      options = { ...options, operationInput: args };
      args = exactSessionArgs(args);
    }
    if (hostActions.has(name)) return executeHostTool(device, name, args, options, value => terminalService.runCommand(value));
    let result = await exec(device,name,args,options);
    if (observedReads.has(name)) {
      getValidDevice(device.id);
      if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    }
    if (result && (Object.hasOwn(result, 'operation_owner') || Object.hasOwn(result, 'controller_client')
        || Object.hasOwn(result, 'transfer_intent'))) {
      const { operation_owner, controller_client, transfer_intent, ...receipt } = result;
      result = receipt;
    }
    if (name === 'operation_status' || name === 'send_message') {
      const { late_send, ...receipt } = result;
      return { ...receipt, computer_id: computerId(), device_id: device.id };
    }
    return name === 'list_app_capabilities' || name === 'list_dispatch_capacity' || !d.annotations.readOnlyHint
      ? { ...result, computer_id: computerId(), device_id: device.id } : result;
  }
}
