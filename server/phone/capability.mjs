import { bindDeviceConnection, listDevices, needsTotp } from '../../lib/auth.mjs';
import { runPhoneTool, validateMcpPhoneArgs } from './agent.mjs';
import { phoneBlockReasons } from './safety.mjs';
import { sendPhone } from './transport.mjs';

const durations = new Set([1800000, 7200000]);
const idleMs = 60000;
const paired = id => listDevices().find(device => device.id === id && !needsTotp(device));
const interrupted = () => Object.assign(Error('phone_action_outcome_unknown'), { outcomeUnknown: true });

// The same scheduler and tool implementation serve paired entries and the legacy conversation.
export class PhoneCapabilityService {
  constructor(hosts, end) {
    this.hosts = hosts;
    this.end = end;
  }

  arm(session, durationMs) {
    if (!durations.has(durationMs)) return false;
    session.armedUntil = Date.now() + durationMs;
    session.expiryTimer = setTimeout(() => this.end(session, 'armExpired'), durationMs);
    session.expiryTimer.unref();
    this.publish(session);
    return true;
  }

  publish(session) {
    sendPhone(session.host, { type: 'armedStatus', session: session.id, ...this.summary(session) });
  }

  summary(session) {
    const { device } = session.host;
    const lease = session.lease;
    return {
      phone_id: device.id, name: device.name,
      state: session.transport.state !== 'ready' ? 'paused' : lease ? 'active' : 'armed',
      armed_until: session.armedUntil,
      controller: lease ? { id: lease.id, label: lease.label } : null,
      sensitive_guard: 'identified_fields',
    };
  }

  expired(session) {
    if (Date.now() < session.armedUntil) return false;
    this.end(session, 'armExpired');
    return true;
  }

  list(controller) {
    this.authorize(controller);
    return { phones: [...this.hosts.values()].filter(host => host.device.id !== controller.id && host.online &&
      host.socket.readyState === 1 && host.session?.armed && !this.expired(host.session) && paired(host.device.id))
      .map(host => this.summary(host.session)) };
  }

  authorize(controller) {
    const current = paired(controller.id);
    if (!current) throw Error('device_pairing_revoked');
    return current;
  }

  open(controller, phoneId) {
    const device = this.authorize(controller);
    const host = this.hosts.get(phoneId);
    if (phoneId === device.id || !host?.online || host.socket.readyState !== 1 || !paired(phoneId))
      throw Error('phone_not_available');
    const session = host.session;
    if (!session?.armed || this.expired(session)) throw Error('phone_not_armed');
    return { session, device };
  }

  release(session, publish = true) {
    const lease = session.lease;
    if (!lease) return;
    session.lease = null;
    clearTimeout(lease.timer);
    lease.authorization?.release();
    lease.abort.abort(interrupted());
    if (publish) this.publish(session);
  }

  clear(session) {
    clearTimeout(session.expiryTimer);
    this.release(session, false);
  }

  busy(session) {
    return Object.assign(Error('phone_busy_by_other_controller'), { controller: this.summary(session).controller });
  }

  lease(session, device) {
    if (session.lease && !session.lease.running && Date.now() >= session.lease.idleUntil) this.release(session);
    if (session.lease && session.lease.id !== device.id) throw this.busy(session);
    if (!session.lease) {
      const lease = { id: device.id, label: device.name, startedAt: Date.now(), abort: new AbortController() };
      session.lease = lease;
      lease.authorization = bindDeviceConnection(device.id, () => this.release(session));
      if (!lease.authorization.valid) throw Error('device_pairing_revoked');
      this.publish(session);
    }
    return session.lease;
  }

  context(session) {
    const { transport, actions, access, events } = session;
    const ctx = {
      signal: access.signal,
      begin: signal => {
        if (session.armed && this.expired(session)) throw Error('phone_not_armed');
        if (transport.state !== 'ready') {
          if (session.armed) throw Error('phone_paused_or_locked');
          if (transport.state === 'permission') throw Error('请在被控手机上重新授权屏幕共享，授权后可继续当前会话。');
          throw Error('手机连接不可用，请在连接恢复后重新观察手机。');
        }
        return AbortSignal.any([signal, access.signal, transport.epoch.signal]);
      },
      events,
      state: () => transport.state === 'ready' && transport.observation && { ...transport.observation, screen: transport.geometry },
      image: () => transport.state === 'ready' && transport.frame && { frame: transport.frame.subarray(4), screen: transport.geometry },
      armed: session.armed === true,
      needsObservation: () => actions.observationRequired,
      exclusive: (signal, run) => actions.exclusive(signal, run),
    };
    return ctx;
  }

  async call(controller, name, { phone_id, operation_id, ...args }, callerSignal, authorized = () => true) {
    if (callerSignal?.aborted) throw Error('request_cancelled');
    if (!authorized()) throw Error('device_pairing_revoked');
    if (name === 'list_phones') return this.list(controller);
    const { session, device } = this.open(controller, phone_id);
    if (name === 'phone_disarm') {
      this.end(session, 'stopped');
      return { phone_id, disarmed: true };
    }
    if (name === 'phone_release_lease') {
      if (session.lease && session.lease.id !== device.id) throw this.busy(session);
      this.release(session);
      return { phone_id, released: true };
    }
    if (session.transport.state !== 'ready') throw Error('phone_paused_or_locked');
    validateMcpPhoneArgs(name, args);
    const write = name === 'phone_act' || name === 'phone_read_list';
    let lease, running = false;
    const disconnect = () => {
      if (write && session.lease === lease) this.release(session);
    };
    const authAbort = new AbortController();
    const authorization = bindDeviceConnection(device.id, () => authAbort.abort(Error('device_pairing_revoked')));
    try {
      if (!authorization.valid) throw Error('device_pairing_revoked');
      if (write) {
        lease = this.lease(session, device);
        if (lease.running) throw Error('phone_operation_in_progress');
        clearTimeout(lease.timer);
        running = lease.running = true;
        callerSignal?.addEventListener('abort', disconnect, { once: true });
      }
      const signal = AbortSignal.any([authAbort.signal, ...(callerSignal ? [callerSignal] : []),
        ...(lease ? [lease.abort.signal] : [])]);
      const result = await runPhoneTool(this.context(session), name, args, signal);
      signal.throwIfAborted();
      if (!authorized()) throw Error('device_pairing_revoked');
      if (write) {
        const { state: observation, ...receipt } = result;
        return { ...receipt, ...(observation ? { observation } : {}),
          state: phoneBlockReasons.has(receipt.error) ? 'BLOCKED' : receipt.error ? 'FAILED' : 'SUCCEEDED' };
      }
      return result;
    } catch (error) {
      if (!authorized()) {
        disconnect();
        throw Error('device_pairing_revoked');
      }
      if (error.reason === 'outcomeUnknown') throw interrupted();
      if (callerSignal?.aborted && !error.outcomeUnknown) throw Error('request_cancelled');
      throw error;
    } finally {
      authorization.release();
      callerSignal?.removeEventListener('abort', disconnect);
      if (running && session.lease === lease) {
        lease.running = false;
        lease.idleUntil = Date.now() + idleMs;
        lease.timer = setTimeout(() => this.release(session), idleMs);
        lease.timer.unref();
      }
    }
  }
}
