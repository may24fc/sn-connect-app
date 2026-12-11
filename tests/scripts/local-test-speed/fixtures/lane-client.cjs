/**
 * Test helper: a separate process that competes for a lane.
 *
 *   node lane-client.cjs <mode> <goFile> <resultFile> <portBase> <lockDir> [<arg>]
 *
 * Every client spins until <goFile> exists, so a group of clients starts acquiring together.
 * Modes:
 *   contend <holdMs>  try for 1.5 s; write `acquired` or `busy`; if acquired, hold <holdMs> then exit
 *   hold              acquire, write `acquired`, then wait to be killed
 *   release           acquire, release, write `released`, then stay alive for 5 s
 */
const fs = require('node:fs');
const { acquireLane } = require('../../../../scripts/playwright/local-lanes.js');

const [mode, goFile, resultFile, portBase, lockDir, arg] = process.argv.slice(2);

while (!fs.existsSync(goFile)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}

const options = { maxLanes: 1, portBase: Number(portBase), lockDir, owner: { worktree: mode } };

if (mode === 'contend') {
  let held = null;
  try {
    held = acquireLane({ ...options, timeoutMs: 1_500 });
  } catch {
    fs.writeFileSync(resultFile, 'busy');
    process.exit(0);
  }
  fs.writeFileSync(resultFile, 'acquired');
  setTimeout(() => {
    held.release();
    process.exit(0);
  }, Number(arg));
} else if (mode === 'hold') {
  acquireLane({ ...options, timeoutMs: 10_000 });
  fs.writeFileSync(resultFile, 'acquired');
  setInterval(() => {}, 1_000);
} else if (mode === 'release') {
  const held = acquireLane({ ...options, timeoutMs: 10_000 });
  held.release();
  fs.writeFileSync(resultFile, 'released');
  setTimeout(() => process.exit(0), 5_000);
}
