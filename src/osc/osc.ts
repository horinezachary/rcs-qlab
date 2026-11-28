// A small OSC 1.0 reader and writer with the two TCP framings and UDP, and no dependencies.
//
// Written for the QLab module and kept free of anything QLab-specific so the other OSC modules (X32 / X Air,
// WING, ZoomOSC) can copy this one file. It covers what show equipment uses: int32 (i), float32 (f),
// string (s), blob (b), int64 (h), float64 (d), true/false/nil/impulse (T F N I), and bundles on the way in.
//
// TCP framing: OSC 1.1 (QLab 3 and later, ZoomOSC) sends SLIP-framed packets; OSC 1.0 over TCP sends each
// packet after a 4-byte big-endian length. UDP sends one packet per datagram (X32, WING).

import { EventEmitter } from 'node:events';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { connect as tcpConnect, type Socket } from 'node:net';

export type OscArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 'd'; value: number }
  | { type: 'h'; value: bigint }
  | { type: 's'; value: string }
  | { type: 'b'; value: Buffer }
  | { type: 'T' | 'F' | 'N' | 'I'; value?: undefined };

export interface OscMessage {
  address: string;
  args: OscArg[];
}

/** Plain values become typed arguments: whole numbers int32, other numbers float32, booleans T/F. */
export type OscValue = OscArg | string | number | boolean | Buffer | null;

export function arg(v: OscValue): OscArg {
  if (v === null) return { type: 'N' };
  if (typeof v === 'string') return { type: 's', value: v };
  if (typeof v === 'boolean') return { type: v ? 'T' : 'F' };
  if (typeof v === 'number') return Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff ? { type: 'i', value: v } : { type: 'f', value: v };
  if (Buffer.isBuffer(v)) return { type: 'b', value: v };
  return v;
}

/** An argument as a plain JavaScript value. */
export function valueOf(a: OscArg | undefined): string | number | boolean | bigint | Buffer | null | undefined {
  if (!a) return undefined;
  if (a.type === 'T') return true;
  if (a.type === 'F') return false;
  if (a.type === 'N' || a.type === 'I') return null;
  return a.value;
}

// ---- encoding ----------------------------------------------------------------------------------

function pad4(n: number): number {
  return (n + 3) & ~3;
}

function oscString(s: string): Buffer {
  const raw = Buffer.from(s, 'utf8');
  const out = Buffer.alloc(pad4(raw.length + 1));
  raw.copy(out);
  return out;
}

export function encode(address: string, args: OscValue[] = []): Buffer {
  const typed = args.map(arg);
  const parts: Buffer[] = [oscString(address), oscString(',' + typed.map((a) => a.type).join(''))];
  for (const a of typed) {
    switch (a.type) {
      case 'i': {
        const b = Buffer.alloc(4);
        b.writeInt32BE(a.value);
        parts.push(b);
        break;
      }
      case 'f': {
        const b = Buffer.alloc(4);
        b.writeFloatBE(a.value);
        parts.push(b);
        break;
      }
      case 'd': {
        const b = Buffer.alloc(8);
        b.writeDoubleBE(a.value);
        parts.push(b);
        break;
      }
      case 'h': {
        const b = Buffer.alloc(8);
        b.writeBigInt64BE(a.value);
        parts.push(b);
        break;
      }
      case 's':
        parts.push(oscString(a.value));
        break;
      case 'b': {
        const len = Buffer.alloc(4);
        len.writeInt32BE(a.value.length);
        const body = Buffer.alloc(pad4(a.value.length));
        a.value.copy(body);
        parts.push(len, body);
        break;
      }
    }
  }
  return Buffer.concat(parts);
}

// ---- decoding ----------------------------------------------------------------------------------

export class OscError extends Error {}

function readString(buf: Buffer, at: number): [string, number] {
  const end = buf.indexOf(0, at);
  if (end < 0) throw new OscError('OSC string has no end');
  return [buf.toString('utf8', at, end), pad4(end + 1)];
}

/** One packet: a message, or every message of a bundle (and of bundles inside it), in order. */
export function decode(buf: Buffer): OscMessage[] {
  if (buf.length >= 8 && buf.toString('latin1', 0, 8) === '#bundle\0') {
    const out: OscMessage[] = [];
    let at = 16; // "#bundle\0" and the 8-byte time tag
    while (at + 4 <= buf.length) {
      const size = buf.readInt32BE(at);
      at += 4;
      if (size < 0 || at + size > buf.length) throw new OscError('OSC bundle element runs past the end');
      out.push(...decode(buf.subarray(at, at + size)));
      at += size;
    }
    return out;
  }
  let [address, at] = readString(buf, 0);
  if (!address.startsWith('/')) throw new OscError('Not an OSC message');
  const args: OscArg[] = [];
  if (at >= buf.length) return [{ address, args }]; // very old senders leave out the type tags
  let tags: string;
  [tags, at] = readString(buf, at);
  if (!tags.startsWith(',')) throw new OscError('OSC type tags missing');
  const need = (n: number) => {
    if (at + n > buf.length) throw new OscError('OSC argument runs past the end');
  };
  for (const t of tags.slice(1)) {
    switch (t) {
      case 'i':
        need(4);
        args.push({ type: 'i', value: buf.readInt32BE(at) });
        at += 4;
        break;
      case 'f':
        need(4);
        args.push({ type: 'f', value: buf.readFloatBE(at) });
        at += 4;
        break;
      case 'd':
        need(8);
        args.push({ type: 'd', value: buf.readDoubleBE(at) });
        at += 8;
        break;
      case 'h':
        need(8);
        args.push({ type: 'h', value: buf.readBigInt64BE(at) });
        at += 8;
        break;
      case 't': // a time tag: kept as int64
        need(8);
        args.push({ type: 'h', value: buf.readBigUInt64BE(at) as bigint });
        at += 8;
        break;
      case 's':
      case 'S': {
        let s: string;
        [s, at] = readString(buf, at);
        args.push({ type: 's', value: s });
        break;
      }
      case 'b': {
        need(4);
        const len = buf.readInt32BE(at);
        at += 4;
        need(len);
        args.push({ type: 'b', value: Buffer.from(buf.subarray(at, at + len)) });
        at = pad4(at + len);
        break;
      }
      case 'r':
      case 'c':
      case 'm': // colour, char, MIDI: four bytes, read as an int
        need(4);
        args.push({ type: 'i', value: buf.readInt32BE(at) });
        at += 4;
        break;
      case 'T':
      case 'F':
      case 'N':
      case 'I':
        args.push({ type: t });
        break;
      default:
        throw new OscError(`Unknown OSC type tag ${t}`);
    }
  }
  return [{ address, args }];
}

// ---- framing -----------------------------------------------------------------------------------

const END = 0xc0;
const ESC = 0xdb;
const ESC_END = 0xdc;
const ESC_ESC = 0xdd;

/** SLIP (RFC 1055) as OSC 1.1 uses it: END before and after each packet. */
export function slipEncode(packet: Buffer): Buffer {
  const out: number[] = [END];
  for (const byte of packet) {
    if (byte === END) out.push(ESC, ESC_END);
    else if (byte === ESC) out.push(ESC, ESC_ESC);
    else out.push(byte);
  }
  out.push(END);
  return Buffer.from(out);
}

export interface Framer {
  /** Feeds received bytes; returns the whole packets found so far. */
  push(chunk: Buffer): Buffer[];
  frame(packet: Buffer): Buffer;
}

export function slipFramer(maxPacket = 4 * 1024 * 1024): Framer {
  let cur: number[] = [];
  let esc = false;
  return {
    frame: slipEncode,
    push(chunk) {
      const out: Buffer[] = [];
      for (const byte of chunk) {
        if (esc) {
          cur.push(byte === ESC_END ? END : byte === ESC_ESC ? ESC : byte);
          esc = false;
        } else if (byte === ESC) esc = true;
        else if (byte === END) {
          if (cur.length) out.push(Buffer.from(cur));
          cur = [];
        } else {
          cur.push(byte);
          if (cur.length > maxPacket) throw new OscError('OSC packet too large');
        }
      }
      return out;
    }
  };
}

export function lengthFramer(maxPacket = 4 * 1024 * 1024): Framer {
  let pending: Buffer = Buffer.alloc(0);
  return {
    frame(packet) {
      const len = Buffer.alloc(4);
      len.writeInt32BE(packet.length);
      return Buffer.concat([len, packet]);
    },
    push(chunk) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const out: Buffer[] = [];
      while (pending.length >= 4) {
        const size = pending.readInt32BE(0);
        if (size < 0 || size > maxPacket) throw new OscError('OSC packet too large');
        if (pending.length < 4 + size) break;
        out.push(Buffer.from(pending.subarray(4, 4 + size)));
        pending = pending.subarray(4 + size);
      }
      return out;
    }
  };
}

// ---- transports --------------------------------------------------------------------------------

export interface OscTcpOptions {
  host: string;
  port: number;
  framing?: 'slip' | 'length';
  connectTimeoutMs?: number;
}

/**
 * One TCP connection. Events: 'open', 'message' (OscMessage), 'close' (Error | undefined), 'error'.
 * It does not reconnect by itself: the device client decides when to try again.
 */
export class OscTcpClient extends EventEmitter {
  private socket: Socket | null = null;
  private framer: Framer;
  open = false;

  constructor(readonly opts: OscTcpOptions) {
    super();
    this.framer = opts.framing === 'length' ? lengthFramer() : slipFramer();
  }

  connect(): void {
    if (this.socket) return;
    this.framer = this.opts.framing === 'length' ? lengthFramer() : slipFramer();
    const s = tcpConnect({ host: this.opts.host, port: this.opts.port });
    this.socket = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 5000);
    const timer = setTimeout(() => s.destroy(new Error('No answer')), this.opts.connectTimeoutMs ?? 5000);
    let failure: Error | undefined;
    s.on('connect', () => {
      clearTimeout(timer);
      this.open = true;
      this.emit('open');
    });
    s.on('data', (chunk: Buffer) => {
      let packets: Buffer[];
      try {
        packets = this.framer.push(chunk);
      } catch (e) {
        s.destroy(e as Error);
        return;
      }
      for (const p of packets) {
        let messages: OscMessage[];
        try {
          messages = decode(p);
        } catch {
          continue; // one bad packet is skipped, not fatal
        }
        for (const m of messages) this.emit('message', m);
      }
    });
    s.on('error', (e) => {
      failure = e;
    });
    s.on('close', () => {
      clearTimeout(timer);
      if (this.socket !== s) return;
      this.socket = null;
      this.open = false;
      this.emit('close', failure);
    });
  }

  send(address: string, args: OscValue[] = []): boolean {
    if (!this.socket || !this.open) return false;
    this.socket.write(this.framer.frame(encode(address, args)));
    return true;
  }

  close(): void {
    const s = this.socket;
    this.socket = null;
    this.open = false;
    s?.destroy();
  }
}

/** A UDP socket that sends to one device and takes messages from anywhere ('message', msg, rinfo). */
export class OscUdp extends EventEmitter {
  private socket: UdpSocket | null = null;

  constructor(readonly opts: { host: string; port: number; localPort?: number }) {
    super();
  }

  async open(): Promise<void> {
    if (this.socket) return;
    const s = createSocket('udp4');
    this.socket = s;
    s.on('message', (buf, rinfo) => {
      try {
        for (const m of decode(buf)) this.emit('message', m, rinfo);
      } catch {
        /* a bad datagram is skipped */
      }
    });
    s.on('error', (e) => this.emit('error', e));
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.bind(this.opts.localPort ?? 0, () => {
        s.off('error', reject);
        resolve();
      });
    });
  }

  send(address: string, args: OscValue[] = []): void {
    this.socket?.send(encode(address, args), this.opts.port, this.opts.host);
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
  }
}
