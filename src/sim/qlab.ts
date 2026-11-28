// A simulated QLab 5 for development and tests: OSC over TCP with SLIP framing, the way QLab answers it.
//
// It keeps workspaces with cue lists, groups and a cart, a playhead per cue list, running cues with clocks
// (auto-continue, auto-follow, loops), passcodes with view / edit / control rights, and QLab's habit of
// ignoring a sender after repeated wrong passcodes. Clients that ask for /updates get /update messages when
// a cue starts, stops or changes, when a playhead moves, and when the workspace closes.
//
// `commands` records every message that would change the show, so tests can check that starting and
// reconnecting only read. The HTTP control port (sim-cli) and the methods below play "another operator".

import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { decode, encode, slipFramer, slipEncode, valueOf, type OscMessage, type OscValue } from '../osc/osc.js';
import type { Permissions } from '../shared.js';

export interface SimCue {
  id: string;
  number: string;
  name: string;
  type: string;
  colorName: string;
  duration: number;
  continueMode: number;
  armed: boolean;
  flagged: boolean;
  broken: boolean;
  loop: boolean;
  children?: SimCue[];
  // run state
  running: boolean;
  paused: boolean;
  elapsed: number;
}

export interface SimList {
  id: string;
  number: string;
  name: string;
  type: 'Cue List' | 'Cart';
  colorName: string;
  cues: SimCue[];
  playhead: string | null;
}

export interface SimWorkspace {
  id: string;
  name: string;
  /** Passcode → rights. Empty: no passcode, every right. */
  passcodes: Map<string, Permissions>;
  lists: SimList[];
  open: boolean;
}

interface Client {
  socket: Socket;
  push(chunk: Buffer): Buffer[];
  connected: Map<string, Permissions>;
  updates: Set<string>;
  wrong: number;
  ignored: boolean;
}

const ALL: Permissions = { view: true, edit: true, control: true };
/** Wrong passcodes in a row before QLab ignores the sender. */
export const LOCKOUT_AFTER = 3;
/** Methods that change the show. */
const COMMANDS = new Set(['go', 'stop', 'panic', 'pause', 'resume', 'start', 'hardStop', 'reset', 'next', 'previous']);

let idSeq = 0;
function uid(): string {
  idSeq += 1;
  return `5A1D0000-0000-4000-8000-${idSeq.toString(16).toUpperCase().padStart(12, '0')}`;
}

function cue(number: string, name: string, type: string, duration: number, extra: Partial<SimCue> = {}): SimCue {
  return { id: uid(), number, name, type, colorName: 'none', duration, continueMode: 0, armed: true, flagged: false, broken: false, loop: false, running: false, paused: false, elapsed: 0, ...extra };
}

/** A play's first act, a short second act and a cart of spot effects. */
export function demoLists(extraCues = 0): SimList[] {
  const act1: SimCue[] = [
    cue('PRE', 'Preshow music', 'Audio', 312, { colorName: 'blue', loop: true }),
    cue('1', 'House to half', 'Light', 5, { colorName: 'purple' }),
    cue('2', 'Preshow out, house out', 'Group', 0, {
      colorName: 'red',
      children: [cue('', 'Fade preshow', 'Fade', 6), cue('', 'House out', 'Light', 4), cue('', 'Stop preshow', 'Stop', 0)]
    }),
    cue('3', 'Storm opening', 'Audio', 48, { colorName: 'blue', continueMode: 1 }),
    cue('3.5', 'Lightning flashes', 'Light', 12, { colorName: 'purple' }),
    cue('4', 'Projection: castle', 'Video', 95, { colorName: 'green' }),
    cue('5', 'Wind loop', 'Audio', 60, { loop: true, colorName: 'blue' }),
    cue('6', 'Ghost enters', 'Group', 0, {
      colorName: 'orange',
      children: [cue('6.1', 'Ghost sting', 'Audio', 8), cue('6.2', 'Haze', 'Network', 0), cue('6.3', 'Ghost special', 'Light', 3)]
    }),
    cue('7', 'Wind out', 'Fade', 8, { continueMode: 2 }),
    cue('8', 'Bell tolls', 'Audio', 14, { colorName: 'blue' }),
    cue('9', 'Scene 2 look', 'Light', 6, { colorName: 'purple' }),
    cue('10', 'Court fanfare', 'Audio', 22, { colorName: 'blue' }),
    cue('11', 'Throne room video', 'Video', 180, { colorName: 'green', loop: true }),
    cue('', 'Note: wait for the king to sit', 'Memo', 0, { colorName: 'yellow' }),
    cue('12', 'Fanfare out', 'Fade', 4),
    cue('13', 'Ophelia underscore', 'Audio', 125, { colorName: 'blue' }),
    cue('14', 'Battlements look', 'Light', 8, { colorName: 'purple' }),
    cue('15', 'Ghost speaks', 'Mic', 0, { colorName: 'orange', loop: true }),
    cue('16', 'Cock crows', 'Audio', 4, { colorName: 'blue', flagged: true }),
    cue('17', 'Dawn', 'Light', 20, { colorName: 'purple' }),
    cue('18', 'Projection out', 'Fade', 5, { colorName: 'green' }),
    cue('19', 'Scene change music', 'Audio', 38, { colorName: 'blue', continueMode: 1 }),
    cue('19.5', 'Scene change look', 'Light', 3, { colorName: 'purple' }),
    cue('20', 'Interval: house up', 'Group', 0, {
      colorName: 'red',
      children: [cue('', 'Stop all sound', 'Stop', 0), cue('', 'House up', 'Light', 6), cue('', 'Interval music', 'Audio', 900)]
    })
  ];
  for (let i = 0; i < extraCues; i++) act1.push(cue(String(21 + i), `Extra cue ${21 + i}`, i % 3 ? 'Audio' : 'Light', 10 + (i % 50)));
  const act2: SimCue[] = [
    cue('101', 'Act 2 clearance', 'Memo', 0, { colorName: 'yellow' }),
    cue('102', 'House out', 'Light', 5, { colorName: 'purple' }),
    cue('103', 'Graveyard ambience', 'Audio', 240, { loop: true, colorName: 'blue' }),
    cue('104', 'Skull sting', 'Audio', 3, { colorName: 'blue' }),
    cue('105', 'Funeral bell', 'Audio', 20, { colorName: 'blue' }),
    cue('106', 'Duel music', 'Audio', 142, { colorName: 'red' }),
    cue('107', 'Poison sting', 'Audio', 5, { colorName: 'blue' }),
    cue('108', 'Final tableau', 'Light', 12, { colorName: 'purple' }),
    cue('109', 'Bows music', 'Audio', 185, { colorName: 'green' }),
    cue('110', 'House up', 'Light', 8, { colorName: 'purple' })
  ];
  const cart: SimCue[] = [
    cue('S1', 'Doorbell', 'Audio', 3, { colorName: 'cyan' }),
    cue('S2', 'Thunder', 'Audio', 9, { colorName: 'cyan' }),
    cue('S3', 'Phone ring', 'Audio', 12, { colorName: 'cyan' }),
    cue('S4', 'Crowd cheer', 'Audio', 15, { colorName: 'cyan' })
  ];
  return [
    { id: uid(), number: '', name: 'Act 1', type: 'Cue List', colorName: 'none', cues: act1, playhead: act1[0]!.id },
    { id: uid(), number: '', name: 'Act 2', type: 'Cue List', colorName: 'none', cues: act2, playhead: act2[0]!.id },
    { id: uid(), number: '', name: 'Spot FX', type: 'Cart', colorName: 'none', cues: cart, playhead: null }
  ];
}

function groupDuration(c: SimCue): number {
  if (!c.children?.length) return c.duration;
  return Math.max(0, ...c.children.map(groupDuration));
}

export class SimQLab {
  version = '5.4.3';
  workspaces: SimWorkspace[];
  /** Every message that would change the show, in order. */
  commands: { address: string; args: unknown[] }[] = [];
  /** Every address received. */
  received: string[] = [];
  /** How many times a sender was ignored for wrong passcodes. */
  lockouts = 0;
  /** Stop answering anything (a hung Mac). */
  silent = false;
  /** Seconds of show time per real second. Tests speed it up. */
  speed = 1;
  private server: Server | null = null;
  private http: HttpServer | null = null;
  private clients = new Set<Client>();
  private clock: NodeJS.Timeout | null = null;
  private lastTick = Date.now();

  constructor(opts: { passcode?: string; viewPasscode?: string; extraCues?: number } = {}) {
    const passcodes = new Map<string, Permissions>();
    if (opts.passcode) passcodes.set(opts.passcode, ALL);
    if (opts.viewPasscode) passcodes.set(opts.viewPasscode, { view: true, edit: false, control: false });
    this.workspaces = [{ id: uid(), name: 'Hamlet', passcodes, lists: demoLists(opts.extraCues ?? 0), open: true }];
  }

  get ws(): SimWorkspace {
    return this.workspaces[0]!;
  }

  // ---- network ---------------------------------------------------------------------------------

  async listen(port = 53000, host = '127.0.0.1'): Promise<number> {
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => resolve());
    });
    this.lastTick = Date.now();
    this.clock = setInterval(() => this.tick(), 50);
    const a = this.server.address();
    return typeof a === 'object' && a ? a.port : port;
  }

  /** A small HTTP port for playing another operator from a shell (sim-cli prints the commands). */
  async listenControl(port: number, host = '127.0.0.1'): Promise<number> {
    this.http = createHttp((req, res) => {
      const u = new URL(req.url ?? '/', 'http://sim');
      const q = (k: string) => u.searchParams.get(k) ?? '';
      const list = this.ws.lists.find((l) => l.name === q('list')) ?? this.ws.lists[0]!;
      let out = 'ok';
      switch (u.pathname) {
        case '/sim/go':
          this.go(this.ws, list);
          break;
        case '/sim/stop':
          this.stopAll(this.ws);
          break;
        case '/sim/rename': {
          const c = this.findByNumber(q('cue'));
          if (c) this.rename(c.id, q('name') || 'Renamed');
          else out = 'no such cue';
          break;
        }
        case '/sim/add':
          this.addCue(list, q('name') || 'New cue');
          break;
        case '/sim/close':
          this.setOpen(this.ws, q('open') === '1');
          break;
        case '/sim/silent':
          this.silent = q('on') === '1';
          break;
        default:
          out = 'unknown';
      }
      res.end(out + '\n');
    });
    await new Promise<void>((resolve) => this.http!.listen(port, host, () => resolve()));
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : port;
  }

  async close(): Promise<void> {
    if (this.clock) clearInterval(this.clock);
    this.clock = null;
    for (const c of this.clients) c.socket.destroy();
    this.clients.clear();
    await Promise.all([
      new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())),
      new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()))
    ]);
  }

  /** Drops every client connection (a network blip). */
  dropClients(): void {
    for (const c of this.clients) c.socket.destroy();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private accept(socket: Socket): void {
    const framer = slipFramer();
    const c: Client = { socket, push: framer.push, connected: new Map(), updates: new Set(), wrong: 0, ignored: false };
    this.clients.add(c);
    socket.on('data', (chunk) => {
      for (const p of c.push(chunk)) {
        let ms: OscMessage[] = [];
        try {
          ms = decode(p);
        } catch {
          continue;
        }
        for (const m of ms) this.handle(c, m);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => this.clients.delete(c));
  }

  private send(c: Client, address: string, args: OscValue[] = []): void {
    if (!c.socket.destroyed) c.socket.write(slipEncode(encode(address, args)));
  }

  private reply(c: Client, address: string, status: string, data?: unknown, wsId?: string): void {
    const body: Record<string, unknown> = { address, status };
    if (wsId) body.workspace_id = wsId;
    if (data !== undefined) body.data = data;
    this.send(c, '/reply' + address, [JSON.stringify(body)]);
  }

  private push(ws: SimWorkspace, path: string, args: OscValue[] = []): void {
    for (const c of this.clients) if (c.updates.has(ws.id) && !c.ignored) this.send(c, `/update/workspace/${ws.id}${path}`, args);
  }

  // ---- methods ---------------------------------------------------------------------------------

  private handle(c: Client, m: OscMessage): void {
    if (c.ignored || this.silent) return;
    this.received.push(m.address);
    const a = m.address;
    if (a === '/version') return this.reply(c, a, 'ok', this.version);
    if (a === '/workspaces')
      return this.reply(
        c,
        a,
        'ok',
        this.workspaces.filter((w) => w.open).map((w) => ({ uniqueID: w.id, displayName: `${w.name}.qlab5`, version: this.version, port: 53000, udpReplyPort: 53001 }))
      );
    const match = /^\/workspace\/([^/]+)(\/.*)$/.exec(a);
    // Without /workspace/<id> a message goes to the first open workspace, as QLab does with one open.
    const ws = match ? this.workspaces.find((w) => w.id === match[1] && w.open) : this.workspaces.find((w) => w.open);
    const path = match ? match[2]! : a;
    if (!ws) return this.reply(c, a, 'error');
    if (path === '/connect') {
      const code = str(valueOf(m.args[0]));
      if (!ws.passcodes.size) {
        c.connected.set(ws.id, ALL);
        return this.reply(c, a, 'ok', 'ok:view|edit|control', ws.id);
      }
      const p = ws.passcodes.get(code);
      if (!p) {
        if (++c.wrong >= LOCKOUT_AFTER) {
          c.ignored = true;
          this.lockouts++;
        }
        return this.reply(c, a, 'ok', 'badpass', ws.id);
      }
      c.wrong = 0;
      c.connected.set(ws.id, p);
      const rights = (['view', 'edit', 'control'] as const).filter((k) => p[k]).join('|');
      return this.reply(c, a, 'ok', `ok:${rights}`, ws.id);
    }
    const perms = ws.passcodes.size ? c.connected.get(ws.id) : ALL;
    if (!perms?.view) return this.reply(c, a, 'denied', undefined, ws.id);
    if (path === '/thump') return this.reply(c, a, 'ok', 'thump', ws.id);
    if (path === '/updates') {
      if (Number(valueOf(m.args[0]) ?? 1)) c.updates.add(ws.id);
      else c.updates.delete(ws.id);
      return this.reply(c, a, 'ok', undefined, ws.id);
    }
    if (path === '/cueLists') return this.reply(c, a, 'ok', ws.lists.map((l) => this.listJson(l, true)), ws.id);
    if (path === '/cueLists/shallow') return this.reply(c, a, 'ok', ws.lists.map((l) => this.listJson(l, false)), ws.id);
    if (path === '/runningOrPausedCues' || path === '/runningCues') {
      const out = this.allCues(ws)
        .filter((x) => x.running && (path === '/runningOrPausedCues' || !x.paused))
        .map((x) => this.cueJson(x, false));
      // Cue lists count as running while any of their cues run, as in QLab.
      for (const l of ws.lists) if (this.listCues(l).some((x) => x.running)) out.push(this.listJson(l, false));
      return this.reply(c, a, 'ok', out, ws.id);
    }
    const cueMatch = /^\/cue_id\/([^/]+)(\/.*)$/.exec(path);
    const verb = (cueMatch ? cueMatch[2]! : path).slice(1);
    const isCommand = COMMANDS.has(verb) || verb.startsWith('playhead/') || (verb === 'playheadID' && m.args.length > 0);
    if (isCommand) {
      this.commands.push({ address: a, args: m.args.map(valueOf) });
      if (!perms.control) return this.reply(c, a, 'denied', undefined, ws.id);
    }
    if (cueMatch) return this.cueMethod(c, ws, a, cueMatch[1]!, verb, m);
    switch (verb) {
      case 'go':
        this.go(ws, ws.lists[0]!);
        break;
      case 'stop':
      case 'hardStop':
        this.stopAll(ws);
        break;
      case 'panic':
        this.panic(ws);
        break;
      case 'pause':
        this.pauseAll(ws, true);
        break;
      case 'resume':
        this.pauseAll(ws, false);
        break;
      case 'playhead/next':
      case 'playhead/previous':
        this.move(ws, ws.lists[0]!, verb.endsWith('next') ? 1 : -1);
        break;
      default:
        return this.reply(c, a, 'error', undefined, ws.id);
    }
    this.reply(c, a, 'ok', undefined, ws.id);
  }

  private cueMethod(c: Client, ws: SimWorkspace, a: string, id: string, verb: string, m: OscMessage): void {
    const list = ws.lists.find((l) => l.id === id);
    const target = list ? null : this.find(ws, id);
    if (!list && !target) return this.reply(c, a, 'error', undefined, ws.id);
    switch (verb) {
      case 'children': {
        const kids = list ? list.cues : (target!.children ?? []);
        return this.reply(c, a, 'ok', kids.map((x) => this.cueJson(x, false)), ws.id);
      }
      case 'valuesForKeys': {
        let keys: string[] = [];
        try {
          keys = JSON.parse(str(valueOf(m.args[0])));
        } catch {
          return this.reply(c, a, 'error', undefined, ws.id);
        }
        const full: Record<string, unknown> = list ? this.listJson(list, false) : this.cueJson(target!, false, ws);
        return this.reply(c, a, 'ok', Object.fromEntries(keys.map((k) => [k, full[k]])), ws.id);
      }
      case 'playheadID':
      case 'playheadId':
        if (!list) return this.reply(c, a, 'error', undefined, ws.id);
        if (m.args.length) {
          const want = str(valueOf(m.args[0]));
          if (list.cues.some((x) => x.id === want)) this.setPlayhead(ws, list, want);
          return this.reply(c, a, 'ok', undefined, ws.id);
        }
        return this.reply(c, a, 'ok', list.playhead ?? 'none', ws.id);
      case 'go':
        if (list) this.go(ws, list);
        else this.start(ws, target!);
        break;
      case 'start':
        if (target) this.start(ws, target);
        break;
      case 'stop':
        if (list) for (const x of this.listCues(list)) this.stopCue(ws, x);
        else this.stopCue(ws, target!);
        break;
      case 'playhead/next':
      case 'playhead/previous':
        if (!list) return this.reply(c, a, 'error', undefined, ws.id);
        this.move(ws, list, verb.endsWith('next') ? 1 : -1);
        break;
      default:
        return this.reply(c, a, 'error', undefined, ws.id);
    }
    this.reply(c, a, 'ok', undefined, ws.id);
  }

  private listJson(l: SimList, deep: boolean): Record<string, unknown> {
    const running = this.listCues(l).some((x) => x.running);
    return {
      uniqueID: l.id,
      number: l.number,
      name: l.name,
      listName: l.name,
      type: l.type,
      colorName: l.colorName,
      flagged: false,
      armed: true,
      isRunning: running,
      isPaused: false,
      duration: 0,
      ...(deep ? { cues: l.cues.map((x) => this.cueJson(x, true)) } : {})
    };
  }

  private cueJson(x: SimCue, deep: boolean, ws?: SimWorkspace): Record<string, unknown> {
    const j: Record<string, unknown> = {
      uniqueID: x.id,
      number: x.number,
      name: x.name,
      listName: x.name || `${x.type} cue`,
      type: x.type,
      colorName: x.colorName,
      flagged: x.flagged,
      armed: x.armed
    };
    if (deep && x.children) j.cues = x.children.map((k) => this.cueJson(k, true));
    if (ws) {
      const d = x.children ? groupDuration(x) : x.duration;
      Object.assign(j, {
        duration: d,
        actionElapsed: x.elapsed,
        percentActionElapsed: d ? Math.min(1, x.elapsed / d) : 0,
        isRunning: x.running && !x.paused,
        isPaused: x.paused,
        isBroken: x.broken,
        continueMode: x.continueMode,
        parent: this.parentOf(ws, x.id)
      });
    }
    return j;
  }

  // ---- the show --------------------------------------------------------------------------------

  private listCues(l: SimList): SimCue[] {
    const out: SimCue[] = [];
    const walk = (xs: SimCue[]) => {
      for (const x of xs) {
        out.push(x);
        if (x.children) walk(x.children);
      }
    };
    walk(l.cues);
    return out;
  }

  private allCues(ws: SimWorkspace): SimCue[] {
    return ws.lists.flatMap((l) => this.listCues(l));
  }

  find(ws: SimWorkspace, id: string): SimCue | undefined {
    return this.allCues(ws).find((x) => x.id === id);
  }

  findByNumber(n: string): SimCue | undefined {
    return this.allCues(this.ws).find((x) => x.number === n);
  }

  private parentOf(ws: SimWorkspace, id: string): string {
    for (const l of ws.lists) {
      if (l.cues.some((x) => x.id === id)) return l.id;
      for (const x of this.listCues(l)) if (x.children?.some((k) => k.id === id)) return x.id;
    }
    return '';
  }

  private changed(ws: SimWorkspace, x: SimCue): void {
    this.push(ws, `/cue_id/${x.id}`);
  }

  private setPlayhead(ws: SimWorkspace, l: SimList, id: string | null): void {
    l.playhead = id;
    this.push(ws, `/cueList/${l.id}/playbackPosition`, id ? [id] : []);
  }

  start(ws: SimWorkspace, x: SimCue): void {
    if (!x.armed || x.broken) return;
    if (x.running && !x.paused) return;
    x.running = true;
    x.paused = false;
    x.elapsed = 0;
    this.changed(ws, x);
    // Groups here fire all their children at once (QLab's "timeline" mode).
    for (const k of x.children ?? []) this.start(ws, k);
  }

  stopCue(ws: SimWorkspace, x: SimCue): void {
    for (const k of x.children ?? []) this.stopCue(ws, k);
    if (!x.running) return;
    x.running = false;
    x.paused = false;
    x.elapsed = 0;
    this.changed(ws, x);
  }

  /** GO: start the playhead cue (and what auto-continues from it), then move the playhead past them. */
  go(ws: SimWorkspace, l: SimList): void {
    if (l.type === 'Cart') return;
    let i = l.cues.findIndex((x) => x.id === l.playhead);
    if (i < 0) return;
    this.start(ws, l.cues[i]!);
    while (l.cues[i]!.continueMode === 1 && i + 1 < l.cues.length) this.start(ws, l.cues[++i]!);
    // Auto-follow cues start when the one before ends (tick), but the playhead skips them now.
    while (l.cues[i]!.continueMode === 2 && i + 1 < l.cues.length) i++;
    this.setPlayhead(ws, l, l.cues[i + 1]?.id ?? null);
  }

  move(ws: SimWorkspace, l: SimList, by: number): void {
    if (l.type === 'Cart' || !l.cues.length) return;
    const i = l.cues.findIndex((x) => x.id === l.playhead);
    const next = i < 0 ? (by > 0 ? 0 : l.cues.length - 1) : Math.max(0, Math.min(l.cues.length - 1, i + by));
    this.setPlayhead(ws, l, l.cues[next]!.id);
  }

  stopAll(ws: SimWorkspace): void {
    for (const x of this.allCues(ws)) this.stopCue(ws, x);
  }

  panic(ws: SimWorkspace): void {
    // QLab fades everything out over its panic time, then stops. Here: half a second of show time.
    const fadeMs = 500 / this.speed;
    setTimeout(() => this.stopAll(ws), fadeMs);
  }

  pauseAll(ws: SimWorkspace, pause: boolean): void {
    for (const x of this.allCues(ws))
      if (x.running && x.paused !== pause) {
        x.paused = pause;
        this.changed(ws, x);
      }
  }

  rename(id: string, name: string): void {
    const x = this.find(this.ws, id);
    if (!x) return;
    x.name = name;
    this.changed(this.ws, x);
  }

  addCue(l: SimList, name: string): SimCue {
    const x = cue(String(l.cues.length + 1), name, 'Audio', 10, { colorName: 'blue' });
    l.cues.push(x);
    this.push(this.ws, `/cue_id/${l.id}`); // the list's children changed
    this.changed(this.ws, x);
    return x;
  }

  /** Closes or reopens the workspace in QLab. Clients get /update/workspace/<id>/disconnect. */
  setOpen(ws: SimWorkspace, open: boolean): void {
    if (ws.open === open) return;
    if (!open) {
      this.push(ws, '/disconnect');
      for (const c of this.clients) {
        c.connected.delete(ws.id);
        c.updates.delete(ws.id);
      }
    }
    ws.open = open;
  }

  /** Another operator presses GO in QLab itself. */
  operatorGo(listName?: string): void {
    const l = this.ws.lists.find((x) => x.name === listName) ?? this.ws.lists[0]!;
    this.go(this.ws, l);
  }

  private tick(): void {
    const now = Date.now();
    const dt = ((now - this.lastTick) / 1000) * this.speed;
    this.lastTick = now;
    for (const ws of this.workspaces)
      for (const l of ws.lists) {
        const ended: number[] = [];
        const walk = (xs: SimCue[], top: boolean) => {
          xs.forEach((x, i) => {
            if (x.children) {
              walk(x.children, false);
              if (x.running && !x.children.some((k) => k.running) && (groupDuration(x) === 0 || x.elapsed > 0)) {
                this.stopCue(ws, x);
                if (top) ended.push(i);
              }
            }
            if (!x.running || x.paused) return;
            x.elapsed += dt;
            const d = x.children ? groupDuration(x) : x.duration;
            if (x.loop) {
              if (d > 0 && x.elapsed >= d) x.elapsed %= d;
              return;
            }
            if (x.elapsed >= d) {
              this.stopCue(ws, x);
              if (top) ended.push(i);
            }
          });
        };
        walk(l.cues, true);
        // Auto-follow: the cue after one that ended starts if the ended one says so.
        for (const i of ended) if (l.cues[i]!.continueMode === 2 && l.cues[i + 1]) this.start(ws, l.cues[i + 1]!);
      }
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}
