/**
 * Tuya LAN protocol 3.5.
 *
 * Frame: prefix 00006699 | version u16 | sequence u32 | command u32 | length u32 | IV (12) | AES-128-GCM ciphertext | tag (16) | suffix 00009966
 * `length` covers IV + ciphertext + tag. The 14 header bytes after the prefix are the GCM additional data.
 * Frames from the unit can carry a 4-byte return code at the start of the plaintext.
 *
 * The local key only protects the start of a connection, where both sides derive a session key from two random nonces.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { FrameSplitter } from './splitter.js';
import { nowSeconds, parseDps, printable, VERSION_HEADER_LENGTH, versionHeader, type Dps, type Session, type SessionEvent } from './types.js';

export const Command35 = {
  SESSION_START: 0x03,
  SESSION_RESPONSE: 0x04,
  SESSION_FINISH: 0x05,
  STATUS: 0x08,
  HEARTBEAT: 0x09,
  CONTROL: 0x0d,
  QUERY: 0x10,
} as const;

const PREFIX = Buffer.from('00006699', 'hex');
const SUFFIX = Buffer.from('00009966', 'hex');
const HEADER = 18;
const IV = 12;
const TAG = 16;
const RETURN_CODE = 4;
const NONCE = 16;
const DIGEST = 32;

export const FRAME_35 = {
  prefix: PREFIX, suffix: SUFFIX, headerLength: HEADER, lengthOffset: 14, minLength: IV + TAG, lengthIncludesSuffix: false,
};

export interface Message {
  sequence: number;
  command: number;
  payload: Buffer;
}

export function encodeFrame35(message: Message, key: Buffer): Buffer {
  const header = Buffer.alloc(HEADER);
  PREFIX.copy(header, 0);
  header.writeUInt32BE(message.sequence >>> 0, 6);
  header.writeUInt32BE(message.command, 10);
  header.writeUInt32BE(IV + message.payload.length + TAG, 14);
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-128-gcm', key, iv, { authTagLength: TAG });
  cipher.setAAD(header.subarray(4));
  const body = Buffer.concat([cipher.update(message.payload), cipher.final()]);
  return Buffer.concat([header, iv, body, cipher.getAuthTag(), SUFFIX]);
}

/** Decrypts one complete frame. Throws if it was not encrypted with this key or was altered. */
export function decodeFrame35(frame: Buffer, key: Buffer): Message {
  const end = frame.length - SUFFIX.length;
  const decipher = createDecipheriv('aes-128-gcm', key, frame.subarray(HEADER, HEADER + IV), { authTagLength: TAG });
  decipher.setAAD(frame.subarray(4, HEADER));
  decipher.setAuthTag(frame.subarray(end - TAG, end));
  const payload = Buffer.concat([decipher.update(frame.subarray(HEADER + IV, end - TAG)), decipher.final()]);
  return { sequence: frame.readUInt32BE(6), command: frame.readUInt32BE(10), payload };
}

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

export function deriveSessionKey(localKey: Buffer, clientNonce: Buffer, unitNonce: Buffer): Buffer {
  const mixed = Buffer.from(clientNonce.map((byte, i) => byte ^ unitNonce[i]));
  const cipher = createCipheriv('aes-128-gcm', localKey, clientNonce.subarray(0, IV));
  return Buffer.concat([cipher.update(mixed), cipher.final()]);
}

/** Data points in a status push or a query reply; undefined if the message holds none (an ack, for example). */
export function parsePayload35(payload: Buffer): Dps | undefined {
  // The bytes after the version can have any value, a brace included: step over them by length, never search for the JSON.
  let start = payload[0] === 0 ? RETURN_CODE : 0;
  if (/^3\.\d$/.test(payload.toString('latin1', start, start + 3))) {
    start += VERSION_HEADER_LENGTH;
  }
  return parseDps(payload.subarray(start));
}

export class Session35 implements Session {
  readonly opensWithQuery = false;
  private readonly splitter = new FrameSplitter(FRAME_35);
  private readonly clientNonce = randomBytes(NONCE);
  private sessionKey?: Buffer;
  private sequence = 1;

  constructor(private readonly localKey: Buffer) {}

  open(): Buffer {
    return this.encode(Command35.SESSION_START, this.clientNonce);
  }

  query(): Buffer {
    return this.encode(Command35.QUERY, Buffer.from('{}'));
  }

  heartbeat(): Buffer {
    return this.encode(Command35.HEARTBEAT, Buffer.from('{}'));
  }

  control(dps: Dps): Buffer {
    const json = JSON.stringify({ protocol: 5, t: nowSeconds(), data: { dps } });
    return this.encode(Command35.CONTROL, Buffer.concat([versionHeader('3.5'), Buffer.from(json)]));
  }

  receive(chunk: Buffer): SessionEvent[] {
    return this.splitter.push(chunk).flatMap((frame) => this.handle(frame));
  }

  private encode(command: number, payload: Buffer): Buffer {
    return encodeFrame35({ sequence: this.sequence++, command, payload }, this.sessionKey ?? this.localKey);
  }

  private handle(frame: Buffer): SessionEvent[] {
    let message: Message;
    try {
      message = decodeFrame35(frame, this.sessionKey ?? this.localKey);
    } catch {
      return [this.sessionKey ? { type: 'other', text: 'a frame that could not be decrypted' } : { type: 'wrong-key' }];
    }
    if (!this.sessionKey) {
      return message.command === Command35.SESSION_RESPONSE ? this.finish(message.payload) : [];
    }
    const dps = parsePayload35(message.payload);
    if (dps) {
      return [{ type: 'dps', dps, answer: message.command === Command35.QUERY }];
    }
    return message.command === Command35.HEARTBEAT ? [] : [{ type: 'other', text: printable(message.command, message.payload) }];
  }

  /** The unit proves that it holds the local key, and so do we. */
  private finish(payload: Buffer): SessionEvent[] {
    const body = payload.subarray(payload.length - NONCE - DIGEST);
    if (body.length !== NONCE + DIGEST || !timingSafeEqual(body.subarray(NONCE), hmac(this.localKey, this.clientNonce))) {
      return [{ type: 'wrong-key' }];
    }
    const unitNonce = body.subarray(0, NONCE);
    const data = this.encode(Command35.SESSION_FINISH, hmac(this.localKey, unitNonce));
    this.sessionKey = deriveSessionKey(this.localKey, this.clientNonce, unitNonce);
    return [{ type: 'send', data }, { type: 'ready' }];
  }
}
