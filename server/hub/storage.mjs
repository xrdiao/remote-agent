import fs from 'node:fs';
import path from 'node:path';
import { hubNative } from './native.mjs';
import { agentMessageReceipt } from '../../lib/agent-message.mjs';

const messageView = row => ({ ...row, ...agentMessageReceipt(row) });
const messagePage = page => ({ ...page, messages: page.messages.map(messageView) });

function checkPrivateFile(file, directory) {
  const stat = fs.lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('hub_private_storage_required');
}
export function hubPrivateDirectory(dir) {
  if (!dir || !path.isAbsolute(dir)) throw Error('hub_data_dir_must_be_absolute');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  checkPrivateFile(dir, true);
}
// Rust serializes database work on its own thread. Synchronous authorization
// reads use the latest committed Rust projection without opening SQLite.
export function openHubStore(dir, { initialize = false } = {}) {
  hubPrivateDirectory(dir);
  const file = path.join(dir, 'hub.sqlite');
  if (!initialize || fs.existsSync(file)) checkPrivateFile(file, false);
  const native = new (hubNative().NativeHubStore)(file, initialize);
  let revision = 0, policyEpoch = 0, view, closing;
  let delivered = Promise.resolve();
  const snapshot = () => {
    const next = native.snapshot(revision);
    if (next) {
      [revision, policyEpoch, view] = JSON.parse(next);
      view.nodes = new Map(view.computers.map(node => [node.id, node]));
      view.aliases = new Map(view.computers.map(node => [node.alias, node]));
      view.actors = new Map(view.principals.map(actor => [actor.id, actor]));
    }
    return view;
  };
  const call = (method, ...args) => {
    if (closing) return Promise.reject(Error('hub_storage_closed'));
    let complete;
    const outcome = new Promise(resolve => { complete = resolve; });
    try { native.call(method, JSON.stringify(args), (...result) => complete(result)); }
    catch (error) { return Promise.reject(error); }
    // N-API callbacks have separate handles. Publish replies in submission
    // order so a live event cursor cannot pass an earlier committed event.
    const request = delivered.then(async () => {
      const [error, raw] = await outcome;
      if (error) throw error;
      return JSON.parse(raw) ?? undefined;
    });
    delivered = request.then(() => {}, () => {});
    return request;
  };
  const methods = names => Object.fromEntries(names.map(name => [name, (...args) => call(name, ...args)]));
  const administer = (actor, command, intent) => call('administer', actor, command, intent);
  const localAdmin = (command, intent) => administer({ kind: 'local-cli' }, command, intent);
  const enrollment = {
    open: (actor, kind, preset = {}, subject = '') => call('openEnrollment', actor, kind, preset, subject),
    request: (...args) => call('requestEnrollment', ...args),
    status: (...args) => call('enrollmentStatus', ...args),
    ...methods(['redeem','pending','windows']),
  };
  const controlState = {
    epoch: () => snapshot().epoch,
    ...methods(['sequence','oldest','append','offset','ingest','subscriptions','subscription','mutateSubscription','manage']),
    scan: (after, limit = 256) => call('scan', after, limit),
  };
  return {
    initialRecovery: native.initialRecovery(), enrollment, controlState,
    ...methods(['scheduleSave', 'scheduleGet', 'scheduleActive', 'scheduleList']),
    async agentMailbox(...args) {
      const data = await call('agentMailbox', ...args);
      if (data.result?.message_id) return { ...data, result: messageView(data.result) };
      return data.messages ? messagePage(data) : data;
    },
    agentGraph: before => call('agentGraph', before).then(messagePage),
    agentGraphHistory: (id, before) => call('agentGraphHistory', id, before).then(messagePage),
    cli: { id: 'local-cli', role: 'owner', scope: 'control', targets: ['*'], can_initiate_pairing: true },
    pending: enrollment.pending, administer,
    ...methods(['channelRoutes', 'channelRecipient', 'publishChannelNotice']),
    decide: (id, approve) => localAdmin('decide', { id, approve }),
    setNode: (target, fields) => localAdmin('set-node', { target, fields }),
    setPrincipal: (id, fields) => localAdmin('set-principal', { id, fields }),
    revoke: (kind, id) => localAdmin('revoke', { kind, id }),
    recover: code => localAdmin('recover', { code }),
    close: () => closing ??= delivered.then(() =>
      new Promise((resolve, reject) => native.close(error => error ? reject(error) : resolve()))),
    key: () => snapshot().key,
    policyEpoch: () => { snapshot(); return policyEpoch; },
    computer: id => snapshot().nodes.get(id),
    resolve: target => snapshot().nodes.get(target) ?? snapshot().aliases.get(target),
    computers: () => snapshot().computers,
    principal: id => snapshot().actors.get(id),
    principals: () => snapshot().principals,
    admin: id => Object.hasOwn(snapshot().admins, id) ? snapshot().admins[id] : undefined,
    adminIds: () => snapshot().adminIds,
    grant: id => Object.hasOwn(snapshot().grants, id) ? snapshot().grants[id] : undefined,
    grants: () => snapshot().agentClients,
    ...methods(['updateManifest','routeReceipt','findOperation','ownsTask','taskTargets','pruneTaskIndex',
      'indexSnapshotTasks','bindOperation','markUnapplied','reserve']),
  };
}
