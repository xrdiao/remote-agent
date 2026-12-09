import { isDeepStrictEqual } from 'node:util';
import { timing } from '../../task-timing.mjs';

// The loopback endpoint authenticates the workbench channel. An ACP update
// must also identify the exact native tool call before Fusion can execute it.
export function createAcpFusionToolObserver(runtime, { label, tools, matches, argumentsOf = row => row.rawInput, pending = row => ['pending', 'in_progress'].includes(row.status) }) {
  return (ref, { tool, arguments: args }) => {
    const turn = runtime.active.get(ref.threadId);
    if (turn?.binding.projectPath !== ref.projectPath || turn.binding.deviceId !== ref.deviceId || !runtime.owns(turn))
      throw Error(`未核对到 ${label} 主控的原生轮次`);
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        runtime.off('change', observe);
        if (error) reject(error); else resolve(result);
      };
      const observe = () => {
        if (!runtime.owns(turn)) return finish(Error(`${label} 原生轮次已结束`));
        const found = tools(turn).filter(row => matches(row, tool)
          && pending(row) && isDeepStrictEqual(argumentsOf(row), args));
        if (found.length > 1) return finish(Error(`${label} 原生工具调用参数相同，无法确认归属`));
        const id = found[0]?.toolCallId;
        if (turn.accepted && id) finish(null, { id, params: {
          threadId: ref.threadId, turnId: turn.requestId, callId: id, tool, arguments: args,
        } });
      };
      const timer = setTimeout(() => finish(Error(`${label} 原生 MCP 调用未确认`)), timing('fusion_tool_receipt'));
      runtime.on('change', observe);
      observe();
    });
  };
}
