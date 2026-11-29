// The QLab client: one TCP OSC connection to a QLab Mac, one workspace.
//
// QLab answers every message sent over TCP with /reply/<address> and one string argument holding JSON:
// { "workspace_id", "address", "status": "ok" | "error" | "denied", "data" }. With /updates 1 it also pushes
// /update/... messages when a cue, the workspace or a cue list's playhead changes. QLab 3 and later frame
// OSC over TCP with SLIP.
//
// Everything here reads, apart from the command methods at the end, which the module calls only for an
// operator action with Allow controls on. Asking for updates is a read. The passcode is sent once per
// connection; a wrong one stops the client until the module calls reconnect() (a new passcode, or the
// operator's Reconnect), because QLab starts ignoring a sender after repeated wrong passcodes.

import { EventEmitter } from 'node:events';
import { first, type ArgLike, type OscMessage } from '../osc/osc.js';
import { OscTcpClient } from '../osc/transport.js';
import { colorOf, type Connection, type Cue, type CueList, type Permissions, type RunningCue, type Workspace } from '../shared.js';

export const DEFAULT_PORT = 53000;
/** The cues of one list the module reads, at most. Thousands of cues are read; a whole show file is not. */
export const MAX_CUES = 5000;
/** Group nesting the module follows inside a list. */
const MAX_DEPTH = 4;
/** valuesForKeys requests in flight while reading a list's cue details. */
const DETAIL_PARALLEL = 16;
/** Running cues read each poll, at most. */
export const MAX_RUNNING = 40;

const CUE_KEYS = ['uniqueID', 'number', 'name', 'listName', 'type', 'colorName', 'duration', 'armed', 'flagged', 'isBroken', 'continueMode', 'parent'];
const RUN_KEYS = ['uniqueID', 'number', 'listName', 'name', 'type', 'colorName', 'duration', 'actionElapsed', 'isPaused', 'isRunning', 'parent'];
const LIST_TYPES = new Set(['cue list', 'cart']);

export interface Reply {
  status: string;
  data: any;
}

export class ReplyError extends Error {
  constructor(
    message: string,
    readonly status: string
  ) {
    super(message);
  }
}

export interface ClientOptions {
  /** The workspace to connect to: its id, or its name if the id is not open. Both empty: the first open one. */
  workspace(): { id: string; name: string };
  passcode(): string;
  /** The cue list the module shows, or '' for the first one. */
  cueList(): string;
  /** How often running cues are read while some run (ms). */
  runningMs?: number;
  /** How long a request may go unanswered (ms). */
  timeoutMs?: number;
  retryMs?: number;
}

/** Why the client stopped trying on its own: it needs a new passcode, or the operator's Reconnect. */
export type Blocked = 'badpass' | 'needpass' | null;

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}
function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}
function cueName(j: any): string {
  return str(j?.listName) || str(j?.name);
}

/** "ok:view|edit|control" (QLab 5) or "ok" (QLab 4, which has one passcode with every right). */
export function parsePermissions(data: unknown): Permissions | null {
  const d = str(data);
  if (d !== 'ok' && !d.startsWith('ok:')) return null;
  const rest = d.slice(3);
  if (d === 'ok' || rest === '') return { view: true, edit: true, control: true };
  const parts = rest.split('|').map((p) => p.trim().toLowerCase());
  return { view: parts.includes('view'), edit: parts.includes('edit'), control: parts.includes('control') };
}

export class QLab extends EventEmitter {
  connection: Connection = 'disconnected';
  statusText = '';
  version = '';
  workspaces: Workspace[] = [];
  workspace: Workspace | null = null;
  permissions: Permissions | null = null;
  blocked: Blocked = null;
  cueLists: CueList[] = [];
  /** The list whose cues are read: the shown one. */
  listId = '';
  cues: Cue[] = [];
  /** True while the list's cues are still being read. */
  loading = false;
  /** Goes up whenever the cue list's content changes, so UIs can tell an old copy from a new one. */
  listVersion = 0;
  /** Cue id at each cue list's playhead (null: none). */
  playheads = new Map<string, string | null>();
  running: RunningCue[] = [];
  /** Cues QLab dropped: truncated reads. */
  truncated = false;

  private osc: OscTcpClient | null = null;
  private pending = new Map<string, { resolve(r: Reply): void; reject(e: Error): void; timer: NodeJS.Timeout }[]>();
  private timers = new Set<NodeJS.Timeout>();
  private runTimer: NodeJS.Timeout | null = null;
  private beat: NodeJS.Timeout | null = null;
  private stopped = true;
  private session = 0;
  private cueIndex = new Map<string, number>();
  private groups = new Set<string>();
  private reread: NodeJS.Timeout | null = null;
  private relist: NodeJS.Timeout | null = null;
  private details = new Set<string>();
  private detailing = false;
  private since = new Map<string, number>();
  private wrongPasscode = '';
  private pollAgain = false;

  constructor(
    readonly host: string,
    readonly port: number,
    private readonly opts: ClientOptions
  ) {
    super();
  }

  get ready(): boolean {
    return this.connection === 'connected' && !!this.workspace && !!this.permissions;
  }

  get canControl(): boolean {
    return this.ready && !!this.permissions?.control;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.teardown();
  }

  /** Tries again now, also after a wrong passcode: the operator's Reconnect or a new passcode. */
  reconnect(): void {
    this.blocked = null;
    this.wrongPasscode = '';
    this.stopped = false;
    this.teardown();
    this.open();
  }

  /** Shows (and reads) another cue list. */
  showList(id: string): void {
    if (id === this.listId || !this.ready) return;
    if (!this.cueLists.some((l) => l.id === id)) return;
    this.listId = id;
    this.cues = [];
    this.cueIndex.clear();
    this.listVersion++;
    this.emit('change');
    void this.readList(this.session).catch(() => {});
  }

  // ---- connection -----------------------------------------------------------------------------

  private setStatus(c: Connection, text: string): void {
    if (c === this.connection && text === this.statusText) return;
    this.connection = c;
    this.statusText = text;
    this.emit('status', c, text);
    this.emit('change');
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private teardown(): void {
    this.session++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.runTimer) clearTimeout(this.runTimer);
    if (this.beat) clearInterval(this.beat);
    if (this.reread) clearTimeout(this.reread);
    if (this.relist) clearTimeout(this.relist);
    this.runTimer = this.beat = this.reread = this.relist = null;
    this.details.clear();
    this.detailing = false;
    this.failPending(new Error('Disconnected'));
    this.osc?.removeAllListeners();
    this.osc?.close();
    this.osc = null;
    this.workspace = null;
    this.permissions = null;
    this.cueLists = [];
    this.cues = [];
    this.cueIndex.clear();
    this.groups.clear();
    this.playheads.clear();
    this.running = [];
    this.since.clear();
    this.listVersion++;
  }

  private failPending(e: Error): void {
    for (const list of this.pending.values()) for (const p of list) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
  }

  private retry(text: string, connection: Connection = 'disconnected'): void {
    this.teardown();
    this.setStatus(connection, text);
    if (this.stopped || this.blocked) return;
    const s = this.session;
    this.later(() => {
      if (this.session === s && !this.stopped && !this.blocked) this.open();
    }, this.opts.retryMs ?? 3000);
  }

  private open(): void {
    if (this.stopped || this.osc) return;
    const session = ++this.session;
    const osc = new OscTcpClient({ host: this.host, port: this.port, framing: 'slip' });
    this.osc = osc;
    this.setStatus('connecting', `Connecting to ${this.host}…`);
    osc.on('message', (m: OscMessage) => {
      if (this.session === session) this.onMessage(m);
    });
    osc.on('open', () => {
      if (this.session !== session) return;
      this.handshake(session).catch((e) => {
        if (this.session === session) this.retry(`QLab: ${(e as Error).message}`);
      });
    });
    osc.on('close', (e?: Error) => {
      if (this.session !== session) return;
      const why = (e as NodeJS.ErrnoException | undefined)?.code;
      this.retry(why === 'ECONNREFUSED' ? `QLab is not answering on ${this.host}:${this.port}. Is OSC access on?` : why ? `Can't reach ${this.host} (${why})` : 'Connection to QLab closed');
    });
    osc.connect();
  }

  /** Reads only: version, workspaces, then connects to the workspace (with its passcode) and asks for updates. */
  private async handshake(session: number): Promise<void> {
    const v = await this.request('/version');
    this.version = str(v.data);
    await this.findWorkspace(session);
  }

  private async findWorkspace(session: number): Promise<void> {
    if (this.session !== session) return;
    const r = await this.request('/workspaces');
    if (this.session !== session) return;
    this.workspaces = (Array.isArray(r.data) ? r.data : []).map((w: any) => ({
      id: str(w.uniqueID),
      name: str(w.displayName).replace(/\.qlab\d*$/i, '') || 'Untitled Workspace',
      ...(typeof w.hasPasscode === 'boolean' ? { hasPasscode: w.hasPasscode } : {}),
      ...(w.version ? { version: str(w.version) } : {})
    }));
    const want = this.opts.workspace();
    const ws = (want.id && this.workspaces.find((w) => w.id === want.id)) || (want.name && this.workspaces.find((w) => w.name === want.name)) || (!want.id && !want.name ? this.workspaces[0] : undefined);
    if (!ws) {
      this.setStatus('connecting', this.workspaces.length ? `Workspace “${want.name || want.id}” is not open in QLab` : 'No workspace is open in QLab');
      this.emit('change');
      // Ask again in a while: someone may open it. Reading only.
      this.later(() => this.findWorkspace(session).catch(() => {}), this.opts.retryMs ?? 3000);
      return;
    }
    await this.connectWorkspace(session, ws);
  }

  private async connectWorkspace(session: number, ws: Workspace): Promise<void> {
    const code = this.opts.passcode();
    if (code && code === this.wrongPasscode) return this.block('badpass');
    const r = await this.request(`/workspace/${ws.id}/connect`, code ? [code] : []);
    if (this.session !== session) return;
    const perms = parsePermissions(r.data);
    if (!perms) {
      const d = str(r.data);
      if (d === 'badpass' || r.status === 'denied' || d === 'denied') {
        if (code) this.wrongPasscode = code;
        return this.block(code ? 'badpass' : 'needpass');
      }
      if (d === 'error') {
        this.setStatus('connecting', `Workspace “${ws.name}” is not open in QLab`);
        this.later(() => this.findWorkspace(session).catch(() => {}), this.opts.retryMs ?? 3000);
        return;
      }
      throw new Error(`Unexpected answer to connect: ${d || r.status}`);
    }
    if (!perms.view) return this.block(code ? 'badpass' : 'needpass');
    this.workspace = ws;
    this.permissions = perms;
    await this.request(`/workspace/${ws.id}/updates`, [1]);
    await this.readCueLists(session);
    if (this.session !== session) return;
    this.setStatus('connected', perms.control ? `${ws.name}` : `${ws.name} (view only passcode)`);
    this.startHeartbeat(session);
    this.pollRunning(session);
  }

  /** A passcode problem: stop here and wait for a new passcode or Reconnect. Retrying would lock QLab out. */
  private block(why: Exclude<Blocked, null>): void {
    this.blocked = why;
    this.retry(why === 'badpass' ? 'QLab refused the passcode. Enter the right one in Setup.' : 'This workspace needs a passcode. Enter it in Setup.');
  }

  private startHeartbeat(session: number): void {
    let missed = 0;
    this.beat = setInterval(() => {
      if (this.session !== session) return;
      this.request('/version', [], 4000).then(
        () => (missed = 0),
        () => {
          if (this.session === session && ++missed >= 2) this.retry('QLab stopped answering');
        }
      );
    }, 5000);
  }

  // ---- requests -------------------------------------------------------------------------------

  /** Sends one message and waits for QLab's reply to it. */
  request(address: string, args: ArgLike[] = [], timeoutMs = this.opts.timeoutMs ?? 5000): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (!this.osc?.send(address, args)) return reject(new Error('Not connected'));
      const list = this.pending.get(address) ?? [];
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const l = this.pending.get(address);
          const i = l?.indexOf(entry) ?? -1;
          if (l && i >= 0) l.splice(i, 1);
          if (l && !l.length) this.pending.delete(address);
          reject(new Error('QLab did not answer'));
        }, timeoutMs)
      };
      list.push(entry);
      this.pending.set(address, list);
    });
  }

  private ws(path: string): string {
    return `/workspace/${this.workspace?.id ?? ''}${path}`;
  }

  private onMessage(m: OscMessage): void {
    if (m.address.startsWith('/reply/')) return this.onReply(m);
    if (m.address.startsWith('/update/')) return this.onUpdate(m);
  }

  private onReply(m: OscMessage): void {
    let j: any = {};
    try {
      j = JSON.parse(str(first(m)));
    } catch {
      /* QLab replies are JSON; anything else is answered as empty */
    }
    const address = m.address.slice('/reply'.length);
    const list = this.pending.get(address) ?? (j.address ? this.pending.get(str(j.address)) : undefined);
    const key = this.pending.has(address) ? address : str(j.address);
    const p = list?.shift();
    if (list && !list.length) this.pending.delete(key);
    if (!p) return;
    clearTimeout(p.timer);
    p.resolve({ status: str(j.status) || 'ok', data: j.data });
  }

  // ---- reading --------------------------------------------------------------------------------

  private async readCueLists(session: number): Promise<void> {
    let r = await this.request(this.ws('/cueLists/shallow'));
    if (r.status === 'error') r = await this.request(this.ws('/cueLists')); // QLab 4 has no shallow form
    if (this.session !== session) return;
    if (r.status === 'denied') return this.block(this.opts.passcode() ? 'badpass' : 'needpass');
    const lists: any[] = Array.isArray(r.data) ? r.data : [];
    this.cueLists = lists.map((l) => ({ id: str(l.uniqueID), number: str(l.number), name: cueName(l) || 'Cue List', type: str(l.type) || 'Cue List', color: colorOf(l.colorName) }));
    const want = this.opts.cueList();
    const shown = this.cueLists.find((l) => l.id === (this.listId || want)) ?? this.cueLists.find((l) => l.type.toLowerCase() === 'cue list') ?? this.cueLists[0];
    const changed = (shown?.id ?? '') !== this.listId;
    this.listId = shown?.id ?? '';
    this.emit('change');
    if (changed || !this.cues.length) await this.readList(session);
    else this.queueDetails(this.cues.map((c) => c.id));
  }

  /** Reads the shown list's cues, group by group, then each cue's details a few at a time. */
  private async readList(session: number): Promise<void> {
    const listId = this.listId;
    if (!listId) {
      this.cues = [];
      this.listVersion++;
      this.emit('change');
      return;
    }
    this.loading = true;
    this.emit('change');
    const out: Cue[] = [];
    const groups = new Set<string>();
    let truncated = false;
    const walk = async (parent: string, depth: number, given?: any[]) => {
      let kids = given;
      if (!kids) {
        const r = await this.request(this.ws(`/cue_id/${parent}/children`));
        kids = Array.isArray(r.data) ? r.data : [];
      }
      for (const j of kids) {
        if (this.session !== session || this.listId !== listId) return;
        if (out.length >= MAX_CUES) {
          truncated = true;
          return;
        }
        const c: Cue = {
          id: str(j.uniqueID),
          number: str(j.number),
          name: cueName(j),
          type: str(j.type),
          color: colorOf(j.colorName),
          duration: num(j.duration),
          depth,
          parent: depth === 0 ? null : parent,
          armed: j.armed !== false,
          flagged: !!j.flagged,
          broken: !!j.isBroken,
          continueMode: num(j.continueMode)
        };
        out.push(c);
        if (c.type.toLowerCase() === 'group' && depth + 1 < MAX_DEPTH) {
          groups.add(c.id);
          await walk(c.id, depth + 1, Array.isArray(j.cues) ? j.cues : undefined);
        }
      }
    };
    await walk(listId, 0);
    if (this.session !== session || this.listId !== listId) return;
    this.cues = out;
    this.groups = groups;
    this.cueIndex = new Map(out.map((c, i) => [c.id, i]));
    this.truncated = truncated;
    this.listVersion++;
    const ph = await this.request(this.ws(`/cue_id/${listId}/${this.version.startsWith('4') ? 'playheadId' : 'playheadID'}`));
    if (this.session !== session) return;
    const id = str(ph.data);
    this.playheads.set(listId, ph.status === 'ok' && id && id !== 'none' ? id : null);
    this.loading = false;
    this.emit('change');
    this.queueDetails(out.map((c) => c.id));
  }

  private queueDetails(ids: string[]): void {
    for (const id of ids) this.details.add(id);
    void this.drainDetails();
  }

  /** Durations, colours and flags come from valuesForKeys, DETAIL_PARALLEL cues at a time. */
  private async drainDetails(): Promise<void> {
    if (this.detailing) return;
    this.detailing = true;
    const session = this.session;
    try {
      while (this.details.size && this.session === session) {
        const batch = [...this.details].slice(0, DETAIL_PARALLEL);
        for (const id of batch) this.details.delete(id);
        const replies = await Promise.all(batch.map((id) => this.request(this.ws(`/cue_id/${id}/valuesForKeys`), [JSON.stringify(CUE_KEYS)]).catch(() => null)));
        if (this.session !== session) return;
        let changed = false;
        for (const [i, r] of replies.entries()) changed = this.applyDetail(batch[i]!, r) || changed;
        if (changed) {
          this.listVersion++;
          this.emit('change');
        }
      }
    } finally {
      if (this.session === session) this.detailing = false;
    }
  }

  private applyDetail(id: string, r: Reply | null): boolean {
    const at = this.cueIndex.get(id);
    if (!r || r.status !== 'ok' || typeof r.data !== 'object' || r.data === null) {
      // A cue QLab no longer knows was deleted: read the list again.
      if (at !== undefined && r?.status === 'error') this.scheduleReread();
      return false;
    }
    const j = r.data;
    if (at === undefined) {
      // A new cue, or one in another list. If its parent is in the shown list, the list changed.
      const parent = str(j.parent);
      if (parent === this.listId || this.groups.has(parent)) this.scheduleReread();
      return false;
    }
    const old = this.cues[at]!;
    const next: Cue = {
      ...old,
      number: str(j.number),
      name: cueName(j),
      type: str(j.type) || old.type,
      color: colorOf(j.colorName),
      duration: num(j.duration),
      armed: j.armed !== false,
      flagged: !!j.flagged,
      broken: !!j.isBroken,
      continueMode: num(j.continueMode)
    };
    if (JSON.stringify(next) === JSON.stringify(old)) return false;
    this.cues[at] = next;
    return true;
  }

  private scheduleReread(): void {
    if (this.reread) return;
    const session = this.session;
    this.reread = setTimeout(() => {
      this.reread = null;
      if (this.session === session) void this.readList(session).catch(() => {});
    }, 300);
  }

  private scheduleRelist(): void {
    if (this.relist) return;
    const session = this.session;
    this.relist = setTimeout(() => {
      this.relist = null;
      if (this.session === session) void this.readCueLists(session).catch(() => {});
    }, 300);
  }

  private onUpdate(m: OscMessage): void {
    const parts = m.address.split('/').slice(1); // update, workspace, <id>, ...
    if (parts[1] !== 'workspace' || parts[2] !== this.workspace?.id) return;
    const rest = parts.slice(3);
    if (!rest.length) return this.scheduleRelist(); // the workspace changed: lists may have come or gone
    if (rest[0] === 'disconnect') return this.retry('The workspace was closed in QLab', 'connecting');
    if (rest[0] === 'cueList' && rest[2] === 'playbackPosition') {
      const id = str(first(m));
      this.playheads.set(rest[1]!, id && id !== 'none' ? id : null);
      this.emit('change');
      return;
    }
    if (rest[0] === 'cue_id' && rest[1]) {
      const id = rest[1];
      if (this.cueLists.some((l) => l.id === id)) {
        this.scheduleRelist();
        if (id === this.listId) this.scheduleReread();
        return;
      }
      if (this.groups.has(id)) this.scheduleReread();
      this.queueDetails([id]);
      // Starting and stopping also come as cue updates: read the running cues now rather than at the next poll.
      this.pollSoon();
    }
  }

  private pollSoon(): void {
    if (!this.runTimer) {
      // A read is in flight (or polling hasn't started): read again as soon as it ends.
      this.pollAgain = true;
      return;
    }
    clearTimeout(this.runTimer);
    const session = this.session;
    this.runTimer = setTimeout(() => this.pollRunning(session), 50);
  }

  private pollRunning(session: number): void {
    if (this.session !== session) return;
    this.runTimer = null;
    this.readRunning(session)
      .catch(() => {})
      .finally(() => {
        if (this.session !== session) return;
        const ms = this.pollAgain ? 50 : this.running.some((r) => !r.paused) ? (this.opts.runningMs ?? 500) : Math.max(1500, this.opts.runningMs ?? 500);
        this.pollAgain = false;
        this.runTimer = setTimeout(() => this.pollRunning(session), ms);
      });
  }

  private async readRunning(session: number): Promise<void> {
    const r = await this.request(this.ws('/runningOrPausedCues'));
    if (this.session !== session) return;
    const list: any[] = (Array.isArray(r.data) ? r.data : []).filter((j) => !LIST_TYPES.has(str(j.type).toLowerCase())).slice(0, MAX_RUNNING);
    const details = await Promise.all(list.map((j) => this.request(this.ws(`/cue_id/${str(j.uniqueID)}/valuesForKeys`), [JSON.stringify(RUN_KEYS)]).catch(() => null)));
    if (this.session !== session) return;
    const now = Date.now();
    const seen = new Set<string>();
    const running: RunningCue[] = [];
    for (const [i, j0] of list.entries()) {
      const d = details[i];
      const j = d?.status === 'ok' && d.data && typeof d.data === 'object' ? { ...j0, ...d.data } : j0;
      if (j.isRunning === false && j.isPaused === false) continue; // stopped between the two reads
      const id = str(j.uniqueID);
      seen.add(id);
      if (!this.since.has(id)) this.since.set(id, now);
      running.push({
        id,
        number: str(j.number),
        name: cueName(j),
        type: str(j.type),
        color: colorOf(j.colorName),
        duration: num(j.duration),
        elapsed: num(j.actionElapsed),
        paused: !!j.isPaused,
        parent: j.parent ? str(j.parent) : null,
        since: this.since.get(id)!,
        readAt: now
      });
    }
    for (const id of [...this.since.keys()]) if (!seen.has(id)) this.since.delete(id);
    running.sort((a, b) => a.since - b.since);
    // Clocks run on between reads in the UIs, so only a cue starting, stopping, pausing or jumping (a loop, a
    // seek) counts as a change; otherwise a playing cue would redraw every screen at every read.
    const old = new Map(this.running.map((r) => [r.id, r]));
    const changed =
      running.length !== this.running.length ||
      running.some((r, i) => {
        const o = old.get(r.id);
        if (!o || this.running[i]!.id !== r.id || o.paused !== r.paused || o.duration !== r.duration || o.name !== r.name || o.number !== r.number || o.color !== r.color) return true;
        const expected = o.paused ? o.elapsed : o.elapsed + (r.readAt - o.readAt) / 1000;
        return Math.abs(expected - r.elapsed) > 0.75;
      });
    this.running = running;
    if (changed) this.emit('change');
  }

  // ---- commands: only on an operator action with Allow controls on ------------------------------

  private async command(path: string, args: ArgLike[] = []): Promise<void> {
    if (!this.ready) throw new Error('Not connected to QLab');
    if (!this.permissions?.control) throw new ReplyError('The passcode only allows viewing', 'denied');
    const r = await this.request(this.ws(path), args, 3000);
    if (r.status === 'denied') throw new ReplyError('QLab refused: the passcode does not allow control', 'denied');
    if (r.status === 'error') throw new ReplyError('QLab could not do that', 'error');
    this.pollSoon();
  }

  /** GO on a cue list: starts its standing-by cue and moves its playhead on. */
  go(listId: string): Promise<void> {
    return this.command(`/cue_id/${listId}/go`);
  }

  movePlayhead(listId: string, dir: 'next' | 'previous'): Promise<void> {
    return this.command(`/cue_id/${listId}/playhead/${dir}`);
  }

  /** Puts a cue of the list on standby without starting anything. */
  setPlayhead(listId: string, cueId: string): Promise<void> {
    return this.command(`/cue_id/${listId}/${this.version.startsWith('4') ? 'playheadId' : 'playheadID'}`, [cueId]);
  }

  stopAll(): Promise<void> {
    return this.command('/stop');
  }

  panic(): Promise<void> {
    return this.command('/panic');
  }

  pause(): Promise<void> {
    return this.command('/pause');
  }

  resume(): Promise<void> {
    return this.command('/resume');
  }
}
