/**
 * Test helper: a separate process that competes for a lane.
 *
 *   node lane-client.cjs <mode> <readyFile> <goFile> <resultFile> <portBase> <lockDir> [<arg>]
 *
 * Each client writes <readyFile> once loaded, then spins until <goFile> exists, so the test can
 * release a group of clients at the same instant. Modes:
 *   contend <holdMs>  try for 1.5 s; write `acquired`, `busy` (timed out waiting) or
 *                     `error:<message>` (anything else); if acquired, hold <holdMs> then exit
 *   hold              acquire, start a long-lived child process, write `acquired <childPid>`,
 *                     then wait to be killed
 *   release           acquire, release, write `released`, then stay alive for 5 s
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { acquireLane } = require('../../../../scripts/playwright/local-lanes.js');

const [mode, readyFile, goFile, resultFile, portBase, lockDir, arg] = process.argv.slice(2);

fs.writeFileSync(readyFile, String(process.pid));
while (!fs.existsSync(goFile)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}

const options = { maxLanes: 1, portBase: Number(portBase), lockDir, owner: { worktree: mode } };

function attempt(timeoutMs) {
  try {
    return { held: acquireLane({ ...options, timeoutMs }) };
  } catch (error) {
    return { outcome: error.code === 'LANE_TIMEOUT' ? 'busy' : `error:${error.message}` };
  }
}

if (mode === 'contend') {
  const { held, outcome } = attempt(1_500);
  fs.writeFileSync(resultFile, held ? 'acquired' : outcome);
  if (!held) process.exit(0);
  setTimeout(() => {
    held.release();
    process.exit(0);
  }, Number(arg));
} else if (mode === 'hold') {
  const { held, outcome } = attempt(10_000);
  if (!held) {
    fs.writeFileSync(resultFile, outcome);
    process.exit(0);
  }
  // A child like the web server a real run starts; it must not keep the lane alive. Detached, so
  // it outlives this process (on Windows a normal child is in a job that dies with its parent).
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  fs.writeFileSync(resultFile, `acquired ${child.pid}`);
  setInterval(() => {}, 1_000);
} else if (mode === 'release') {
  const { held, outcome } = attempt(10_000);
  held?.release();
  fs.writeFileSync(resultFile, held ? 'released' : outcome);
  setTimeout(() => process.exit(0), 5_000);
}
