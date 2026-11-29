// The QLab client against the simulator: what it reads, updates, passcodes, and the commands it sends.
import { afterEach, describe, expect, it } from 'vitest';
import { QLab, parsePermissions } from '../src/qlab/client.js';
import { LOCKOUT_AFTER, SimQLab } from '../src/sim/qlab.js';

let sim: SimQLab | null = null;
let client: QLab | null = null;
afterEach(async () => {
  client?.stop();
  await sim?.close();
  sim = null;
  client = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out (${client?.statusText})`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function start(opts: { passcode?: string; viewPasscode?: string; use?: string; extraCues?: number } = {}) {
  sim = new SimQLab({ passcode: opts.passcode, viewPasscode: opts.viewPasscode, extraCues: opts.extraCues });
  const port = await sim.listen(0);
  let code = opts.use ?? '';
  client = new QLab('127.0.0.1', port, { workspace: () => ({ id: '', name: '' }), passcode: () => code, cueList: () => '', runningMs: 50, retryMs: 100 });
  client.start();
  return { setCode: (c: string) => (code = c) };
}

const ready = () => !!client?.ready && !client.loading && client.cues.length > 0;

describe('parsePermissions', () => {
  it('reads QLab 5 rights and QLab 4 ok', () => {
    expect(parsePermissions('ok:view|control')).toEqual({ view: true, edit: false, control: true });
    expect(parsePermissions('ok')).toEqual({ view: true, edit: true, control: true });
    expect(parsePermissions('badpass')).toBeNull();
  });
});

describe('client', () => {
  it('reads workspaces, cue lists, cues with groups, details and the playhead, and sends nothing', async () => {
    await start();
    await until(ready);
    expect(client!.workspace?.name).toBe('Hamlet');
    expect(client!.cueLists.map((l) => `${l.name}/${l.type}`)).toEqual(['Act 1/Cue List', 'Act 2/Cue List', 'Spot FX/Cart']);
    const ghost = client!.cues.find((c) => c.number === '6.1');
    expect(ghost).toMatchObject({ depth: 1, name: 'Ghost sting' });
    await until(() => client!.cues.find((c) => c.number === '4')!.duration === 95);
    expect(client!.cues.find((c) => c.number === '16')!.flagged).toBe(true);
    expect(client!.playheads.get(client!.listId)).toBe(client!.cues[0]!.id);
    expect(sim!.commands).toEqual([]);
    expect(sim!.received).toContain(`/workspace/${sim!.ws.id}/updates`);
  });

  it('follows GO from QLab itself: playhead, running cues, time left', async () => {
    await start();
    await until(ready);
    sim!.operatorGo();
    await until(() => client!.running.some((r) => r.number === 'PRE'));
    await until(() => client!.playheads.get(client!.listId) === client!.cues.find((c) => c.number === '1')!.id);
    const pre = client!.running.find((r) => r.number === 'PRE')!;
    expect(pre.duration).toBe(312);
    expect(pre.paused).toBe(false);
  });

  it('sends GO, playhead moves, pause, resume, stop and panic', async () => {
    await start();
    await until(ready);
    const list = client!.listId;
    await client!.go(list);
    await until(() => client!.running.length > 0);
    await client!.movePlayhead(list, 'next');
    await until(() => client!.playheads.get(list) === client!.cues.find((c) => c.number === '2')!.id);
    await client!.pause();
    await until(() => client!.running.every((r) => r.paused));
    await client!.resume();
    await until(() => client!.running.every((r) => !r.paused));
    await client!.stopAll();
    await until(() => client!.running.length === 0);
    const three = client!.cues.find((c) => c.number === '3')!;
    await client!.setPlayhead(list, three.id);
    await until(() => client!.playheads.get(list) === three.id);
    expect(sim!.commands.map((c) => c.address.replace(/^\/workspace\/[^/]+/, ''))).toEqual([
      `/cue_id/${list}/go`,
      `/cue_id/${list}/playhead/next`,
      '/pause',
      '/resume',
      '/stop',
      `/cue_id/${list}/playheadID`
    ]);
  });

  it('sees renamed and added cues through updates', async () => {
    await start();
    await until(ready);
    const four = client!.cues.find((c) => c.number === '4')!;
    sim!.rename(four.id, 'Projection: ramparts');
    await until(() => client!.cues.find((c) => c.id === four.id)!.name === 'Projection: ramparts');
    const n = client!.cues.length;
    sim!.addCue(sim!.ws.lists[0]!, 'Late addition');
    await until(() => client!.cues.length === n + 1 && client!.cues.at(-1)!.name === 'Late addition');
  });

  it('connects with a passcode and stops after a wrong one, without retrying', async () => {
    const s = await start({ passcode: '4321', use: '1111' });
    await until(() => client!.blocked === 'badpass');
    const tries = sim!.received.filter((a) => a.endsWith('/connect')).length;
    await new Promise((r) => setTimeout(r, 400)); // several retry periods
    expect(sim!.received.filter((a) => a.endsWith('/connect')).length).toBe(tries);
    expect(tries).toBeLessThan(LOCKOUT_AFTER);
    expect(sim!.lockouts).toBe(0);
    s.setCode('4321');
    client!.reconnect();
    await until(ready);
    expect(client!.permissions).toEqual({ view: true, edit: true, control: true });
  });

  it('asks for a passcode when none is set and the workspace has one', async () => {
    await start({ passcode: '4321' });
    await until(() => client!.blocked === 'needpass');
  });

  it('reads with a view-only passcode and refuses commands', async () => {
    await start({ passcode: '4321', viewPasscode: '9999', use: '9999' });
    await until(ready);
    expect(client!.canControl).toBe(false);
    await expect(client!.go(client!.listId)).rejects.toThrow(/viewing/);
    expect(sim!.commands).toEqual([]);
  });

  it('waits for a closed workspace and comes back when it opens, and reconnects after a drop', async () => {
    await start();
    await until(ready);
    sim!.setOpen(sim!.ws, false);
    await until(() => !client!.ready && /not open|No workspace|closed/.test(client!.statusText));
    sim!.setOpen(sim!.ws, true);
    await until(ready);
    sim!.dropClients();
    await until(() => !client!.ready);
    await until(ready);
    expect(sim!.commands).toEqual([]);
  });

  it('reads a large list', async () => {
    await start({ extraCues: 1500 });
    await until(() => ready() && client!.cues.length > 1500, 10000);
    await until(() => client!.cues.at(-1)!.duration > 0, 10000);
  });
});
