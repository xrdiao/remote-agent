// A job owns two dedicated mail directories. Producers publish immutable files
// atomically and write terminal.json last. Only names and receipt IDs reach Hub.
import path from 'node:path';

const request = /^request-([0-9]{4,64})\.json$/;
const transient = new Set(['device_offline','target_offline','timeout','device_busy','hub_offline','transfer_source_unavailable']);
const missing = new Set(['path_not_found','parent_not_found']);
const join = (base, ...names) => (path.win32.isAbsolute(base) && !path.posix.isAbsolute(base)
  ? path.win32 : path.posix).join(base,...names);

export async function pumpRelay(job, call, persist) {
  const {from,to,local,remote} = job.relay;
  const state = job.relay_state ??= {sent:[], files:0, bytes:0, transfer_ms:0, wait_ms:0};
  let changed = false;
  const save = async () => { await persist(); changed = true; };
  const result = error => ({done:!!state.done,changed,...(error && !transient.has(error) && {error})});
  if (state.done) return result();

  // At most one page and one transfer submission per turn, regardless of
  // history length. Drain a request/response pair before starting another.
  if (!state.pending) {
    const waiting = state.waiting;
    const response = waiting && 'response-' + waiting.number + '.json';
    const directory = waiting ? join(remote,'outbox') : local;
    const cursor = state.cursor || response?.slice(0,-1);
    const page = await call(waiting ? to : from,'list_files',
      {path:directory,limit:128,...(cursor && {cursor})});
    if (page.error) return result(missing.has(page.error) ? undefined : page.error);
    if (!Array.isArray(page.entries)) return result('relay_listing_unavailable');
    const files = page.entries.filter(e => e.type === 'file').map(e => e.name);
    const sent = new Set(state.sent);
    let name = waiting ? files.find(n => n === response)
      : files.find(n => request.test(n) && !sent.has(n));
    if (!name && !waiting && files.includes('terminal.json')) {
      // A new request might have appeared behind an earlier page cursor.
      if (state.cursor && !state.closing) {
        state.closing = true;
        delete state.cursor;
        await save();
        return result();
      }
      name = 'terminal.json';
    }
    if (!name) {
      const next = page.next_cursor && (!waiting || page.next_cursor < response) ? page.next_cursor : undefined;
      if (next !== state.cursor) {
        state.cursor = next;
        await save();
      }
      return result();
    }
    delete state.cursor;
    if (waiting) {
      state.wait_ms += Math.max(0,Date.now()-waiting.since);
      delete state.waiting;
    }
    state.pending = {name,started:Date.now(),ready:true};
  }

  const p = state.pending;
  const reverse = p.name.startsWith('response-');
  const target = reverse ? from : to;
  const key = 'relay-' + p.name;
  let receipt;
  if (p.ready) {
    delete p.ready;
    // Persist the intent first. After a crash probe the original request key.
    await save();
    receipt = await call(target,'transfer_file',{
      source_computer_id:reverse ? to : from,
      source_path:reverse ? join(remote,'outbox',p.name) : join(local,p.name),
      destination_path:reverse ? join(local,p.name) : join(remote,'inbox',p.name),
      create_parents:true,
    },key);
  } else {
    receipt = p.operation_id
      ? await call(target,'operation_status',{operation_id:p.operation_id})
      : await call(target,'operation_status',{action:'transfer_file'},key);
    if (!p.operation_id && receipt.error === 'operation_not_found' && !p.unknown) {
      p.ready = true;
      await save();
      return result();
    }
  }
  if (!p.operation_id && receipt.operation_id) {
    p.operation_id = receipt.operation_id;
    await save();
  }
  const transfer = receipt.current_transfer ?? receipt.result;
  if (transfer?.state === 'COMPLETED' || (!transfer?.state && receipt.state === 'SUCCEEDED')) {
    state.files++;
    state.bytes += transfer?.total ?? transfer?.offset ?? 0;
    state.transfer_ms += Math.max(0,Date.now()-p.started);
    delete state.pending;
    const match = request.exec(p.name);
    if (match) {
      state.sent.push(p.name);
      state.waiting = {number:match[1],since:Date.now()};
    } else if (!reverse) state.done = true;
    await save();
    return result();
  }
  if (p.unknown && receipt.operation_id && receipt.state!=='UNKNOWN' && transfer?.state!=='UNKNOWN') {
    delete p.unknown;
    await save();
  }
  if (transfer?.state === 'PAUSED' && p.operation_id) {
    const resume = await call(target,'manage_transfer',{op:'resume',transfer_id:p.operation_id},
      key+'-resume-'+(p.attempt ?? 0));
    if (resume.state === 'SUCCEEDED') {
      p.attempt = (p.attempt ?? 0)+1;
      await save();
    }
    return result(resume.error);
  }
  if (receipt.state === 'UNKNOWN' || transfer?.state === 'UNKNOWN') {
    if (!p.unknown) {
      p.unknown = true;
      await save();
    }
    return result();
  }
  if (['CANCELLED','FAILED'].includes(transfer?.state) || ['FAILED','CANCELLED'].includes(receipt.state))
    return result(transfer?.error || receipt.error || 'relay_transfer_failed');
  return result(receipt.error);
}
