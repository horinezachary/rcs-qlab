// OSC over TCP (SLIP and length framing) and UDP, against local sockets.
import { createSocket } from 'node:dgram';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { LengthDecoder, SlipDecoder, decode, encodeMessage, lengthEncode, slipEncode, type OscMessage } from '../src/osc/osc.js';
import { OscTcpClient, OscUdp } from '../src/osc/transport.js';

for (const framing of ['slip', 'length'] as const) {
  describe(`tcp ${framing}`, () => {
    it('sends, receives, and reports the close', async () => {
      const got: OscMessage[] = [];
      const server = createServer((sock) => {
        const onPacket = (p: Uint8Array) => {
          const m = decode(p) as OscMessage;
          got.push(m);
          const reply = encodeMessage('/reply' + m.address, ['{"status":"ok"}']);
          sock.write(framing === 'slip' ? slipEncode(reply) : lengthEncode(reply));
        };
        const d = framing === 'slip' ? new SlipDecoder(onPacket) : new LengthDecoder(onPacket);
        sock.on('data', (c) => d.push(c));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const port = (server.address() as { port: number }).port;
      const c = new OscTcpClient({ host: '127.0.0.1', port, framing });
      const replies: OscMessage[] = [];
      c.on('message', (m) => replies.push(m));
      await new Promise<void>((r) => {
        c.once('open', () => r());
        c.connect();
      });
      expect(c.send('/go', [1, 'x'])).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      expect(got[0]).toMatchObject({ address: '/go' });
      expect(replies[0]?.address).toBe('/reply/go');
      c.close();
      expect(c.send('/go')).toBe(false);
      await new Promise((r) => server.close(r));
    });
  });
}

describe('udp', () => {
  it('sends to the device and takes its answer', async () => {
    const dev = createSocket('udp4');
    await new Promise<void>((r) => dev.bind(0, '127.0.0.1', () => r()));
    dev.on('message', (buf, rinfo) => dev.send(encodeMessage('/info', ['V4.06']), rinfo.port, rinfo.address));
    const u = new OscUdp({ host: '127.0.0.1', port: dev.address().port });
    await u.open();
    const m = await new Promise<OscMessage>((r) => {
      u.once('message', r);
      u.send('/info');
    });
    expect(m.args[0]).toMatchObject({ type: 's', value: 'V4.06' });
    u.close();
    dev.close();
  });
});
