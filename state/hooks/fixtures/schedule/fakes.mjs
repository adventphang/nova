// fakes.mjs: a stand-in for the schedule suite: a fake Claude Code inbox. On Windows it is a named pipe that enforces
// the auth line; on Linux a Unix socket in the temp folder with no token, as Claude Code's own is there (pass a token
// to make it demand the auth line anyway). Nothing here reaches the network, and nothing starts Claude Code.

import { createServer as createPipeServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

const WIN = process.platform === 'win32';

// A fake inbox. opts: { token, refuse }. Records every line it accepts after a valid auth line, as delivered.
export async function fakeInbox({ token = WIN ? 'fixture-inbox-token-0001' : null, refuse = false } = {}) {
  const id = randomBytes(6).toString('hex');
  const pipe = WIN ? `\\\\.\\pipe\\nova-test-inbox-${id}` : join(tmpdir(), `nova-test-inbox-${id}.sock`);
  const delivered = [];
  const connections = { count: 0, refused: 0 };
  const server = createPipeServer((sock) => {
    connections.count++;
    let buf = '';
    let authed = false;
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let j = null;
        try { j = JSON.parse(line); } catch { /* closed below */ }
        if (!authed && refuse) { connections.refused++; sock.destroy(); return; }
        if (!authed && token === null) authed = true;
        if (!authed) {
          if (j && j.type === 'auth' && j.token === token) { authed = true; continue; }
          connections.refused++;
          sock.destroy();
          return;
        }
        delivered.push(j);
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(pipe, r));
  return { pipe, token, delivered, connections, close: () => new Promise((r) => server.close(() => { if (!WIN) rmSync(pipe, { force: true }); r(); })) };
}
