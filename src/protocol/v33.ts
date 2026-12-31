/**
 * Tuya LAN protocol 3.3.
 *
 * Frame: prefix 000055aa | sequence u32 | command u32 | length u32 | payload | CRC-32 | suffix 0000aa55
 * `length` covers payload + CRC + suffix. Payloads are JSON encrypted with the local key (AES-128-ECB).
 * Control and status messages have a plain version header before the ciphertext; replies start with a 4-byte return code.
 */

import { createCipheriv, createDecipheriv } from 'node:crypto';
import { crc32 } from 'node:zlib';

import { FrameSplitter } from './splitter.js';
import { nowSeconds, parseDps, printable, VERSION_HEADER_LENGTH, versionHeader, type Dps, type Session, type SessionEvent } from './types.js';

export const Command33 = {
  CONTROL: 0x07,
  STATUS: 0x08,
  HEARTBEAT: 0x09,
  QUERY: 0x0a,
} as const;

const PREFIX = Buffer.from('000055aa', 'hex');
const SUFFIX = Buffer.from('0000aa55', 'hex');
const HEADER = 16;
const CRC = 4;
const RETURN_CODE = 4;
const BLOCK = 16;

export const FRAME_33 = {
  prefix: PREFIX, suffix: SUFFIX, headerLength: HEADER, lengthOffset: 12, minLength: CRC + SUFFIX.length, lengthIncludesSuffix: true,
};

export function encodeFrame33(sequence: number, command: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER);
  PREFIX.copy(header, 0);
  header.writeUInt32BE(sequence >>> 0, 4);
  header.writeUInt32BE(command, 8);
  header.writeUInt32BE(payload.length + CRC + SUFFIX.length, 12);
  const body = Buffer.concat([header, payload]);
  const crc = Buffer.alloc(CRC);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([body, crc, SUFFIX]);
}

export function encrypt33(json: string, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
}

export function decrypt33(data: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** The encrypted part of a payload, without return code and version header. Empty for acks, undefined for plain text. */
export function ciphertext33(payload: Buffer): Buffer | undefined {
  for (const start of [0, RETURN_CODE]) {
    if (payload.toString('latin1', start, start + 3) === '3.3') {
      return payload.subarray(start + VERSION_HEADER_LENGTH);
    }
  }
  const body = payload.length % BLOCK === RETURN_CODE ? payload.subarray(RETURN_CODE) : payload;
  return body.length % BLOCK === 0 ? body : undefined;
}

export class Session33 implements Session {
  readonly opensWithQuery = true;
  private readonly splitter = new FrameSplitter(FRAME_33);
  private sequence = 1;
  private ready = false;

  constructor(
    private readonly localKey: Buffer,
    private readonly deviceId: string,
  ) {}

  /** There is no handshake: the first readable answer proves that the key is right. */
  open(): Buffer {
    return this.query();
  }

  query(): Buffer {
    const id = this.deviceId;
    return this.encode(Command33.QUERY, encrypt33(JSON.stringify({ gwId: id, devId: id, uid: id, t: String(nowSeconds()) }), this.localKey));
  }

  heartbeat(): Buffer {
    return this.encode(Command33.HEARTBEAT, encrypt33('{}', this.localKey));
  }

  control(dps: Dps): Buffer {
    const json = JSON.stringify({ devId: this.deviceId, uid: this.deviceId, t: String(nowSeconds()), dps });
    return this.encode(Command33.CONTROL, Buffer.concat([versionHeader('3.3'), encrypt33(json, this.localKey)]));
  }

  receive(chunk: Buffer): SessionEvent[] {
    return this.splitter.push(chunk).flatMap((frame) => this.handle(frame));
  }

  private encode(command: number, payload: Buffer): Buffer {
    return encodeFrame33(this.sequence++, command, payload);
  }

  private handle(frame: Buffer): SessionEvent[] {
    const end = frame.length - SUFFIX.length - CRC;
    const command = frame.readUInt32BE(8);
    const payload = frame.subarray(HEADER, end);
    if (crc32(frame.subarray(0, end)) !== frame.readUInt32BE(end)) {
      return [{ type: 'other', text: 'a damaged frame' }];
    }
    const data = ciphertext33(payload);
    if (!data?.length) {
      return command === Command33.HEARTBEAT ? [] : [{ type: 'other', text: printable(command, payload) }];
    }
    let json: Buffer;
    try {
      json = decrypt33(data, this.localKey);
    } catch {
      return [this.ready ? { type: 'other', text: 'a frame that could not be decrypted' } : { type: 'wrong-key' }];
    }
    const dps = parseDps(json);
    if (!dps) {
      return command === Command33.HEARTBEAT ? [] : [{ type: 'other', text: printable(command, json) }];
    }
    const event = { type: 'dps', dps, answer: command === Command33.QUERY } as const;
    const first = !this.ready;
    this.ready = true;
    return first ? [{ type: 'ready' }, event] : [event];
  }
}
