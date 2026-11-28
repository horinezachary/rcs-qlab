// The module against the simulator and the SDK's fake controller: start, restore and reconnect only read;
// commands only on an operator action with Allow controls on; GO on keys; the passcode as a secret; keys.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { CHUNK, KEY, LABEL_MAX, SUBLABEL_MAX, clock, layout, type Config, type State } from '../src/index.js';
import { SimQLab } from '../src/sim/qlab.js';

let sim: TestModule<State, Config> | null = null;
let qlab: SimQLab | null = null;

beforeAll(() => {
  process.env.RCS_QLAB_POLL_MS = '50';
  process.env.RCS_QLAB_RETRY_MS = '100';
});
afterEach(async () => {
  await sim?.close();
  await qlab?.close();
  sim = null;
  qlab = null;
});

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${sim?.errors.map(String)} ${JSON.stringify(sim?.status)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const snap = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
const commands = () => qlab!.commands.map((c) => c.address.replace(/^\/workspace\/[^/]+/, '').replace(/^\/cue_id\/[^/]+/, '/list'));

interface Opts {
  config?: Partial<Config>;
  state?: State | ((q: SimQLab) => State);
  reason?: 'boot' | 'restore' | 'user';
  secrets?: Record<string, unknown>;
  deck?: { columns: number; rows: number };
  passcode?: string;
  viewPasscode?: string;
  wait?: boolean;
}
async function start(o: Opts = {}) {
  qlab = new SimQLab({ passcode: o.passcode, viewPasscode: o.viewPasscode });
  const port = await qlab.listen(0);
  sim = await startTestModule(mod, {
    config: { address: '127.0.0.1', port, workspaceId: '', workspaceName: '', allowControls: true, goOnKeys: true, ...o.config },
    state: typeof o.state === 'function' ? o.state(qlab) : o.state,
    reason: o.reason,
    secrets: o.secrets,
    deck: o.deck
  });
  if (o.wait !== false) {
    await until(() => sim!.status?.connection === 'connected' && snap()?.ready && snap()?.standby && !snap()?.loading);
    await sim.settle();
  }
  return sim;
}

describe('module', () => {
  it('formats clocks', () => {
    expect(clock(83.4)).toBe('1:23');
    expect(clock(3723)).toBe('1:02:03');
    expect(clock(-2)).toBe('0:00');
  });

  for (const reason of ['boot', 'restore', 'user'] as const) {
    it(`only reads on a ${reason} start`, async () => {
      await start({ reason });
      await new Promise((r) => setTimeout(r, 300));
      expect(qlab!.commands).toEqual([]);
      expect(sim!.config).toMatchObject({ workspaceId: qlab!.ws.id, workspaceName: 'Hamlet' });
      expect(sim!.state.cueList).toBe(qlab!.ws.lists[0]!.id);
    });
  }

  it('comes back to the saved cue list and only reads', async () => {
    await start({ reason: 'restore', state: (q) => ({ cueList: q.ws.lists[1]!.id }) });
    expect(snap().listId).toBe(qlab!.ws.lists[1]!.id);
    expect(sim!.keys[KEY.standby]).toMatchObject({ label: '101' });
    expect(qlab!.commands).toEqual([]);
  });

  it('draws the standing-by cue, the next one, and GO', async () => {
    await start();
    expect(sim!.keys[KEY.standby]).toMatchObject({ label: 'PRE', sublabel: 'Preshow musi' });
    expect(sim!.keys[KEY.upcoming[0]!]).toMatchObject({ label: '1' });
    expect(sim!.keys[KEY.go]).toMatchObject({ label: 'GO', sublabel: 'PRE' });
    expect(sim!.keys[KEY.list]).toMatchObject({ label: 'Act 1', sublabel: 'LIST 1/3 ▶' });
    expect(sim!.keys[KEY.panic]).toMatchObject({ label: 'PANIC', sublabel: 'hold' });
    for (const k of sim!.keys) {
      expect([...(k?.label ?? '')].length).toBeLessThanOrEqual(LABEL_MAX);
      expect([...(k?.sublabel ?? '')].length).toBeLessThanOrEqual(SUBLABEL_MAX);
    }
  });

  it('GOes on one press, shows running cues with time left, and moves on', async () => {
    await start();
    await sim!.press(KEY.go);
    expect(commands()).toEqual(['/list/go']);
    await until(() => sim!.keys[KEY.running[0]!]?.label === 'PRE');
    expect(sim!.keys[KEY.running[0]!]!.sublabel).toMatch(/^-5:1\d$/);
    await until(() => sim!.keys[KEY.standby]?.label === '1');
    expect(snap().running[0]).toMatchObject({ number: 'PRE', duration: 312 });
  });

  it('GO on keys off: the key refuses, the screens still GO after their confirmation', async () => {
    await start({ config: { goOnKeys: false } });
    expect(sim!.keys[KEY.go]).toMatchObject({ label: 'GO', sublabel: 'keys off' });
    await sim!.press(KEY.go);
    expect(qlab!.commands).toEqual([]);
    expect(sim!.notifications.at(-1)!.text).toMatch(/GO on keys is off/);
    await sim!.sendUi({ type: 'go' });
    expect(commands()).toEqual(['/list/go']);
  });

  it('Allow controls off: every command key shows VIEW ONLY and nothing is sent', async () => {
    await start({ config: { allowControls: false } });
    for (const k of [KEY.go, KEY.prev, KEY.next, KEY.stop, KEY.panic]) expect(sim!.keys[k]!.sublabel).toBe('VIEW ONLY');
    for (const k of [KEY.go, KEY.prev, KEY.next, KEY.stop, KEY.stop, KEY.pause]) await sim!.press(k);
    await sim!.press(KEY.panic, { holdMs: 800 });
    for (const m of ['go', 'stop', 'panic', 'pause', 'resume']) await sim!.sendUi({ type: m });
    await sim!.sendUi({ type: 'playhead', dir: 'next' });
    expect(qlab!.commands).toEqual([]);
    // Showing another cue list is the module's own choice, not a command.
    await sim!.press(KEY.list);
    await until(() => sim!.keys[KEY.list]?.label === 'Act 2');
    expect(qlab!.commands).toEqual([]);
  });

  it('moves the playhead on one press, and to a cue picked on a screen', async () => {
    await start();
    await sim!.press(KEY.next);
    await until(() => sim!.keys[KEY.standby]?.label === '1');
    await sim!.press(KEY.prev);
    await until(() => sim!.keys[KEY.standby]?.label === 'PRE');
    const eight = qlab!.findByNumber('8')!;
    await sim!.sendUi({ type: 'playhead', id: eight.id });
    await until(() => sim!.keys[KEY.standby]?.label === '8');
    expect(commands()).toEqual(['/list/playhead/next', '/list/playhead/previous', '/list/playheadID']);
  });

  it('STOP arms first and stops on a second press; arming lapses', async () => {
    await start();
    await sim!.press(KEY.go);
    await until(() => snap().running.length > 0);
    await sim!.press(KEY.stop);
    expect(sim!.keys[KEY.stop]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    expect(commands()).toEqual(['/list/go']);
    await sim!.press(KEY.stop);
    expect(commands()).toEqual(['/list/go', '/stop']);
    await until(() => snap().running.length === 0);
    // Another key in between disarms.
    await sim!.press(KEY.stop);
    await sim!.press(KEY.info);
    await sim!.press(KEY.stop);
    expect(commands()).toEqual(['/list/go', '/stop']);
  });

  it('PAUSE and RESUME on one press; PANIC only on a hold', async () => {
    await start();
    await sim!.press(KEY.go);
    await until(() => sim!.keys[KEY.pause]?.label === 'PAUSE' && snap().running.length > 0);
    await sim!.press(KEY.pause);
    await until(() => sim!.keys[KEY.pause]?.label === 'RESUME');
    expect(sim!.keys[KEY.running[0]!]!.sublabel).toBe('PAUSED');
    await sim!.press(KEY.pause);
    await until(() => sim!.keys[KEY.pause]?.label === 'PAUSE');
    await sim!.press(KEY.panic);
    expect(commands()).toEqual(['/list/go', '/pause', '/resume']);
    await sim!.press(KEY.panic, { holdMs: 800 });
    expect(commands()).toEqual(['/list/go', '/pause', '/resume', '/panic']);
    await until(() => snap().running.length === 0);
  });

  it('keeps the passcode a secret: never in config, state or a UI message', async () => {
    await start({ passcode: '4321', wait: false });
    await until(() => snap()?.blocked === 'needpass');
    expect(sim!.keys[KEY.info]).toMatchObject({ label: 'PASSCODE' });
    await sim!.sendUi({ type: 'passcode', passcode: '4321' });
    await until(() => snap()?.ready && !!snap()?.standby);
    expect(sim!.secrets).toEqual({ passcode: '4321' });
    expect(JSON.stringify(sim!.uiMessages)).not.toContain('4321');
    expect(JSON.stringify(sim!.config)).not.toContain('4321');
    expect(JSON.stringify(sim!.state)).not.toContain('4321');
    expect(snap().passcodeSet).toBe(true);
  });

  it('a wrong passcode stops it until a new one', async () => {
    await start({ passcode: '4321', secrets: { passcode: '0000' }, wait: false });
    await until(() => snap()?.blocked === 'badpass');
    const tries = qlab!.received.filter((a) => a.endsWith('/connect')).length;
    await new Promise((r) => setTimeout(r, 400));
    expect(qlab!.received.filter((a) => a.endsWith('/connect')).length).toBe(tries);
    await sim!.sendUi({ type: 'passcode', passcode: '4321' });
    await until(() => snap()?.ready);
  });

  it('a view-only passcode makes it a monitor', async () => {
    await start({ passcode: '4321', viewPasscode: '9999', secrets: { passcode: '9999' } });
    expect(snap().canControl).toBe(false);
    expect(sim!.keys[KEY.go]!.sublabel).toBe('VIEW ONLY');
    expect(sim!.keys[KEY.info]!.sublabel).toBe('VIEW ONLY');
    await sim!.press(KEY.go);
    await sim!.sendUi({ type: 'go' });
    expect(qlab!.commands).toEqual([]);
  });

  it('sends the cue list in parts and a newly connected screen gets them all', async () => {
    await start();
    const cues = sim!.uiMessages.filter((m) => m.message?.type === 'cues');
    const last = cues.at(-1)!.message;
    expect(last.total).toBe(snap().cueCount);
    expect(last.cues.length).toBeLessThanOrEqual(CHUNK);
    await sim!.connectClient('web-1');
    const mine = sim!.uiMessages.filter((m) => m.clientId === 'web-1' && m.message?.type === 'cues');
    expect(mine.length).toBe(Math.ceil(snap().cueCount / CHUNK));
    expect(mine[0]!.message.cues.find((t: any[]) => t[1] === '6.1')).toEqual([expect.any(String), '6.1', 'Ghost sting', 'Audio', '', 8, 1, 0]);
    for (const m of sim!.uiMessages) expect(JSON.stringify(m.message).length).toBeLessThan(64 * 1024);
  });

  it('reconnects after the connection drops, reading only', async () => {
    await start();
    qlab!.dropClients();
    await until(() => !snap()?.ready);
    await until(() => snap()?.ready && !!snap()?.standby);
    expect(qlab!.commands).toEqual([]);
  });

  it('lays out a larger deck: running cues in the middle rows, upcoming cues on the bottom', async () => {
    const L = layout({ columns: 8, rows: 4 });
    expect(L.running).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
    expect(L.upcoming).toEqual([27, 28, 29, 30]);
    expect(L.go).toBe(31);
    await start({ deck: { columns: 8, rows: 4 } });
    expect(sim!.keys.length).toBe(32);
    expect(sim!.keys[31]).toMatchObject({ label: 'GO' });
    expect(sim!.keys[7]).toMatchObject({ label: 'PANIC' });
    expect(sim!.keys.slice(27, 31).map((k) => k?.label)).toEqual(['1', '2', '3', '3.5']);
    await sim!.setDeck(5, 3);
    await until(() => sim!.keys[14]?.label === 'GO');
  });
});
