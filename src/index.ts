// QLab: the cue list, the standing-by cue and every running cue, read from a QLab workspace over OSC, with
// GO, playhead moves, pause, stop and panic on the Stream Deck.
//
// QLab is the source of truth. Workspaces, cue lists, cues, playheads and running cues are read from it and
// kept only in memory. State holds the cue list shown; config holds QLab's address, the workspace, Allow
// controls and GO on keys; the OSC passcode is a module secret (in named saves, never sent to a UI).
// Starting, restoring, resuming and reconnecting only read (asking QLab for updates is a read). Commands go
// out only when someone presses a key or confirms on a screen, and only with Allow controls on. A passcode
// with view rights only makes QLab itself refuse commands.
//
// Stream Deck (5 × 3):
//   key 1   playhead up (previous cue)        key 2   playhead down (next cue)
//   key 3   next cue list                     key 4   workspace, and why controls are off
//   key 5   PANIC: hold 0.7 s (QLab fades every cue out, then stops)
//   keys 6-10  running cues with time left (press: the Running page)
//   key 11  PAUSE, or RESUME when everything running is paused
//   key 12  STOP every cue: arms on the first press, stops on a second within 3 s
//   key 13  the standing-by cue               key 14  the cue after it
//   key 15  GO: one press. Needs Allow controls and the separate GO on keys switch (off by default)
//
// Playhead moves, PAUSE and RESUME act on one press with Allow controls on. On the touchscreen and in the
// web view GO, STOP and PANIC ask first.
//
// On a larger deck (controller 0.21.0+) the top row keeps the first four keys and PANIC last, the middle rows
// are all running cues, and the bottom row is PAUSE, STOP, standing by, the cues after it, then GO last.

import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { DEFAULT_PORT, QLab } from './qlab/client.js';
import type { Cue, RunningCue } from './shared.js';

export interface State {
  /** The cue list shown (QLab uniqueID), or '' for the first. */
  cueList: string;
}

export interface Config {
  address: string;
  port: number;
  /** The workspace's uniqueID, and its name to find it again if the id changed. Both empty: the first open one. */
  workspaceId: string;
  workspaceName: string;
  allowControls: boolean;
  /** The Stream Deck GO key fires on one press only with this on too. */
  goOnKeys: boolean;
}

type C = Ctx<State, Config>;
export type View = 'cues' | 'running' | 'setup';
const VIEWS: View[] = ['cues', 'running', 'setup'];

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  prev: number;
  next: number;
  list: number;
  info: number;
  panic: number;
  running: number[];
  pause: number;
  stop: number;
  standby: number;
  upcoming: number[];
  go: number;
}

export function layout(g: Grid): Layout {
  const keys = g.columns * g.rows;
  const bottom = (g.rows - 1) * g.columns;
  const running: number[] = [];
  for (let k = g.columns; k < bottom; k++) running.push(k);
  const upcoming: number[] = [];
  for (let k = bottom + 3; k < keys - 1; k++) upcoming.push(k);
  return { keys, prev: 0, next: 1, list: 2, info: 3, panic: g.columns - 1, running, pause: bottom, stop: bottom + 1, standby: bottom + 2, upcoming, go: keys - 1 };
}

/** With the default 15 keys. */
export const KEY = layout({ columns: 5, rows: 3 });

const HOLD_MS = 700;
const CONFIRM_MS = 3000;
/** Cues per 'cues' message: well under the 64 KB UI message limit with long names. */
export const CHUNK = 250;
const NAME_MAX = 120;

// Key colours: keys have no CSS.
const GO_BG = '#2FA84F';
const ON_GO = '#0E1A10';
const DIM_BG = '#24272D';
const DANGER = '#3A1E1C';
const PANIC_BG = '#8E1F1A';
const ARMED = '#3A2A0E';
const RUN_BG = '#1E4F7A';
const PAUSED_BG = '#5A4A16';

export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;

interface Runtime {
  ctx: C;
  q: QLab | null;
  view: View;
  armed: { key: number; timer: NodeJS.Timeout } | null;
  drawTimer: NodeJS.Timeout | null;
  ticker: NodeJS.Timeout | null;
  lastFaces: string;
  /** What each cue chunk last broadcast held, so only changed chunks go out again. */
  sent: { list: string; total: number; chunks: string[] };
}
let rt: Runtime | null = null;

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export function validAddress(a: unknown): a is string {
  return typeof a === 'string' && (a === '' || ADDRESS_RE.test(a));
}

function cfg(ctx: C): Config {
  const c = ctx.config ?? ({} as Config);
  return {
    address: c.address ?? '',
    port: c.port ?? DEFAULT_PORT,
    workspaceId: c.workspaceId ?? '',
    workspaceName: c.workspaceName ?? '',
    allowControls: c.allowControls ?? false,
    goOnKeys: c.goOnKeys ?? false
  };
}

function passcode(ctx: C): string {
  const p = ctx.secrets?.value?.passcode;
  return typeof p === 'string' ? p : '';
}

function q(): QLab | null {
  return rt?.q ?? null;
}

function quiet(p: Promise<unknown> | undefined): void {
  p?.catch(() => {}); // the controller may be gone
}

function short(s: string | undefined, n: number): string {
  const chars = [...(s ?? '')];
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
}

/** 83.4 s → "1:23"; an hour and more → "1:02:03". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

function shownList() {
  const x = q();
  return x?.cueLists.find((l) => l.id === x.listId) ?? null;
}

function isCart(): boolean {
  return (shownList()?.type ?? '').toLowerCase() === 'cart';
}

/** The cue standing by in the shown list, and the top-level cues after it. */
function standby(): { cue: Cue | null; after: Cue[] } {
  const x = q();
  if (!x) return { cue: null, after: [] };
  const id = x.playheads.get(x.listId) ?? null;
  const top = x.cues.filter((c) => c.depth === 0);
  const i = id ? top.findIndex((c) => c.id === id) : -1;
  if (i < 0) return { cue: id ? (x.cues.find((c) => c.id === id) ?? null) : null, after: [] };
  return { cue: top[i]!, after: top.slice(i + 1) };
}

/** Elapsed now, counting on from the last read for a cue that is playing. */
function elapsedNow(r: RunningCue, now = Date.now()): number {
  return r.paused ? r.elapsed : r.elapsed + (now - r.readAt) / 1000;
}

function timeText(r: RunningCue, now = Date.now()): string {
  if (r.paused) return 'PAUSED';
  const e = elapsedNow(r, now);
  return r.duration > 0 ? `-${clock(Math.max(0, r.duration - e))}` : `▶ ${clock(e)}`;
}

/** Why a command can't go out now, or null. */
function blockedReason(ctx: C): string | null {
  const x = q();
  if (!x?.ready) return 'Not connected to QLab';
  if (!cfg(ctx).allowControls) return 'Controls are off. Turn on Allow controls in Setup.';
  if (!x.canControl) return 'The passcode only allows viewing. QLab refuses commands with it.';
  return null;
}

// ---- connection --------------------------------------------------------------------------------

/** (Re)connects to the configured QLab. Reads only. */
function connect(ctx: C, force = false): void {
  if (!rt) return;
  const { address, port } = cfg(ctx);
  const old = rt.q;
  if (old && !force && old.host === address && old.port === port) return;
  old?.removeAllListeners();
  old?.stop();
  rt.q = null;
  disarm();
  if (!address) {
    quiet(ctx.status('disconnected', 'Set the QLab address in Setup'));
    soon(ctx);
    return;
  }
  const runningMs = Number(process.env.RCS_QLAB_POLL_MS) || undefined; // faster reads for development
  const retryMs = Number(process.env.RCS_QLAB_RETRY_MS) || undefined;
  const x = new QLab(address, port, {
    workspace: () => ({ id: cfg(ctx).workspaceId, name: cfg(ctx).workspaceName }),
    passcode: () => passcode(ctx),
    cueList: () => ctx.state.value.cueList,
    ...(runningMs ? { runningMs } : {}),
    ...(retryMs ? { retryMs } : {})
  });
  rt.q = x;
  x.on('status', (connection, text) => {
    if (rt?.q !== x) return;
    quiet(ctx.status(connection, text));
  });
  x.on('change', () => {
    if (rt?.q !== x) return;
    // Remember the list QLab gave us when none was chosen, so a restart comes back to it.
    if (x.listId && x.listId !== ctx.state.value.cueList && x.cueLists.some((l) => l.id === x.listId)) quiet(ctx.state.patch({ cueList: x.listId }));
    // A workspace found by name gets its id remembered; one found as "the first" gets both.
    const c = cfg(ctx);
    if (x.workspace && (c.workspaceId !== x.workspace.id || c.workspaceName !== x.workspace.name) && (c.workspaceId === '' || c.workspaceId === x.workspace.id || c.workspaceName === x.workspace.name))
      quiet(ctx.setConfig({ ...c, workspaceId: x.workspace.id, workspaceName: x.workspace.name }));
    soon(ctx);
  });
  quiet(ctx.status('connecting', `Connecting to ${address}…`));
  x.start();
}

// ---- drawing -----------------------------------------------------------------------------------

function compactRunning(r: RunningCue, now: number) {
  return { id: r.id, number: r.number, name: short(r.name, NAME_MAX), type: r.type, color: r.color, duration: r.duration, elapsed: elapsedNow(r, now), paused: r.paused };
}

export function snapshot(ctx: C) {
  const x = q();
  const c = cfg(ctx);
  const now = Date.now();
  const sb = standby();
  return {
    type: 'snapshot',
    connection: x?.connection ?? 'disconnected',
    statusText: x?.statusText ?? (c.address ? '' : 'Set the QLab address in Setup'),
    ready: !!x?.ready,
    blocked: x?.blocked ?? null,
    version: x?.version ?? '',
    workspace: x?.workspace ? { id: x.workspace.id, name: x.workspace.name } : null,
    workspaces: x?.workspaces ?? [],
    permissions: x?.permissions ?? null,
    canControl: !!x?.canControl,
    cueLists: x?.cueLists ?? [],
    listId: x?.listId ?? '',
    listVersion: x?.listVersion ?? 0,
    cueCount: x?.cues.length ?? 0,
    loading: !!x?.loading,
    truncated: !!x?.truncated,
    playhead: x ? (x.playheads.get(x.listId) ?? null) : null,
    standby: sb.cue,
    running: (x?.running ?? []).map((r) => compactRunning(r, now)),
    config: c,
    passcodeSet: passcode(ctx) !== '',
    armed: rt?.armed ? 'stop' : null,
    view: rt?.view ?? 'cues'
  };
}

/** A cue as a short tuple: [id, number, name, type, colour, duration, depth, flags]. flags: 1 disarmed, 2 flagged, 4 broken, 8 auto-continue, 16 auto-follow. */
function tuple(c: Cue) {
  const flags = (c.armed ? 0 : 1) | (c.flagged ? 2 : 0) | (c.broken ? 4 : 0) | (c.continueMode === 1 ? 8 : 0) | (c.continueMode === 2 ? 16 : 0);
  return [c.id, c.number, short(c.name, NAME_MAX), c.type, c.color, Math.round(c.duration * 100) / 100, c.depth, flags];
}

function cueChunks(): string[] {
  const x = q();
  const cues = x?.cues ?? [];
  const out: string[] = [];
  for (let i = 0; i < Math.max(1, Math.ceil(cues.length / CHUNK)); i++) out.push(JSON.stringify(cues.slice(i * CHUNK, (i + 1) * CHUNK).map(tuple)));
  return out;
}

/**
 * The shown list's cues in parts ('cues' messages: listId, offset, total, cues). A newly connected client gets
 * every part; a broadcast sends only the parts that changed, plus the first part when the list or its length
 * changed, since every part carries the total.
 */
async function sendCues(ctx: C, clientId?: string): Promise<void> {
  if (!rt) return;
  const x = q();
  const list = x?.listId ?? '';
  const total = x?.cues.length ?? 0;
  const chunks = cueChunks();
  const before = rt.sent;
  const fresh = before.list !== list || before.total !== total;
  const sends: Promise<void>[] = [];
  chunks.forEach((json, i) => {
    if (!clientId && !(fresh && i === 0) && before.chunks[i] === json) return;
    sends.push(ctx.ui.send({ type: 'cues', listId: list, offset: i * CHUNK, total, cues: JSON.parse(json) }, clientId));
  });
  if (!clientId) rt.sent = { list, total, chunks };
  await Promise.all(sends);
}

function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

function cueLabel(c: { number: string; name: string }): string {
  return c.number || c.name || '—';
}

function cueSub(c: { number: string; name: string }): string {
  return c.number ? c.name : '';
}

export function keyFaces(ctx: C): KeySetParams[] {
  const x = q();
  const L = layout(grid(ctx));
  const c = cfg(ctx);
  const faces: KeySetParams[] = [];
  const live = !!x?.ready;
  if (!live) {
    for (let k = 0; k < L.keys; k++) faces.push({ index: k });
    const text = x?.blocked ? 'PASSCODE' : 'OFFLINE';
    faces[L.info] = { index: L.info, label: text, sublabel: short(c.address || 'no address', 12), background: DANGER };
    faces[L.go] = { index: L.go, label: 'GO', sublabel: 'offline', background: DIM_BG };
    return faces.map(fit);
  }
  const reason = blockedReason(ctx);
  const viewOnly = !!reason;
  const now = Date.now();
  const armed = rt?.armed?.key ?? -1;
  const lists = x!.cueLists;
  const li = lists.findIndex((l) => l.id === x!.listId);
  const cart = isCart();
  const sb = standby();
  const running = x!.running;
  const anyPlaying = running.some((r) => !r.paused);
  const anyPaused = running.some((r) => r.paused);

  for (let k = 0; k < L.keys; k++) faces.push({ index: k });
  const cmd = (index: number, label: string, sub: string, background?: string) =>
    (faces[index] = viewOnly ? { index, label, sublabel: 'VIEW ONLY', background: DIM_BG } : { index, label, sublabel: sub, ...(background ? { background } : {}) });

  if (cart) {
    faces[L.prev] = { index: L.prev, label: '▲', sublabel: 'cart', background: DIM_BG };
    faces[L.next] = { index: L.next, label: '▼', sublabel: 'cart', background: DIM_BG };
  } else {
    cmd(L.prev, '▲', 'PREVIOUS');
    cmd(L.next, '▼', 'NEXT');
  }
  faces[L.list] = { index: L.list, label: shownList()?.name ?? 'No list', sublabel: lists.length > 1 ? `LIST ${li + 1}/${lists.length} ▶` : 'cue list' };
  faces[L.info] = {
    index: L.info,
    label: x!.workspace?.name ?? 'QLab',
    sublabel: !c.allowControls ? 'controls off' : !x!.canControl ? 'VIEW ONLY' : running.length ? `${running.length} running` : 'ready'
  };
  if (viewOnly) faces[L.panic] = { index: L.panic, label: 'PANIC', sublabel: 'VIEW ONLY', background: DIM_BG };
  else faces[L.panic] = { index: L.panic, label: 'PANIC', sublabel: 'hold', background: PANIC_BG };

  const slots = L.running;
  const more = running.length > slots.length;
  const shown = more ? running.slice(0, slots.length - 1) : running;
  shown.forEach((r, i) => {
    faces[slots[i]!] = { index: slots[i]!, label: cueLabel(r), sublabel: timeText(r, now), background: r.paused ? PAUSED_BG : r.color || RUN_BG };
  });
  if (more) faces[slots.at(-1)!] = { index: slots.at(-1)!, label: `+${running.length - shown.length}`, sublabel: 'more running' };

  if (anyPlaying) cmd(L.pause, 'PAUSE', 'all running');
  else if (anyPaused) cmd(L.pause, 'RESUME', `${running.length} paused`, PAUSED_BG);
  else faces[L.pause] = { index: L.pause, label: 'PAUSE', sublabel: viewOnly ? 'VIEW ONLY' : 'nothing on', background: DIM_BG };

  if (armed === L.stop) faces[L.stop] = { index: L.stop, label: 'STOP', sublabel: 'PRESS AGAIN', background: ARMED, color: '#FFE2B0' };
  else cmd(L.stop, 'STOP', 'all cues', DANGER);

  if (cart) faces[L.standby] = { index: L.standby, label: 'CART', sublabel: 'no playhead', background: DIM_BG };
  else if (sb.cue) faces[L.standby] = { index: L.standby, label: cueLabel(sb.cue), sublabel: cueSub(sb.cue) || 'standing by', ...(sb.cue.color ? { background: sb.cue.color } : {}) };
  else faces[L.standby] = { index: L.standby, label: '—', sublabel: 'end of list', background: DIM_BG };
  L.upcoming.forEach((k, i) => {
    const n = sb.after[i];
    if (n) faces[k] = { index: k, label: cueLabel(n), sublabel: cueSub(n) || n.type, background: DIM_BG };
  });

  if (viewOnly) faces[L.go] = { index: L.go, label: 'GO', sublabel: 'VIEW ONLY', background: DIM_BG };
  else if (!c.goOnKeys) faces[L.go] = { index: L.go, label: 'GO', sublabel: 'keys off', background: DIM_BG };
  else if (cart || !sb.cue) faces[L.go] = { index: L.go, label: 'GO', sublabel: cart ? 'cart' : 'nothing next', background: DIM_BG };
  else faces[L.go] = { index: L.go, label: 'GO', sublabel: cueLabel(sb.cue), background: GO_BG, color: ON_GO };
  return faces.map(fit);
}

async function drawKeys(ctx: C, force = false): Promise<void> {
  if (!rt) return;
  const faces = keyFaces(ctx);
  const json = JSON.stringify(faces);
  if (!force && json === rt.lastFaces) return;
  rt.lastFaces = json;
  await ctx.keys.setMany(faces);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  if (!rt) return;
  // The screens are drawn even if the keys are refused.
  const keys = clientId ? Promise.resolve() : drawKeys(ctx);
  await ctx.ui.send(snapshot(ctx), clientId);
  await sendCues(ctx, clientId);
  await keys;
  tick(ctx);
}

/** Redraws soon, once, however many changes arrive meanwhile. */
function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  const r = rt;
  r.drawTimer = setTimeout(() => {
    r.drawTimer = null;
    if (rt === r) quiet(draw(ctx));
  }, 60);
}

/** While cues play, the keys' time-left counts are redrawn every second (screens count down themselves). */
function tick(ctx: C): void {
  if (!rt) return;
  const playing = !!q()?.running.some((r) => !r.paused);
  if (playing && !rt.ticker) {
    const r = rt;
    r.ticker = setInterval(() => {
      if (rt !== r) return;
      if (!q()?.running.some((x) => !x.paused)) {
        clearInterval(r.ticker!);
        r.ticker = null;
      }
      quiet(drawKeys(ctx));
    }, 1000);
  }
}

// ---- operator actions: the only things that send commands -----------------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

async function mayControl(ctx: C): Promise<boolean> {
  const why = blockedReason(ctx);
  if (why) {
    await ctx.notify(why, 'warning');
    return false;
  }
  return true;
}

async function run(ctx: C, what: string, fn: (x: QLab) => Promise<void>): Promise<void> {
  if (!(await mayControl(ctx))) return;
  try {
    await fn(q()!);
    await ctx.log('info', what);
  } catch (e) {
    await ctx.notify(`${what}: not sent. ${(e as Error).message}`, 'error');
  }
  soon(ctx);
}

async function go(ctx: C, from: string): Promise<void> {
  const x = q();
  if (isCart()) return void (await ctx.notify('A cart has no playhead to GO. Pick a cue list.', 'warning'));
  const sb = standby().cue;
  if (x?.ready && !sb) return void (await ctx.notify('Nothing is standing by in this cue list', 'warning'));
  await run(ctx, `GO ${sb ? cueLabel(sb) + (sb.number && sb.name ? ` ${sb.name}` : '') : ''} (${from})`, (x) => x.go(x.listId));
}

async function moveHead(ctx: C, dir: 'next' | 'previous'): Promise<void> {
  if (isCart()) return;
  await run(ctx, `Playhead ${dir === 'next' ? 'down' : 'up'}`, (x) => x.movePlayhead(x.listId, dir));
}

async function standbyTo(ctx: C, id: unknown): Promise<void> {
  const x = q();
  if (typeof id !== 'string' || isCart()) return;
  const c = x?.cues.find((k) => k.id === id);
  if (!c) return;
  await run(ctx, `Playhead to ${cueLabel(c)}`, (x) => x.setPlayhead(x.listId, id));
}

async function pauseOrResume(ctx: C, want?: 'pause' | 'resume'): Promise<void> {
  const running = q()?.running ?? [];
  const action = want ?? (running.some((r) => !r.paused) ? 'pause' : running.some((r) => r.paused) ? 'resume' : null);
  if (!action) return;
  await run(ctx, action === 'pause' ? 'PAUSE all' : 'RESUME all', (x) => (action === 'pause' ? x.pause() : x.resume()));
}

async function stopAll(ctx: C, from: string): Promise<void> {
  await run(ctx, `STOP all (${from})`, (x) => x.stopAll());
}

async function panic(ctx: C, from: string): Promise<void> {
  await run(ctx, `PANIC (${from})`, (x) => x.panic());
}

/** STOP on a key: the first press arms, a second within CONFIRM_MS stops. */
async function pressStop(ctx: C, index: number): Promise<void> {
  if (!rt) return;
  if (!(await mayControl(ctx))) return disarm();
  if (rt.armed?.key === index) {
    disarm();
    await stopAll(ctx, 'key');
    return draw(ctx);
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      soon(ctx);
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key says PRESS AGAIN; nothing is sent yet
}

async function pressGo(ctx: C): Promise<void> {
  if (!(await mayControl(ctx))) return;
  if (!cfg(ctx).goOnKeys) return void (await ctx.notify('GO on keys is off. Turn it on in Setup to GO from the Stream Deck.', 'warning'));
  await go(ctx, 'key');
}

async function nextList(ctx: C): Promise<void> {
  const x = q();
  if (!x?.ready || x.cueLists.length < 2) return;
  const i = x.cueLists.findIndex((l) => l.id === x.listId);
  await showList(ctx, x.cueLists[(i + 1) % x.cueLists.length]!.id);
}

async function showList(ctx: C, id: unknown): Promise<void> {
  const x = q();
  if (typeof id !== 'string' || !x?.cueLists.some((l) => l.id === id)) return;
  disarm();
  await ctx.state.patch({ cueList: id });
  x.showList(id);
  await draw(ctx);
}

// ---- the module's own settings -----------------------------------------------------------------

async function setConfig(ctx: C, changes: Partial<Config>): Promise<void> {
  const next = { ...cfg(ctx) };
  if (changes.address !== undefined) {
    const a = String(changes.address).trim();
    if (!validAddress(a)) {
      await ctx.notify('That is not an IP address or host name', 'warning');
      return draw(ctx);
    }
    next.address = a;
  }
  if (changes.port !== undefined) {
    const p = Number(changes.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      await ctx.notify('Port must be 1 to 65535', 'warning');
      return draw(ctx);
    }
    next.port = p;
  }
  if (changes.allowControls !== undefined) next.allowControls = !!changes.allowControls;
  if (changes.goOnKeys !== undefined) next.goOnKeys = !!changes.goOnKeys;
  if (!next.allowControls) disarm();
  await ctx.setConfig(next);
  connect(ctx);
  await draw(ctx);
}

async function setWorkspace(ctx: C, id: unknown, name: unknown): Promise<void> {
  const ws = q()?.workspaces.find((w) => w.id === id);
  if (!ws && !(id === '' && name === '')) return;
  await ctx.setConfig({ ...cfg(ctx), workspaceId: ws?.id ?? '', workspaceName: ws?.name ?? '' });
  await ctx.state.patch({ cueList: '' });
  connect(ctx, true);
  await draw(ctx);
}

async function setPasscode(ctx: C, value: unknown): Promise<void> {
  const code = typeof value === 'string' ? value.trim().slice(0, 64) : '';
  try {
    await ctx.secrets.set(code ? { passcode: code } : {});
    await ctx.notify(code ? 'Passcode saved' : 'Passcode removed');
  } catch (e) {
    await ctx.notify(`Passcode not saved: ${(e as Error).message}. This needs controller 0.15.0 or later.`, 'error');
    return draw(ctx);
  }
  // A new passcode is the one time the client tries again after a wrong one.
  q()?.reconnect();
  await draw(ctx);
}

/** Moves the strip highlight when the module changed page itself; older hosts lack strip.select. */
function setView(ctx: C, view: View, highlight = true): Promise<void> {
  if (!rt) return Promise.resolve();
  rt.view = view;
  if (highlight) {
    const strip = ctx.strip as typeof ctx.strip & { select?(id: string): Promise<void> };
    void strip.select?.(view).catch(() => {});
  }
  return draw(ctx);
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  holdMs: HOLD_MS,
  // Every key of a larger deck: more running cues and upcoming cues. Older controllers send 15 keys.
  fullDeck: true,

  async deck(ctx) {
    disarm();
    await ctx.keys.clear();
    if (rt) rt.lastFaces = '';
    await draw(ctx);
  },

  async start(ctx) {
    rt?.q?.stop();
    rt = { ctx, q: null, view: 'cues', armed: null, drawTimer: null, ticker: null, lastFaces: '', sent: { list: '', total: -1, chunks: [] } };
    await ctx.state.init({ cueList: '' });
    await ctx.strip.set([
      { id: 'cues', label: 'Cues', icon: 'assets/cues.svg' },
      { id: 'running', label: 'Running', icon: 'assets/running.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    connect(ctx); // reads only: no commands on start, whatever the reason
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    disarm();
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    if (rt.ticker) clearInterval(rt.ticker);
    rt.q?.removeAllListeners();
    rt.q?.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!rt) return;
    if (!owned) disarm();
    rt.lastFaces = '';
    if (owned) await drawKeys(ctx, true);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    if (index !== L.stop) disarm();
    if (!q()?.ready) return;
    if (index === L.go) return pressGo(ctx);
    if (index === L.prev) return moveHead(ctx, 'previous');
    if (index === L.next) return moveHead(ctx, 'next');
    if (index === L.list) return nextList(ctx);
    if (index === L.pause) return pauseOrResume(ctx);
    if (index === L.stop) return pressStop(ctx, index);
    if (index === L.info || index === L.standby || L.upcoming.includes(index)) return setView(ctx, 'cues');
    if (L.running.includes(index)) return setView(ctx, 'running');
    // PANIC acts on a hold only.
  },

  async hold(ctx, index) {
    if (index === layout(grid(ctx)).panic && q()?.ready) await panic(ctx, 'key');
  },

  async strip(ctx, id) {
    if (VIEWS.includes(id as View)) await setView(ctx, id as View, false);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await draw(ctx, clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      // GO, STOP and PANIC from a screen come after the screen's own confirmation.
      case 'go':
        return go(ctx, 'screen');
      case 'stop':
        return stopAll(ctx, 'screen');
      case 'panic':
        return panic(ctx, 'screen');
      case 'pause':
        return pauseOrResume(ctx, 'pause');
      case 'resume':
        return pauseOrResume(ctx, 'resume');
      case 'playhead':
        if (m.dir === 'next' || m.dir === 'previous') return moveHead(ctx, m.dir);
        if (typeof m.id === 'string') return standbyTo(ctx, m.id);
        return;
      case 'list':
        return showList(ctx, m.id);
      case 'view':
        if (VIEWS.includes(m.view)) return setView(ctx, m.view);
        return;
      case 'config':
        return setConfig(ctx, m.config ?? {});
      case 'workspace':
        return setWorkspace(ctx, m.id, m.name);
      case 'passcode':
        return setPasscode(ctx, m.passcode);
      case 'reconnect':
        if (q()) q()!.reconnect();
        else connect(ctx, true);
        return draw(ctx);
    }
  }
});
