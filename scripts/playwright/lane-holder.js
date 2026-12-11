/**
 * Holds one Playwright lane by listening on a loopback port. Spawned by local-lanes.js.
 *
 *   node lane-holder.js <statusFile> <port> [<port> ...]   wait for and hold the first free lane port
 *   node lane-holder.js --probe <port> [<port> ...]        print the busy ports as JSON, then exit
 *
 * The lock is the listening socket itself: EADDRINUSE means another run holds the lane, and the OS
 * frees the port the moment this process dies. This process exits when its stdin pipe closes, which
 * happens when the Playwright runner that spawned it exits or crashes. No pids, ages or lock files
 * decide ownership.
 *
 * Status file: one line per state, appended: `waiting`, `acquired:<port>`, `error:<code>:<port>`.
 * Appending (not write-and-rename) matters on Windows: renaming over a file that the runner has
 * open for reading fails with EPERM, which would crash this process right after taking the lane.
 */
const fs = require('node:fs');
const net = require('node:net');

const HOST = '127.0.0.1';
const RETRY_MS = 1_000;

function writeStatus(statusFile, value) {
  fs.appendFileSync(statusFile, `${value}\n`);
}

/** Resolves to the listening server, `null` if the port is busy, or rejects on any other error. */
function tryListen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(Object.assign(error, { port }));
    });
    server.listen({ port, host: HOST, exclusive: true }, () => resolve(server));
  });
}

async function probe(ports) {
  const busy = [];
  for (const port of ports) {
    const server = await tryListen(port).catch(() => null);
    if (server) await new Promise((resolve) => server.close(resolve));
    else busy.push(port);
  }
  process.stdout.write(JSON.stringify(busy));
}

async function hold(statusFile, ports) {
  // The runner holds the other end of stdin; EOF means it is gone, so the lane must be freed.
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
  writeStatus(statusFile, 'waiting');
  for (;;) {
    for (const port of ports) {
      try {
        const server = await tryListen(port);
        if (server) {
          writeStatus(statusFile, `acquired:${port}`);
          return; // The open server keeps this process alive until stdin closes.
        }
      } catch (error) {
        writeStatus(statusFile, `error:${error.code ?? 'UNKNOWN'}:${port}`);
        process.exit(1);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

const [first, ...rest] = process.argv.slice(2);
if (first === '--probe') {
  probe(rest.map(Number));
} else {
  hold(first, rest.map(Number));
}
