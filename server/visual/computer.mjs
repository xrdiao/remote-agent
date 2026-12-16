import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { computerId } from '../../lib/auth.mjs';
import { computerHints } from './computer-contract.mjs';

const worker = fileURLToPath(new URL('./computer.py', import.meta.url));
function allowed(options) {
  try { return !options.signal?.aborted && options.authorized?.() !== false; }
  catch { return false; }
}
let queue = Promise.resolve();

function invoke(request, options) {
  if (!allowed(options)) throw Error('device_pairing_revoked');
  if (!['win32','linux'].includes(process.platform)) throw Error('computer_unsupported');
  const python = process.env.RD_COMPUTER_PYTHON || (process.platform === 'win32' ? 'python.exe' : '/usr/bin/python3');
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I','-B',worker], { windowsHide:true, stdio:['pipe','pipe','ignore'] });
    let completed = 0, granted = 0, result, failure;
    const verified = [];
    const timer = setTimeout(() => {
      failure = 'computer_backend_timeout';
      child.kill();
    }, 20000);
    const monitor = request.steps?.some(step => step.action === 'hold') && setInterval(() => {
      if (!allowed(options)) { failure = 'device_pairing_revoked'; child.stdin.end(); }
    }, 40);
    child.on('error', () => { failure = 'computer_backend_missing'; });
    child.stdin.on('error', () => {}); // close records a lost worker as an uncertain outcome
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let packet;
      try { packet = JSON.parse(line); }
      catch { child.kill(); return; }
      if (packet.ready !== undefined) {
        if (packet.ready !== completed || granted !== completed || !request.steps?.[completed] || !allowed(options)) {
          failure = 'device_pairing_revoked';
          child.stdin.end();
          return;
        }
        granted++;
        child.stdin.write('go\n');
      } else if (packet.completed !== undefined) {
        if (packet.completed === granted && granted === completed+1) {
          if (packet.text_verified && request.steps[completed].action === 'type') verified.push(completed);
          completed = granted;
        }
      } else result = packet;
    });
    child.once('close', () => {
      clearTimeout(timer);
      if (monitor) clearInterval(monitor);
      if (request.steps && completed === request.steps.length) {
        resolve({ completed, verified, frame:result?.screen || result?.window_closed ? result : {capture_error:'computer_capture_failed'} });
        return;
      }
      if (!request.steps && result && !result.error) return resolve(result);
      const code = failure || result?.error || 'computer_capture_failed';
      const stopped = !failure && Number.isInteger(result?.stopped)
        && (completed === granted || result.before_input || ['computer_focus_unconfirmed','computer_window_missing',
          'computer_window_timeout','computer_user_interrupted'].includes(code));
      if ((stopped || code === 'computer_fill_unconfirmed') && result?.frame && allowed(options)) options.onComputerFrame?.(result.frame);
      const uncertain = !stopped && granted > 0 && !(completed === 0 && ['computer_view_changed','computer_element_changed','computer_no_window'].includes(code));
      const reported = uncertain && code !== 'computer_fill_unconfirmed' ? 'computer_input_unconfirmed' : code;
      reject(Object.assign(Error(reported), {
        outcomeUnknown:uncertain, computer:{completed, ...(stopped ? {step_index:result.stopped} :
          granted > completed ? {step_index:completed} : {})},
      }));
    });
    child.stdin.write(JSON.stringify(request)+'\n');
  });
}

// A controller receives its own view coordinates. The operation ledger retains only counts.
export async function computerUse(device, args, options = {}) {
  const binding = createHash('sha256').update(JSON.stringify([computerId(),device.id,
    options.controllerClient, options.operationOwner])).digest('hex');
  // A waiting observer must not block the controller that will trigger the change.
  const waiting = !args.steps && (args.wait_ms || args.wait_for);
  const image = args.image === 'false' ? false : args.image === 'true' ? true : args.image;
  const pending = queue.then(() => invoke({...args,image,binding,local_live:options.localDesktop === true}, options));
  if (!waiting) queue = pending.then(() => {}, () => {});
  try {
    const result = await pending;
    if (!args.steps) return result;
    if (allowed(options)) options.onComputerFrame?.(result.frame);
    const {verified} = result;
    const rawKeyboard = args.steps.some((step, i) => step.action === 'key' || step.action === 'hold'
      || step.action === 'type' && !verified.includes(i));
    // A read-back verifies text, never the effect of a subsequent Enter.
    const evidence = verified.length && (verified.length === args.steps.filter(step => step.action === 'type').length
      ? {text_verified:true} : {verified_type_steps:verified});
    return { completed:result.completed, ...(args.steps.at(-1).action === 'wait_closed' && {window_closed:true}),
      ...(rawKeyboard && {keyboard:'sent_unverified'}), ...evidence };
  } catch (error) {
    if (args.view !== 'status' || !Object.hasOwn(computerHints,error.message)) throw error;
    return { available:false, input:false, reason:error.message, hint:computerHints[error.message] };
  }
}
