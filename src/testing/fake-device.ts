/**
 * An in-process stand-in for a dehumidifier: real TCP, real session negotiation and encryption. It behaves as its model says:
 * settings that a mode locks are refused, a unit that ignores settings while off does so here too, and so does one that takes a
 * repeated "on" or "off" for a press of its power button.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

import type { Model } from '../model.js';
import { FrameSplitter } from '../protocol/splitter.js';
import { VERSION_HEADER_LENGTH, type Dps, type ProtocolVersion } from '../protocol/types.js';
import { ciphertext33, Command33, decrypt33, encodeFrame33, encrypt33, FRAME_33 } from '../protocol/v33.js';
import { Command35, decodeFrame35, deriveSessionKey, encodeFrame35, FRAME_35, parsePayload35 } from '../protocol/v35.js';

/** The version header as sent by units, with counters that happen to contain a brace. */
function unitHeader(version: ProtocolVersion): Buffer {
  const header = Buffer.alloc(VERSION_HEADER_LENGTH, 0x7b);
  header.write(version);
  return header;
}

export class FakeDevice {
  /** The current data points. */
  dps: Dps;
  /** Control messages received, in order. */
  readonly controls: Dps[] = [];
  /** Ignore this many control messages before obeying. */
  ignore = 0;
  /** Do not answer this many queries. */
  ignoreQueries = 0;
  /** Apply controls but do not push the result; only a query shows it. */
  silentControls = false;
  /** Data points the unit refuses to change. */
  refuse = new Set<string>();
  /** Stop answering anything, but keep connections open. */
  frozen = false;
  /** How long everything the unit sends takes to arrive. */
  delayMs = 0;
  connections = 0;
  /** Like the real units: a mode change replaces target and fan speed, this much later. By the unit's name for the mode. */
  modeResets: Record<string, Dps> = {};
  modeResetDelayMs = 30;
  /** How long after confirming a repeated "on" or "off" a unit that toggles then does so. */
  toggleDelayMs = 30;
  /** After it was switched on or off, how long it ignores the opposite. */
  powerDeafMs = 0;
  private powerChangedAt = -Infinity;
  /** Hang up right after the session is set up. */
  hangUp = false;
  hangUpOnControl = false;
  private timers: NodeJS.Timeout[] = [];
  private server?: Server;
  /** How to send a status push to each client that has a session. */
  private readonly clients = new Map<Socket, (dps: Dps) => void>();

  /** @param dps the data points it starts with, best taken from the debug log of a real unit */
  constructor(private readonly model: Model, dps: Dps, readonly localKey = '0123456789abcdef') {
    this.dps = { ...dps };
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    this.server = createServer((socket) => this.model.protocol === '3.3' ? this.serve33(socket) : this.serve35(socket));
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.timers.forEach(clearTimeout);
    this.dropClients();
    await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
  }

  /** How the plugin ends the current connection: an error code, or "closed". */
  nextDisconnect(): Promise<string> {
    const [socket] = this.clients.keys();
    return new Promise((resolve) => {
      socket.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
      socket.once('end', () => resolve('closed'));
    });
  }

  dropClients(): void {
    for (const socket of this.clients.keys()) {
      socket.destroy();
    }
    this.clients.clear();
  }

  /** Someone uses the control panel, or a reading changes. */
  change(dps: Dps): void {
    Object.assign(this.dps, dps);
    this.push(dps);
  }

  push(dps: Dps): void {
    for (const send of this.clients.values()) {
      send(dps);
    }
  }

  private write(socket: Socket, data: Buffer): void {
    if (this.frozen) {
      return;
    }
    if (this.delayMs) {
      this.timers.push(setTimeout(() => socket.writable && socket.write(data), this.delayMs));
    } else {
      socket.write(data);
    }
  }

  private obey(dps: Dps): void {
    this.controls.push(dps);
    if (this.hangUpOnControl) {
      this.dropClients();
      return;
    }
    if (this.ignore > 0) {
      this.ignore--;
      return;
    }
    const { power, mode, target, fan, ignoresSettingsWhenOff } = this.model;
    const deaf = ignoresSettingsWhenOff && this.dps[power] !== true;
    const locked = (mode.modes.find(({ value }) => value === this.dps[mode.dp])?.locked ?? []).map((s) => s === 'target' ? target.dp : fan?.dp);
    const accepted = Object.fromEntries(Object.entries(dps).filter(([dp]) => {
      // A unit that is off listens only to "on", and to a mode sent together with it.
      const heard = !deaf || dp === power || dp === mode.dp && dps[power] === true;
      return heard && !this.refuse.has(dp) && !locked.includes(dp);
    }));
    if (power in accepted && accepted[power] !== this.dps[power]) {
      if (performance.now() - this.powerChangedAt < this.powerDeafMs) {
        return;
      }
      this.powerChangedAt = performance.now();
    }
    const newMode = accepted[mode.dp];
    const reset = newMode !== undefined && newMode !== this.dps[mode.dp] ? this.modeResets[String(newMode)] : undefined;
    const toggles = this.model.repeatedPowerToggles && accepted[power] !== undefined && accepted[power] === this.dps[power];
    Object.assign(this.dps, accepted);
    if (!this.silentControls && Object.keys(accepted).length) {
      this.push(accepted);
    }
    if (toggles) {
      this.timers.push(setTimeout(() => this.change({ [power]: !this.dps[power] }), this.toggleDelayMs));
    }
    if (reset) {
      this.timers.push(setTimeout(() => this.change(reset), this.modeResetDelayMs));
    }
  }

  private accept(socket: Socket): void {
    this.connections++;
    socket.on('error', () => undefined);
    socket.on('close', () => this.clients.delete(socket));
  }

  private serve33(socket: Socket): void {
    this.accept(socket);
    const key = Buffer.from(this.localKey, 'latin1');
    const splitter = new FrameSplitter(FRAME_33);
    const ok = Buffer.alloc(4);
    const send = (command: number, payload: Buffer) => this.write(socket, encodeFrame33(1, command, payload));
    this.clients.set(socket, (dps) => {
      send(Command33.STATUS, Buffer.concat([unitHeader('3.3'), encrypt33(JSON.stringify({ devId: 'x', dps, t: 1 }), key)]));
    });
    socket.on('data', (chunk: Buffer) => {
      for (const frame of splitter.push(chunk)) {
        const command = frame.readUInt32BE(8);
        let json: { dps?: Dps };
        try {
          json = JSON.parse(decrypt33(ciphertext33(frame.subarray(16, -8))!, key).toString()) as { dps?: Dps };
        } catch {
          send(command, Buffer.concat([ok, Buffer.from('data format error')]));
          continue;
        }
        if (command === Command33.HEARTBEAT) {
          send(command, ok);
        } else if (command === Command33.QUERY) {
          if (this.ignoreQueries > 0) {
            this.ignoreQueries--;
            continue;
          }
          send(command, Buffer.concat([ok, encrypt33(JSON.stringify({ devId: 'x', dps: this.dps }), key)]));
        } else if (command === Command33.CONTROL) {
          send(command, ok);
          this.obey(json.dps!);
        }
      }
    });
  }

  private serve35(socket: Socket): void {
    this.accept(socket);
    const local = Buffer.from(this.localKey, 'latin1');
    const splitter = new FrameSplitter(FRAME_35);
    const nonce = randomBytes(16);
    const ok = Buffer.alloc(4);
    let clientNonce = Buffer.alloc(0);
    let session: Buffer | undefined;
    const hmac = (data: Buffer) => createHmac('sha256', local).update(data).digest();
    const send = (command: number, payload: Buffer) => this.write(socket, encodeFrame35({ sequence: 1, command, payload }, session ?? local));
    socket.on('data', (chunk: Buffer) => {
      for (const frame of splitter.push(chunk)) {
        let message;
        try {
          message = decodeFrame35(frame, session ?? local);
        } catch {
          socket.destroy();
          return;
        }
        switch (message.command) {
        case Command35.SESSION_START:
          clientNonce = Buffer.from(message.payload);
          send(Command35.SESSION_RESPONSE, Buffer.concat([ok, nonce, hmac(clientNonce)]));
          break;
        case Command35.SESSION_FINISH:
          if (!message.payload.equals(hmac(nonce))) {
            socket.destroy();
            return;
          }
          session = deriveSessionKey(local, clientNonce, nonce);
          if (this.hangUp) {
            socket.destroy();
            return;
          }
          this.clients.set(socket, (dps) => {
            const json = JSON.stringify({ protocol: 4, t: 1, data: { dps } });
            send(Command35.STATUS, Buffer.concat([ok, unitHeader('3.5'), Buffer.from(json)]));
          });
          break;
        case Command35.HEARTBEAT:
          send(Command35.HEARTBEAT, ok);
          break;
        case Command35.QUERY:
          if (this.ignoreQueries > 0) {
            this.ignoreQueries--;
            break;
          }
          send(Command35.QUERY, Buffer.concat([ok, Buffer.from(JSON.stringify({ dps: this.dps }))]));
          break;
        case Command35.CONTROL:
          send(Command35.CONTROL, ok);
          this.obey(parsePayload35(message.payload)!);
          break;
        }
      }
    });
  }
}
