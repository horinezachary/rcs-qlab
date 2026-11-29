# QLab

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Figure 53's QLab. It shows the
cue list of a QLab workspace with the cue standing by, every running cue with its time left, and puts GO, the
playhead, PAUSE, STOP and PANIC on the Stream Deck.

- **Cues**: the cue lists of the workspace (carts too), with every cue's number, name, type, colour, length,
  flags (disarmed, flagged, broken, auto-continue, auto-follow) and the cues inside groups. The standing-by cue
  is marked and kept in view; running cues show their time left. Tap a cue, then Standby, to put it next.
- **Running**: every running or paused cue with a large time-left count and a progress bar.
- **Setup**: QLab's address and port, the OSC passcode, the workspace, Allow controls and GO on keys.

The header always shows the standing-by cue with GO, PAUSE (RESUME when everything running is paused), STOP and
PANIC. On a taller touchscreen (1920×1080) the list shows more rows and the running cues have more room.

The web view has the same pages, the whole cue list at full length, and the passcode field.

## Stream Deck

| Key | Does |
| --- | --- |
| 1 / 2 | Playhead up / down (one press) |
| 3 | Next cue list (which list the module shows; sends nothing) |
| 4 | The workspace, and why controls are off |
| 5 | PANIC: hold for 0.7 s. QLab fades every cue out, then stops |
| 6-10 | Running cues with time left, in the order they started. Press for the Running page |
| 11 | PAUSE every running cue, or RESUME when all are paused (one press) |
| 12 | STOP every cue: the first press arms (PRESS AGAIN), a second within 3 s stops |
| 13 | The standing-by cue, in its colour |
| 14 | The cue after it |
| 15 | GO: one press. Only with Allow controls **and** GO on keys on |

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) the middle rows all show running cues and the bottom
row shows more of the cues coming up. This needs controller 0.21.0 or later; older controllers show the 15-key
layout.

## GO

A GO key that needs two presses can't be timed, and one that acts on one press can fire by accident or double the
operator's own GO. So GO on the Stream Deck acts on one press, but only with a second switch, **GO on keys**, on
as well as Allow controls; both are off by default. QLab's own double-GO protection still applies. On the
touchscreen and in the web view GO, STOP and PANIC ask first.

GO, the playhead keys and Standby act on the cue list the module shows (`/cue_id/<list>/go`), not on whichever
list is in front in QLab. PAUSE, RESUME, STOP and PANIC act on the whole workspace.

## Passcodes

QLab 5 workspaces have an OSC passcode, and each passcode carries its own rights (view, edit, control) in
Workspace Settings › Network. The module keeps the passcode as a module secret: in named saves (sealed with a
passphrase in a download), never sent to a UI. A passcode with view rights only makes the module a monitor,
because QLab itself refuses commands from it.

QLab starts ignoring a sender that sends wrong passcodes repeatedly, so the module sends the passcode once per
connection. After a wrong one it stops and waits for a new passcode (or the operator's Reconnect) instead of
trying again.

## QLab is the source of truth

Everything shown is read from QLab and kept only in memory. State holds the cue list shown; config holds the
address, port, workspace (its id and name), Allow controls and GO on keys. Starting, restoring a save, resuming
after a power cut and reconnecting only read; asking QLab for updates (`/updates 1`) is a read too. Commands go
out only when someone presses a key or confirms on a screen, and only with Allow controls on.

## What it reads and sends

OSC over TCP to port 53000 of the QLab Mac, SLIP framed (QLab 3 and later). QLab answers every message with
`/reply/<address>` and a JSON string (`status`, `data`), and with `/updates 1` pushes `/update/...` messages when
a cue, a playhead or the workspace changes.

| | Addresses |
| --- | --- |
| On connect | `/version`, `/workspaces`, `/workspace/<id>/connect [passcode]`, `/workspace/<id>/updates 1` |
| Lists and cues | `/cueLists/shallow` (QLab 4: `/cueLists`), `/cue_id/<list or group>/children`, `/cue_id/<cue>/valuesForKeys`, `/cue_id/<list>/playheadID` |
| While connected | `/runningOrPausedCues` and `valuesForKeys` for each running cue (twice a second while cues play, every 1.5 s otherwise); `/version` every 5 s as a heartbeat |
| GO | `/cue_id/<list>/go` |
| Playhead | `/cue_id/<list>/playhead/next`, `/playhead/previous`; Standby: `/cue_id/<list>/playheadID <cue>` |
| PAUSE / RESUME / STOP / PANIC | `/workspace/<id>/pause`, `/resume`, `/stop`, `/panic` |

A list is read one level at a time (groups up to four deep), at most 5,000 cues, and the details (length, colour,
flags) 16 cues at a time, so a large workspace fills in over a few seconds.

**Only tried against the simulator.** The addresses and reply shapes come from QLab's OSC dictionary as the
Bitfocus Companion QLab module uses them. Ask before pointing a development build with Allow controls on at a
show machine.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK until it is
published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm test               # OSC, client and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated QLab 5 on 127.0.0.1:53000: workspace "Hamlet", Act 1, Act 2 and a cart
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Set the address to `127.0.0.1` in the module's Setup. `npm run sim -- --passcode 1234 --view-passcode 5678`
adds passcodes (three wrong ones in a row and the simulator ignores the sender, like QLab), `--cues 2000` adds cues
to Act 1. Play another operator with `curl 'http://127.0.0.1:53080/sim/go'`, `/sim/stop`,
`/sim/rename?cue=4&name=Castle`, `/sim/add?list=Act%201`, `/sim/close` (the workspace closes; `?open=1` reopens)
and `/sim/silent?on=1`. `RCS_QLAB_POLL_MS` reads running cues faster during development.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from the
PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch; `[skip release]`
skips it. The workflow tests, stamps the version into `module.json`, packs, signs and publishes
`qlab-<version>.zip` and its `.sig` as a GitHub release here, where units find it through the module index in
[horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the workflows
  can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon

`assets/icon.svg` is a plain glyph (a cue list with the playhead), not QLab's app icon. QLab is a product of
Figure 53, LLC. This module is not made or endorsed by Figure 53.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, views, config, the passcode secret and the messages its UIs send |
| `src/qlab/client.ts` | The QLab connection: workspace and passcode, cue lists, updates, running cues, commands |
| `src/osc/osc.ts`, `src/osc/transport.ts` | OSC reader and writer, TCP (SLIP) and UDP sockets. Shared with the other OSC modules |
| `src/shared.ts` | Types and QLab's cue colours |
| `src/sim/qlab.ts`, `src/sim-cli.ts` | The simulated QLab |
| `ui/index.html` | The panel UI: Cues, Running, Setup |
| `web/index.html` | The web view's pages |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
