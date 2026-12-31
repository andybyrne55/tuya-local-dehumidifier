/** What every Tuya LAN protocol version offers to the connection. */

export type DpValue = boolean | number | string;
/** Data points: the unit's settings and readings, by number. */
export type Dps = Record<string, DpValue>;

export type SessionEvent =
  | { type: 'send'; data: Buffer }
  /** Commands can be sent from now on. */
  | { type: 'ready' }
  /** Data points, sent by the unit of its own accord or as the answer to a query. */
  | { type: 'dps'; dps: Dps; answer: boolean }
  /** The unit's answer cannot be read with this local key. */
  | { type: 'wrong-key' }
  /** Anything else, for the debug log. */
  | { type: 'other'; text: string };

/** The protocol state of one TCP connection. No I/O: bytes in, events and bytes out. */
export interface Session {
  /** Whether `open()` is a query, so that an answer to it will come. */
  readonly opensWithQuery: boolean;
  /** What to send as soon as the connection is open. */
  open(): Buffer;
  receive(chunk: Buffer): SessionEvent[];
  /** Asks for all data points. */
  query(): Buffer;
  control(dps: Dps): Buffer;
  heartbeat(): Buffer;
}

export const PROTOCOL_VERSIONS = ['3.3', '3.5'] as const;
export type ProtocolVersion = typeof PROTOCOL_VERSIONS[number];

export const MAX_FRAME = 8192;
/** A version such as "3.5" followed by 12 bytes, which are zero when sent by us and counters when sent by the unit. */
export const VERSION_HEADER_LENGTH = 15;

export function versionHeader(version: ProtocolVersion): Buffer {
  return Buffer.concat([Buffer.from(version), Buffer.alloc(VERSION_HEADER_LENGTH - version.length)]);
}

export function parseDps(json: Buffer): Dps | undefined {
  try {
    const message = JSON.parse(json.toString('utf8')) as { dps?: unknown; data?: { dps?: unknown } } | null;
    const dps = message?.dps ?? message?.data?.dps;
    if (typeof dps !== 'object' || dps === null || Array.isArray(dps)) {
      return undefined;
    }
    return Object.fromEntries(Object.entries(dps).filter((entry): entry is [string, DpValue] => ['boolean', 'number', 'string'].includes(typeof entry[1])));
  } catch {
    return undefined;
  }
}

export function printable(command: number, payload: Buffer): string {
  return `command ${command}: ${payload.toString('latin1').replace(/[^\x20-\x7e]/g, '.') || '(empty)'}`;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
