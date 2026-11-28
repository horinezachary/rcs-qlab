// The OSC reader and writer: argument types, bundles, and both TCP framings split at odd places.
import { describe, expect, it } from 'vitest';
import { decode, encode, lengthFramer, slipFramer, valueOf } from '../src/osc/osc.js';

describe('osc', () => {
  it('round-trips every argument type', () => {
    const buf = encode('/a/b', ['héllo', 42, 1.5, true, false, null, Buffer.from([1, 2, 3]), { type: 'd', value: Math.PI }, { type: 'h', value: 2n ** 40n }]);
    expect(buf.length % 4).toBe(0);
    const [m] = decode(buf);
    expect(m!.address).toBe('/a/b');
    expect(m!.args.map(valueOf)).toEqual(['héllo', 42, 1.5, true, false, null, Buffer.from([1, 2, 3]), Math.PI, 2n ** 40n]);
  });

  it('reads the messages of a bundle, nested ones too', () => {
    const a = encode('/one', [1]);
    const b = encode('/two', ['x']);
    const bundle = (items: Buffer[]) => Buffer.concat([Buffer.from('#bundle\0', 'latin1'), Buffer.alloc(8), ...items.flatMap((p) => { const n = Buffer.alloc(4); n.writeInt32BE(p.length); return [n, p]; })]);
    expect(decode(bundle([a, bundle([b])])).map((m) => m.address)).toEqual(['/one', '/two']);
  });

  it('frames with SLIP, escaping END and ESC, across chunk boundaries', () => {
    const f = slipFramer();
    const p1 = encode('/x', [Buffer.from([0xc0, 0xdb, 0x00])]);
    const p2 = encode('/y', ['done']);
    const wire = Buffer.concat([f.frame(p1), f.frame(p2)]);
    const got: Buffer[] = [];
    for (let i = 0; i < wire.length; i += 3) got.push(...f.push(wire.subarray(i, i + 3)));
    expect(got).toEqual([p1, p2]);
  });

  it('frames with a length prefix, across chunk boundaries', () => {
    const f = lengthFramer();
    const p = encode('/z', [7]);
    const wire = Buffer.concat([f.frame(p), f.frame(p)]);
    const got = [...f.push(wire.subarray(0, 5)), ...f.push(wire.subarray(5))];
    expect(got).toEqual([p, p]);
  });

  it('refuses a broken packet', () => {
    expect(() => decode(Buffer.from('no slash\0\0\0\0'))).toThrow();
    expect(() => decode(Buffer.concat([encode('/x', [1]).subarray(0, 10)]))).toThrow();
  });
});
