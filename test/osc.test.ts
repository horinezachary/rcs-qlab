import { describe, expect, it } from 'vitest';
import { decode, encodeBundle, encodeMessage, LengthDecoder, lengthEncode, messages, SlipDecoder, slipEncode, type OscMessage } from '../src/osc/osc.js';

describe('osc', () => {
  it('round-trips a message with every type the desks use', () => {
    const blob = Uint8Array.from([1, 2, 3, 4, 5]);
    const buf = encodeMessage('/ch/01/mix/fader', [{ type: 'f', value: 0.75 }, 3, 'héllo', blob, true, false]);
    expect(buf.length % 4).toBe(0);
    const m = decode(buf) as OscMessage;
    expect(m.address).toBe('/ch/01/mix/fader');
    expect(m.args.map((a) => a.type)).toEqual(['f', 'i', 's', 'b', 'T', 'F']);
    expect(m.args[0].value).toBeCloseTo(0.75);
    expect(m.args[2].value).toBe('héllo');
    expect([...(m.args[3].value as Uint8Array)]).toEqual([1, 2, 3, 4, 5]);
  });

  it('pads strings to four bytes with at least one NUL', () => {
    expect(encodeMessage("/abc").length).toBe(12); // "/abc" + 4 NULs, then ",\0\0\0"
    expect([...encodeMessage('/abc').slice(0, 8)]).toEqual([47, 97, 98, 99, 0, 0, 0, 0]);
  });

  it('reads a message with no type tags (OSC 1.0)', () => {
    const buf = new TextEncoder().encode('/xinfo\0\0');
    expect(decode(buf)).toEqual({ address: '/xinfo', args: [] });
  });

  it('flattens bundles', () => {
    const b = encodeBundle({ timetag: 1n, elements: [{ address: '/a', args: [{ type: 'i', value: 1 }] }, { timetag: 1n, elements: [{ address: '/b', args: [] }] }] });
    expect(messages(decode(b)).map((m) => m.address)).toEqual(['/a', '/b']);
  });

  it('rejects junk', () => {
    expect(() => decode(Uint8Array.from([1, 2, 3]))).toThrow();
    expect(() => decode(encodeMessage('/a', [5]).slice(0, 10))).toThrow();
  });

  it('frames over a stream with SLIP and with a length', () => {
    const a = encodeMessage('/cue/1/go');
    const b = encodeMessage('/x', [Uint8Array.from([0xc0, 0xdb])]);
    const got: Uint8Array[] = [];
    const s = new SlipDecoder((p) => got.push(p));
    const wire = Uint8Array.from([...slipEncode(a), ...slipEncode(b)]);
    s.push(wire.slice(0, 5));
    s.push(wire.slice(5));
    expect(got).toEqual([a, b]);
    const got2: Uint8Array[] = [];
    const l = new LengthDecoder((p) => got2.push(p));
    const wire2 = Uint8Array.from([...lengthEncode(a), ...lengthEncode(b)]);
    for (const byte of wire2) l.push(Uint8Array.of(byte));
    expect(got2).toEqual([a, b]);
  });
});
