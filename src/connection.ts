/**
 * One persistent connection to a unit: session, heartbeat, polling and reconnecting.
 *
 * Events: 'dps' (data points received), 'ready' (commands can be sent), 'closed' (connection lost, reason).
 */

import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

import type { DeviceLogger } from './logger.js';
import type { Dps, ProtocolVersion, Session, SessionEvent } from './protocol/types.js';
import { Session33 } from './protocol/v33.js';
import { Session35 } from './protocol/v35.js';

export interface ConnectionTimings {
  /** Connecting plus setting up the session. */
  setupTimeoutMs: number;
  heartbeatMs: number;
  /** Nothing received for this long: the connection is dead. */
  silenceMs: number;
  pollMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
}

export const DEFAULT_TIMINGS: ConnectionTimings = {
  setupTimeoutMs: 8_000,
  heartbeatMs: 10_000,
  silenceMs: 25_000,
  pollMs: 60_000,
  reconnectMinMs: 1_000,
  reconnectMaxMs: 30_000,
};

export interface ConnectionOptions {
  host: string;
  port: number;
  deviceId: string;
  localKey: string;
  protocol: ProtocolVersion;
}

const KEY_HINT = 'The key changes whenever the unit is paired again: get the new key and update the plugin settings.';
const REFUSALS_BEFORE_HINT = 5;

interface ConnectionEvents {
  dps: [Dps];
  ready: [];
  closed: [string];
}

export class Connection extends EventEmitter<ConnectionEvents> {
  private readonly timings: ConnectionTimings;
  private socket?: Socket;
  private session?: Session;
  private ready = false;
  private lastReceived = 0;
  private unanswered = 0;
  /** Connections in a row that failed or did not last. */
  private failures = 0;
  private readySince = 0;
  /** Those of them where the unit accepted the connection but not the session. */
  private refusals = 0;
  private keyReported = false;
  private stopped = true;
  private setupTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private intervals: NodeJS.Timeout[] = [];

  constructor(
    private readonly options: ConnectionOptions,
    private readonly log: DeviceLogger,
    timings: Partial<ConnectionTimings> = {},
  ) {
    super();
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  get isReady(): boolean {
    return this.ready;
  }

  /** Whether every query has been answered, so that the last answer is the current state and not that of a moment ago. */
  get isUpToDate(): boolean {
    return this.unanswered === 0;
  }

  /** Drops the connection and sets up a new one, so that nothing that was sent on it can still arrive. */
  reset(reason: string): void {
    if (this.ready) {
      this.drop(reason);
    }
  }

  /** Does not wait for the next attempt, because someone wants something from the unit now. */
  hurry(): void {
    if (this.reconnectTimer && !this.socket && !this.stopped) {
      clearTimeout(this.reconnectTimer);
      this.connect();
    }
  }

  /** For when it is clear that no more answers will come: some query was lost. */
  forgetQueries(): void {
    this.unanswered = 0;
  }

  start(): void {
    if (this.stopped) {
      this.stopped = false;
      this.connect();
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.teardown();
  }

  /** Asks the unit for all its data points; the answer arrives as a 'dps' event. */
  query(): void {
    if (this.ready) {
      this.unanswered++;
    }
    this.sendWhenReady((session) => session.query());
  }

  control(dps: Dps): void {
    this.log.debug(`> ${JSON.stringify(dps)}`);
    this.sendWhenReady((session) => session.control(dps));
  }

  private createSession(): Session {
    const { protocol, localKey, deviceId } = this.options;
    const key = Buffer.from(localKey, 'latin1');
    return protocol === '3.3' ? new Session33(key, deviceId) : new Session35(key);
  }

  private connect(): void {
    this.reconnectTimer = undefined;
    const socket = new Socket();
    this.socket = socket;
    // Handlers ignore sockets that have already been replaced.
    const guarded = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
      if (this.socket === socket) {
        fn(...args);
      }
    };
    socket.setNoDelay(true);
    socket.on('connect', guarded(() => {
      this.session = this.createSession();
      socket.write(this.session.open());
    }));
    socket.on('data', guarded((chunk: Buffer) => {
      this.lastReceived = performance.now();
      try {
        for (const event of this.session?.receive(chunk) ?? []) {
          if (this.socket !== socket) {
            return;
          }
          this.handle(event);
        }
      } catch (err) {
        // Nothing a unit sends may take Homebridge down.
        this.log.error(`Unexpected error while reading from the unit: ${String(err)}`);
        this.drop('unexpected error');
      }
    }));
    socket.on('error', guarded((err: Error) => this.drop(err.message)));
    socket.on('close', guarded(() => this.drop('closed by the unit')));
    this.setupTimer = setTimeout(guarded(() => this.drop('no answer')), this.timings.setupTimeoutMs);
    socket.connect(this.options.port, this.options.host);
  }

  private handle(event: SessionEvent): void {
    switch (event.type) {
    case 'send':
      this.socket?.write(event.data);
      break;
    case 'ready':
      this.established();
      break;
    case 'dps':
      this.log.debug(`< ${JSON.stringify(event.dps)}`);
      if (event.answer && this.unanswered > 0) {
        this.unanswered--;
      }
      this.emit('dps', event.dps);
      break;
    case 'wrong-key':
      this.reportKey('The local key was not accepted.');
      this.drop('wrong local key');
      break;
    case 'other':
      this.log.debug(`< ${event.text}`);
      break;
    }
  }

  private established(): void {
    clearTimeout(this.setupTimer);
    this.ready = true;
    this.unanswered = this.session?.opensWithQuery ? 1 : 0;
    this.readySince = performance.now();
    this.refusals = 0;
    this.keyReported = false;
    this.intervals = [
      setInterval(() => this.heartbeat(), this.timings.heartbeatMs),
      setInterval(() => this.query(), this.timings.pollMs),
    ];
    this.emit('ready');
    this.query();
  }

  private heartbeat(): void {
    if (performance.now() - this.lastReceived > this.timings.silenceMs) {
      this.drop('stopped answering');
      return;
    }
    this.sendWhenReady((session) => session.heartbeat());
  }

  private sendWhenReady(message: (session: Session) => Buffer): void {
    if (this.ready && this.session) {
      this.socket?.write(message(this.session));
    }
  }

  private reportKey(problem: string): void {
    if (!this.keyReported) {
      this.keyReported = true;
      this.log.error(`${problem} ${KEY_HINT}`);
    }
  }

  private drop(reason: string): void {
    if (this.session && !this.ready) {
      // A unit given a wrong key usually just hangs up or stays silent, so say so once it keeps happening.
      this.refusals++;
      if (this.refusals === REFUSALS_BEFORE_HINT) {
        this.reportKey('The unit does not talk to the plugin. Either another app or plugin is connected to it, as some units accept '
          + 'only one at a time, or the local key is wrong.');
      }
    }
    const { reconnectMinMs, reconnectMaxMs } = this.timings;
    if (this.ready && performance.now() - this.readySince > reconnectMaxMs) {
      this.failures = 0;
    }
    this.teardown();
    if (this.stopped) {
      return;
    }
    const delay = this.keyReported ? reconnectMaxMs : Math.min(reconnectMaxMs, reconnectMinMs * 2 ** Math.min(this.failures, 10));
    this.failures++;
    this.log.debug(`Connection lost (${reason}); retrying in ${Math.round(delay / 1000)} s`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.emit('closed', reason);
  }

  private teardown(): void {
    clearTimeout(this.setupTimer);
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    this.intervals = [];
    this.ready = false;
    this.session = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.on('error', () => undefined);
    // The operating system keeps resending what was written to a closed socket, for a minute or more. After a WiFi dropout a
    // command could so arrive long after it was given up. A reset throws that away.
    if (socket?.connecting) {
      socket.destroy();
    } else {
      socket?.resetAndDestroy();
    }
  }
}
