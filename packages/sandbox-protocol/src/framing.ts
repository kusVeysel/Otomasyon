import { EventEmitter } from 'node:events';
import { EngineError } from '@otonom/shared';

export const HEADER_BYTES = 4;
/** uint32 range; frames are additionally bounded by each decoder's `maxFrameBytes`. */
export const ABSOLUTE_MAX_FRAME = 0xffff_ffff;

/** Encodes one message as `uint32be(length) || utf8(json)`. */
export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > ABSOLUTE_MAX_FRAME) throw new EngineError('PROTOCOL_ERROR', 'Frame exceeds uint32 length');
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export interface FrameDecoderEvents {
  frame: [message: unknown, byteLength: number];
  oversize: [declaredLength: number];
  error: [error: EngineError];
}

/**
 * Incremental decoder for length-prefixed JSON frames. Declared lengths above `maxFrameBytes` are
 * rejected *before* buffering the body, so a hostile peer cannot force unbounded allocation.
 */
export class FrameDecoder extends EventEmitter<FrameDecoderEvents> {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private expected: number | null = null;
  private halted = false;

  constructor(private readonly maxFrameBytes: number) {
    super();
  }

  push(chunk: Buffer): void {
    if (this.halted) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    for (;;) {
      if (this.expected === null) {
        if (this.buffered < HEADER_BYTES) return;
        const header = this.take(HEADER_BYTES);
        const length = header.readUInt32BE(0);
        if (length > this.maxFrameBytes) {
          this.halted = true;
          this.emit('oversize', length);
          return;
        }
        this.expected = length;
      }
      if (this.buffered < this.expected) return;
      const body = this.take(this.expected);
      this.expected = null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        this.halted = true;
        this.emit('error', new EngineError('PROTOCOL_ERROR', 'Frame body is not valid UTF-8 JSON'));
        return;
      }
      this.emit('frame', parsed, body.length);
    }
  }

  /** Bytes received but not yet consumed (useful for detecting truncated streams at EOF). */
  get pendingBytes(): number {
    return this.buffered;
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? (this.chunks[0] as Buffer) : Buffer.concat(this.chunks, this.buffered);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.buffered = rest.length;
    return Buffer.from(out);
  }
}
