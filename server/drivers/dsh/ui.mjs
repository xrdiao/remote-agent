import { createAcpWindowUi } from '../shared/acp-window-ui.mjs';
import path from 'node:path';
import { dshBinding, createDshDriver } from './driver.mjs';
import { DSH, dsh, dshDirectory, dshToolCommand, rejectUnsupported } from './state.mjs';
import { historyAttachments } from './content.mjs';
import { dshQueue } from './queue.mjs';

export const dshDriver = createDshDriver(dsh, dshQueue);
const name = 'DeepSeek Harness';
const reasons = {
  dsh_wrapper_path_invalid: 'RA_DSH_BIN 需要填写启动器的绝对路径',
  dsh_wrapper_unavailable: '找不到可执行的 DSH 启动器',
  dsh_bridge_launcher_invalid: 'DSH Agent Bridge 的启动描述无效',
  dsh_bridge_unavailable: '未找到 DSH Agent Bridge，请先在电脑上安装并启用 DSH Agent Bridge',
  dsh_handshake_failed: 'DSH Agent Bridge 的 ACP 握手失败，请确认 DeepSeek Harness 正在运行并已启用 Agent Bridge',
  dsh_protocol_unsupported: '当前 DSH Agent Bridge 的 ACP 版本不受支持',
  dsh_connection_closed: 'DSH Agent Bridge 的连接已关闭',
  dsh_native_request_failed: 'DeepSeek Harness 拒绝了原生请求',
  dsh_native_response_invalid: 'DeepSeek Harness 的 ACP 回执无效',
  dsh_native_receipt_timeout: 'DeepSeek Harness 的原生回执超时',
  dsh_invalid_attachment: '图片或项目文件无法作为 DeepSeek Harness 附件读取',
  dsh_queue_interrupted: 'DeepSeek Harness 的排队消息已中断',
  native_setting_not_available: '当前会话没有可选的原生设置',
  native_settings_receipt_unconfirmed: 'DeepSeek Harness 的设置回读未确认',
  native_operation_unsupported: 'DeepSeek Harness 当前不支持该操作',
  native_session_missing: '该 DeepSeek Harness 会话不存在或项目已变更',
  native_session_archive_unsupported: 'DeepSeek Harness 当前不支持归档会话',
  native_session_claimed: '此会话由其他客户端占用',
  dsh_native_creation_identity_mismatch: 'DeepSeek Harness 返回的会话身份无效',
  dsh_native_history_ids_unavailable: 'DeepSeek Harness 的 ACP 历史没有原生消息 ID',
  operation_id_conflict: '重复的发送请求',
  invalid_task_prompt: '消息为空或过长',
  session_busy_or_waiting: '请等当前轮次结束后再修改',
  native_cancel_turn_changed: 'DeepSeek Harness 的原生轮次已变化',
  native_approval_not_current: '这条审批已结束或不属于当前会话',
};
const explained = run => async function (...args) {
  try { return await run.apply(this, args); }
  catch (error) {
    if (reasons[error.code]) error.message = reasons[error.code];
    throw error;
  }
};

function transcriptText(row) {
  const text = row.tool?.title || row.blocks.filter(block => block.type === 'text').map(block => block.text).join('');
  if (row.role !== 'user') return text;
  const names = historyAttachments(row.blocks).filter(item => item.uri)
    .map(item => '@' + (item.name || path.posix.basename(item.uri))).filter(label => !text.includes(label));
  return names.length ? [text, ...names].filter(Boolean).join('\n') : text;
}

function transcriptTool(tool) {
  const output = tool.kind === 'execute' && (Array.isArray(tool.content) ? tool.content : [])
    .filter(block => block.type === 'content' && block.content?.type === 'text')
    .map(block => block.content.text).join('').slice(0, 32000);
  return { kind: tool.kind === 'execute' ? 'command' : tool.kind || 'other',
    cmd: dshToolCommand(tool), ...(output && { output }) };
}

const cli = createAcpWindowUi({
  app: DSH, name, projectFromWindow: value => path.isAbsolute(value || '') ? value : null, nativeTransport: '',
  makeBinding: (deviceId, project, threadId) => dshBinding(deviceId, project, threadId, 'pwa'),
  project: dshDirectory, runtime: dsh, driver: dshDriver, queue: dshQueue, labels: reasons, unsupported: rejectUnsupported,
  startView: dshDriver.runtime.probe, renderImages: true, effort: true, retainSubmittedDrafts: true,
  capabilities: { editor: false, usage: false, effort: true, attachments: true },
  readHistory: binding => dsh.load(binding),
  currentHistory(binding) {
    const history = dsh.sessions.get(binding.threadId);
    return history?.cwd === binding.projectPath ? history : { rows: [], config: {} };
  },
  async preparePrompt(binding, { text, mentions, files }) {
    const content = await dshDriver.files.prepareContent(binding, text, {
      file_references: [...new Set(mentions.map(item => item?.path).filter(Boolean))],
    });
    for (const [, file] of files) content.push(await dshDriver.files.uploadAttachment(file));
    if (!content.length) throw Error('消息为空');
    return { content };
  },
  mentionFiles: (root, query, trigger) => trigger === '@' ? dshDriver.files.fileMentions(root, query) : [],
  presentation: {
    text: transcriptText, tool: transcriptTool,
    settingLabel: setting => setting?.items.find(row => row.checked)?.label,
    permissionMenu: true, emptyEffort: '', raQueue: binding => binding.origin !== 'fusion',
    session: row => ({ window: path.basename(row.cwd), running: dsh.active.has(row.sessionId), lastUsed: row.updatedAt }),
  },
});

export const dshChat = (binding, rows, turn, config = {}, queued, count, offset) => cli.chat(binding, { rows, config }, turn, queued, count, offset);

export const dshUi = {
  adapter: {
    attach: explained(function (request) {
      if (request.project?.host) throw Error('DeepSeek Harness 仅支持本机项目');
      return cli.attach.call(this, request);
    }),
    setMode: cli.setMode,
    detach: cli.detach,
    currentRoots: cli.roots,
    terminalProject() { return cli.roots.call(this)[0]; },
    async mentionQuery(message) { return cli.routes.mentionQuery.call(this, message); },
    async sessionMissing(selection) {
      if (!selection.threadId) return;
      const probe = await dsh.probe();
      return probe.available && !(await dsh.list(selection.project.root)).some(row => row.sessionId === selection.threadId);
    },
  },
  nativeCapabilities: { headless: cli },
};
