import { MAX_FRAME } from './types.js';

export interface FrameFormat {
  prefix: Buffer;
  suffix: Buffer;
  headerLength: number;
  /** Offset of the length field in the header. */
  lengthOffset: number;
  minLength: number;
  /** Whether the length field counts the suffix. */
  lengthIncludesSuffix: boolean;
}

/** Splits a TCP byte stream into complete frames, resynchronising after garbage. */
export class FrameSplitter {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly format: FrameFormat) {}

  push(chunk: Buffer): Buffer[] {
    const { prefix, suffix, headerLength, lengthOffset, minLength, lengthIncludesSuffix } = this.format;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const frames: Buffer[] = [];
    for (;;) {
      const start = this.buffer.indexOf(prefix);
      if (start < 0) {
        // Keep the last bytes: they may be the beginning of a prefix.
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - (prefix.length - 1)));
        return frames;
      }
      this.buffer = this.buffer.subarray(start);
      if (this.buffer.length < headerLength) {
        return frames;
      }
      const length = this.buffer.readUInt32BE(lengthOffset);
      if (length < minLength || length > MAX_FRAME) {
        this.buffer = this.buffer.subarray(prefix.length);
        continue;
      }
      const total = headerLength + length + (lengthIncludesSuffix ? 0 : suffix.length);
      if (this.buffer.length < total) {
        return frames;
      }
      if (!this.buffer.subarray(total - suffix.length, total).equals(suffix)) {
        this.buffer = this.buffer.subarray(prefix.length);
        continue;
      }
      frames.push(Buffer.from(this.buffer.subarray(0, total)));
      this.buffer = this.buffer.subarray(total);
    }
  }
}
