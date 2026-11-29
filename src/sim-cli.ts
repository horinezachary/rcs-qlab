#!/usr/bin/env node
// npm run sim -- [--port 53000] [--host 127.0.0.1] [--passcode 1234] [--view-passcode 5678] [--cues 0] [--control 53080]
// Starts a simulated QLab 5 workspace ("Hamlet") answering OSC over TCP. Point the module at 127.0.0.1.

import { parseArgs } from 'node:util';
import { LOCKOUT_AFTER, SimQLab } from './sim/qlab.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '53000' },
    host: { type: 'string', default: '127.0.0.1' },
    passcode: { type: 'string', default: '' },
    'view-passcode': { type: 'string', default: '' },
    cues: { type: 'string', default: '0' },
    control: { type: 'string', default: '53080' }
  }
});

const sim = new SimQLab({ passcode: values.passcode, viewPasscode: values['view-passcode'], extraCues: Number(values.cues) || 0 });
const port = await sim.listen(Number(values.port), values.host);
const control = await sim.listenControl(Number(values.control), values.host);
const lists = sim.ws.lists.map((l) => `${l.name} (${l.cues.length})`).join(', ');
console.log(`Simulated QLab ${sim.version} on ${values.host}:${port} (OSC over TCP): workspace "${sim.ws.name}", cue lists ${lists}.`);
if (values.passcode) console.log(`Passcode ${values.passcode} (view, edit, control)${values['view-passcode'] ? `, ${values['view-passcode']} (view only)` : ''}. ${LOCKOUT_AFTER} wrong passcodes in a row and the sender is ignored.`);
const base = `http://${values.host}:${control}`;
console.log(`Another operator: curl '${base}/sim/go'   '${base}/sim/stop'   '${base}/sim/rename?cue=4&name=Castle'   '${base}/sim/add?list=Act%201'`);
console.log(`Close the workspace: curl '${base}/sim/close'  (reopen: ?open=1)   Stop answering: curl '${base}/sim/silent?on=1'`);
let last = 0;
setInterval(() => {
  const n = sim.commands.length;
  if (n !== last) console.log(`${n} command(s) received; last: ${JSON.stringify(sim.commands.at(-1))}`);
  last = n;
}, 500);
