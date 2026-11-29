// OSC over the network, on top of osc.ts (the shared OSC reader and writer): one TCP connection framed with
// SLIP (OSC 1.1: QLab, ZoomOSC) or a 4-byte length (OSC 1.0), and a UDP socket (X32, WING). No QLab in here,
// so other OSC modules can copy this file next to osc.ts.

import { EventEmitter } from 'node:events';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { connect as tcpConnect, type Socket } from 'node:net';
import { LengthDecoder, SlipDecoder, decode, encodeMessage, lengthEncode, messages, slipEncode, type ArgLike, type OscMessage } from './osc.js';

export interface OscTcpOptions {
  host: string;
  port: number;
  framing?: 'slip' | 'length';
  connectTimeoutMs?: number;
}

/**
 * One TCP connection. Events: 'open', 'message' (OscMessage), 'close' (Error | undefined).
 * It does not reconnect by itself: the device client decides when to try again.
 */
export class OscTcpClient extends EventEmitter {
  private socket: Socket | null = null;
  open = false;

  constructor(readonly opts: OscTcpOptions) {
    super();
  }

  connect(): void {
    if (this.socket) return;
    const s = tcpConnect({ host: this.opts.host, port: this.opts.port });
    this.socket = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 5000);
    const onPacket = (p: Uint8Array) => {
      let ms: OscMessage[];
      try {
        ms = messages(decode(p));
      } catch {
        return; // one bad packet is skipped, not fatal
      }
      for (const m of ms) this.emit('message', m);
    };
    const framer = this.opts.framing === 'length' ? new LengthDecoder(onPacket) : new SlipDecoder(onPacket);
    const timer = setTimeout(() => s.destroy(new Error('No answer')), this.opts.connectTimeoutMs ?? 5000);
    let failure: Error | undefined;
    s.on('connect', () => {
      clearTimeout(timer);
      this.open = true;
      this.emit('open');
    });
    s.on('data', (chunk: Buffer) => {
      try {
        framer.push(chunk);
      } catch (e) {
        s.destroy(e as Error);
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

  send(address: string, args: ArgLike[] = []): boolean {
    if (!this.socket || !this.open) return false;
    const packet = encodeMessage(address, args);
    this.socket.write(this.opts.framing === 'length' ? lengthEncode(packet) : slipEncode(packet));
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
        for (const m of messages(decode(buf))) this.emit('message', m, rinfo);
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

  send(address: string, args: ArgLike[] = []): void {
    this.socket?.send(encodeMessage(address, args), this.opts.port, this.opts.host);
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
  }
}
