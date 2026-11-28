// A small OSC 1.0 reader and writer with no dependencies: messages and bundles, the argument types
// the audio desks use (i f s b, plus h d T F N I on read), and the two ways OSC travels over TCP
// (SLIP, as in OSC 1.1, and a 4-byte length in front, as in OSC 1.0). Kept to one file so other
// modules that speak OSC (WING, QLab, ZoomOSC) can copy it as it is.

export type OscArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 's'; value: string }
  | { type: 'b'; value: Uint8Array }
  | { type: 'h'; value: bigint }
  | { type: 'd'; value: number }
  | { type: 'T' | 'F' | 'N' | 'I'; value: boolean | null };

export interface OscMessage {
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  /** The OSC timetag as a 64-bit number; 1n means "now". */
  timetag: bigint;
  elements: (OscMessage | OscBundle)[];
}

export class OscError extends Error {}

const enc = new TextEncoder();
const dec = new TextDecoder();

const pad4 = (n: number) => (n + 3) & ~3;

function oscString(s: string): Uint8Array {
  const bytes = enc.encode(s);
  const out = new Uint8Array(pad4(bytes.length + 1)); // at least one NUL, then to a multiple of 4
  out.set(bytes);
  return out;
}

/** Shorthands: a JS number is an int when whole, else a float; use {type:'f'} to force a float. */
export type ArgLike = OscArg | number | string | boolean | Uint8Array;

export function arg(v: ArgLike): OscArg {
  if (typeof v === 'object' && !(v instanceof Uint8Array)) return v;
  if (typeof v === 'string') return { type: 's', value: v };
  if (typeof v === 'boolean') return { type: v ? 'T' : 'F', value: v };
  if (v instanceof Uint8Array) return { type: 'b', value: v };
  return Number.isInteger(v) ? { type: 'i', value: v } : { type: 'f', value: v };
}

export function encodeMessage(address: string, args: ArgLike[] = []): Uint8Array {
  if (!address.startsWith('/')) throw new OscError(`OSC address must start with /: ${address}`);
  const list = args.map(arg);
  const parts: Uint8Array[] = [oscString(address), oscString(',' + list.map((a) => a.type).join(''))];
  for (const a of list) {
    switch (a.type) {
      case 'i': {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setInt32(0, a.value | 0);
        parts.push(b);
        break;
      }
      case 'f': {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setFloat32(0, a.value);
        parts.push(b);
        break;
      }
      case 'd': {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setFloat64(0, a.value);
        parts.push(b);
        break;
      }
      case 'h': {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigInt64(0, a.value);
        parts.push(b);
        break;
      }
      case 's':
        parts.push(oscString(a.value));
        break;
      case 'b': {
        const b = new Uint8Array(4 + pad4(a.value.length));
        new DataView(b.buffer).setInt32(0, a.value.length);
        b.set(a.value, 4);
        parts.push(b);
        break;
      }
      default:
        break; // T F N I carry no data
    }
  }
  return concat(parts);
}

export function encodeBundle(b: OscBundle): Uint8Array {
  const head = new Uint8Array(16);
  head.set(oscString('#bundle'));
  new DataView(head.buffer).setBigUint64(8, b.timetag);
  const parts: Uint8Array[] = [head];
  for (const e of b.elements) {
    const body = 'address' in e ? encodeMessage(e.address, e.args) : encodeBundle(e);
    const size = new Uint8Array(4);
    new DataView(size.buffer).setInt32(0, body.length);
    parts.push(size, body);
  }
  return concat(parts);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

class Reader {
  private view: DataView;
  pos = 0;
  constructor(private buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  need(n: number): void {
    if (this.pos + n > this.buf.length) throw new OscError('OSC packet is cut short');
  }
  string(): string {
    const end = this.buf.indexOf(0, this.pos);
    if (end < 0) throw new OscError('OSC string has no end');
    const s = dec.decode(this.buf.subarray(this.pos, end));
    this.pos = pad4(end + 1);
    if (this.pos > this.buf.length) this.pos = this.buf.length; // some senders leave off the last padding
    return s;
  }
  int32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos);
    this.pos += 4;
    return v;
  }
  float32(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const b = this.buf.slice(this.pos, this.pos + n);
    this.pos += pad4(n);
    return b;
  }
  int64(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.pos);
    this.pos += 8;
    return v;
  }
  float64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos);
    this.pos += 8;
    return v;
  }
}

/** Reads one packet: a message or a bundle. Throws OscError on anything malformed. */
export function decode(buf: Uint8Array): OscMessage | OscBundle {
  if (buf.length >= 8 && buf[0] === 0x23 && dec.decode(buf.subarray(0, 8)) === '#bundle\0') return decodeBundle(buf);
  return decodeMessage(buf);
}

export function decodeMessage(buf: Uint8Array): OscMessage {
  const r = new Reader(buf);
  const address = r.string();
  if (!address.startsWith('/')) throw new OscError('Not an OSC message');
  if (r.pos >= buf.length) return { address, args: [] }; // OSC 1.0 allows a message with no type tags
  const tags = r.string();
  if (!tags.startsWith(',')) throw new OscError('OSC type tags missing');
  const args: OscArg[] = [];
  for (const t of tags.slice(1)) {
    switch (t) {
      case 'i':
        args.push({ type: 'i', value: r.int32() });
        break;
      case 'f':
        args.push({ type: 'f', value: r.float32() });
        break;
      case 's':
      case 'S':
        args.push({ type: 's', value: r.string() });
        break;
      case 'b':
        args.push({ type: 'b', value: r.bytes(r.int32()) });
        break;
      case 'h':
      case 't':
        args.push({ type: 'h', value: r.int64() });
        break;
      case 'd':
        args.push({ type: 'd', value: r.float64() });
        break;
      case 'T':
        args.push({ type: 'T', value: true });
        break;
      case 'F':
        args.push({ type: 'F', value: false });
        break;
      case 'N':
        args.push({ type: 'N', value: null });
        break;
      case 'I':
        args.push({ type: 'I', value: null });
        break;
      case 'c':
      case 'r':
      case 'm':
        r.int32(); // char, colour and MIDI: 4 bytes the desks don't send; skipped
        break;
      default:
        throw new OscError(`Unknown OSC type tag ${t}`);
    }
  }
  return { address, args };
}

function decodeBundle(buf: Uint8Array): OscBundle {
  const r = new Reader(buf);
  r.string();
  r.need(8);
  const timetag = new DataView(buf.buffer, buf.byteOffset + r.pos, 8).getBigUint64(0);
  r.pos += 8;
  const elements: (OscMessage | OscBundle)[] = [];
  while (r.pos < buf.length) {
    const size = r.int32();
    if (size < 0) throw new OscError('Bad OSC bundle element size');
    r.need(size);
    elements.push(decode(buf.subarray(r.pos, r.pos + size)));
    r.pos += size;
  }
  return { timetag, elements };
}

/** Every message in a packet, bundles flattened. */
export function messages(p: OscMessage | OscBundle): OscMessage[] {
  return 'address' in p ? [p] : p.elements.flatMap(messages);
}

// ---- TCP framing ---------------------------------------------------------------------------------

const END = 0xc0;
const ESC = 0xdb;
const ESC_END = 0xdc;
const ESC_ESC = 0xdd;

/** SLIP (OSC 1.1 over a stream): END, the packet with END and ESC escaped, END. */
export function slipEncode(packet: Uint8Array): Uint8Array {
  const out: number[] = [END];
  for (const b of packet) {
    if (b === END) out.push(ESC, ESC_END);
    else if (b === ESC) out.push(ESC, ESC_ESC);
    else out.push(b);
  }
  out.push(END);
  return Uint8Array.from(out);
}

/** Feeds stream chunks in, calls back with each whole SLIP packet. */
export class SlipDecoder {
  private cur: number[] = [];
  private esc = false;
  constructor(private onPacket: (p: Uint8Array) => void) {}
  push(chunk: Uint8Array): void {
    for (const b of chunk) {
      if (this.esc) {
        this.cur.push(b === ESC_END ? END : b === ESC_ESC ? ESC : b);
        this.esc = false;
      } else if (b === ESC) this.esc = true;
      else if (b === END) {
        if (this.cur.length) this.onPacket(Uint8Array.from(this.cur));
        this.cur = [];
      } else this.cur.push(b);
    }
  }
}

/** OSC 1.0 over a stream: a 4-byte big-endian length in front of each packet. */
export function lengthEncode(packet: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + packet.length);
  new DataView(out.buffer).setInt32(0, packet.length);
  out.set(packet, 4);
  return out;
}

export class LengthDecoder {
  private buf: Uint8Array = new Uint8Array(0);
  constructor(
    private onPacket: (p: Uint8Array) => void,
    private max = 1 << 20
  ) {}
  push(chunk: Uint8Array): void {
    this.buf = concat([this.buf, chunk]);
    while (this.buf.length >= 4) {
      const n = new DataView(this.buf.buffer, this.buf.byteOffset, 4).getInt32(0);
      if (n < 0 || n > this.max) throw new OscError(`OSC packet length ${n} out of range`);
      if (this.buf.length < 4 + n) return;
      this.onPacket(this.buf.slice(4, 4 + n));
      this.buf = this.buf.slice(4 + n);
    }
  }
}

/** The first argument as a number, string or null, for the many addresses that carry one value. */
export function first(m: OscMessage): number | string | boolean | null {
  const a = m.args[0];
  if (!a) return null;
  if (a.type === 'b') return null;
  if (a.type === 'h') return Number(a.value);
  return a.value;
}
