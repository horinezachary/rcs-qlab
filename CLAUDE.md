# QLab module

A Rack Control Surface module; see README.md. Built like the other module repos (rcs-EventMaster,
rcs-led-processor-module): SDK linked from a rack-control-surface checkout, signed releases on every merge to master
(the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real QLab machines

QLab on a show Mac is live show equipment. Reading from it is fine. **Ask Zac before sending any command to a real
QLab** (go, stop, panic, pause, resume, playhead moves, or any other method that changes the show). Develop against
the simulator (`src/sim`, `npm run sim`). Never send a passcode repeatedly: QLab ignores a sender after several
wrong ones.

QLab is the source of truth: config and state hold only the module's own settings; start, restore and reconnect
only read; commands go out only on an operator action with Allow controls on. The passcode goes in secrets.

`src/osc/osc.ts` and `src/osc/transport.ts` are shared with the other OSC modules (copies in the project's shared
files); keep them free of QLab specifics.
