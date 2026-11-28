// Types shared by the backend, the simulator and the tests. The UIs are plain JavaScript.

export type Connection = 'connected' | 'connecting' | 'disconnected';

export interface Workspace {
  id: string;
  name: string;
  /** QLab 4 says whether a workspace has a passcode; QLab 5 leaves it out. */
  hasPasscode?: boolean;
  version?: string;
}

export interface CueList {
  id: string;
  number: string;
  name: string;
  /** "Cue List" or "Cart". A cart has no playhead. */
  type: string;
  color: string;
}

export interface Cue {
  id: string;
  number: string;
  name: string;
  type: string;
  color: string;
  /** Seconds; 0 when QLab has none (a memo, a manual slide) or it hasn't been read yet. */
  duration: number;
  /** 0 for a cue directly in the list, 1 for a cue inside a group, and so on. */
  depth: number;
  parent: string | null;
  armed: boolean;
  flagged: boolean;
  broken: boolean;
  /** 0 no continue, 1 auto-continue, 2 auto-follow. */
  continueMode: number;
}

export interface RunningCue {
  id: string;
  number: string;
  name: string;
  type: string;
  color: string;
  duration: number;
  /** Seconds of action elapsed when read. */
  elapsed: number;
  paused: boolean;
  /** The cue list it is in, when QLab says. */
  parent: string | null;
  /** When it was first seen running (ms), so the list keeps the order cues were started in. */
  since: number;
  /** When elapsed was read (ms), so a UI can count down between reads. */
  readAt: number;
}

export interface Permissions {
  view: boolean;
  edit: boolean;
  control: boolean;
}

/** QLab's own cue colours, as near as a key or a stripe can show them. */
export const CUE_COLORS: Record<string, string> = {
  none: '',
  red: '#C8312C',
  orange: '#E07A1F',
  yellow: '#C9B227',
  green: '#3E9B3B',
  cyan: '#2AA3A8',
  blue: '#2F62C9',
  purple: '#7E3FB3',
  magenta: '#B83A9E',
  berry: '#8A2E6E',
  crimson: '#9E1B3C',
  forest: '#3B6B2C',
  gray: '#8C8C8C',
  grey: '#8C8C8C',
  hotpink: '#DC2C8A',
  indigo: '#4B2C9E',
  lavender: '#A98BD9',
  midnight: '#28327D',
  olive: '#7F7F1E',
  peach: '#E4805A',
  plum: '#5E2468',
  skyblue: '#5AAFE0'
};

export function colorOf(name: string | undefined): string {
  return CUE_COLORS[(name ?? '').toLowerCase().replace(/\s+/g, '')] ?? '';
}
