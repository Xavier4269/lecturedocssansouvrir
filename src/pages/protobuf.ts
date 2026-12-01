import { PagesError } from './errors.ts';

/** Lecteur Protocol Buffers minimal, sans schéma, entièrement borné. */
export class Pb {
  pos: number;
  readonly buf: Uint8Array;
  readonly end: number;

  constructor(buf: Uint8Array, start = 0, end = buf.length) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  private fail(detail: string): never {
    throw new PagesError('corrupt', `protobuf: ${detail}`);
  }

  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) this.fail('varint tronqué');
      const b = this.buf[this.pos++];
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    return this.fail('varint trop long');
  }

  /** [numéro de champ, type de fil] */
  tag(): [number, number] {
    const t = this.varint();
    return [Math.floor(t / 8), t % 8];
  }

  take(n: number): Uint8Array {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.end - this.pos) this.fail('longueur hors limites');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  bytes(): Uint8Array {
    return this.take(this.varint());
  }

  skip(wire: number): void {
    switch (wire) {
      case 0: this.varint(); return;
      case 1: this.take(8); return;
      case 2: this.bytes(); return;
      case 5: this.take(4); return;
      default: this.fail(`type de fil non pris en charge (${wire})`);
    }
  }
}
