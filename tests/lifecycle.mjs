// A real lifecycle against the service manager of this machine:
// register → status → logs → stop (and it stays stopped) → start → unregister,
// then a service that does not start by itself, and the restart policies.
//
//   bun tests/lifecycle.mjs            a service of this user (no root)
//   sudo bun tests/lifecycle.mjs --system
//
// Every service it makes is named ai.fnet.service-test.<something> and is unregistered at the
// end, also when a check fails. It touches no other service.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import service from '../src/index.js';

const system = process.argv.includes('--system');
const here = path.dirname(fileURLToPath(import.meta.url));
// The worker is copied out of the repository: a checkout under ~/Desktop, ~/Documents or
// ~/Downloads is guarded by macOS privacy, and a service reading it waits on a prompt.
const place = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-service-'));
fs.chmodSync(place, 0o755);
const worker = path.join(place, 'worker.mjs');
fs.copyFileSync(path.join(here, 'fixtures', 'worker.mjs'), worker);
fs.chmodSync(worker, 0o644);
const runtime = process.execPath;
// A run of its own in every name, so logs kept from an earlier run are not counted.
const prefix = `ai.fnet.service-test.${Date.now().toString(36)}`;
const made = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const check = (what, ok, seen) => {
  if (ok) console.log(`ok    ${what}`);
  else {
    failures += 1;
    console.log(`FAIL  ${what}${seen !== undefined ? `\n      saw: ${typeof seen === 'string' ? seen : JSON.stringify(seen)}` : ''}`);
  }
};

const call = (config) => service({ system, ...config });

const until = async (name, want, ms = 8000) => {
  const end = Date.now() + ms;
  let status = await call({ action: 'status', name });
  while (status !== want && Date.now() < end) {
    await sleep(250);
    status = await call({ action: 'status', name });
  }
  return status;
};

const logDirs = new Set();
const register = async (name, config) => {
  made.add(name);
  const result = await call({ action: 'register', name, description: `Lifecycle test ${name}`, ...config });
  if (result?.logs?.stdout) logDirs.add(path.dirname(result.logs.stdout));
  return result;
};

const tricky = ['two words', 'a&b<c>"d"', "it's", '$HOME', '100%', 'back\\slash'];

/**
 * A service of the test's name written by hand, as another tool would: never loaded or started.
 * Returns false where the test cannot make one.
 */
function makeForeign(name) {
  const platform = os.platform();
  if (platform === 'darwin') {
    const file = system ? `/Library/LaunchDaemons/${name}.plist` : path.join(os.homedir(), 'Library/LaunchAgents', `${name}.plist`);
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${name}</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>\n`);
    return file;
  }
  if (platform === 'linux') {
    const dir = system ? '/etc/systemd/system' : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.service`);
    fs.writeFileSync(file, '[Unit]\nDescription=Not ours\n\n[Service]\nExecStart=/bin/true\n');
    return file;
  }
  if (platform === 'win32') {
    execFileSync('sc.exe', ['create', name, 'binPath=', 'C:\\Windows\\System32\\cmd.exe', 'start=', 'demand']);
    return name;
  }
  return false;
}

function removeForeign(name) {
  const platform = os.platform();
  if (platform === 'darwin') {
    fs.rmSync(system ? `/Library/LaunchDaemons/${name}.plist` : path.join(os.homedir(), 'Library/LaunchAgents', `${name}.plist`), { force: true });
  } else if (platform === 'linux') {
    const dir = system ? '/etc/systemd/system' : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd/user');
    fs.rmSync(path.join(dir, `${name}.service`), { force: true });
  } else if (platform === 'win32') {
    try { execFileSync('sc.exe', ['delete', name]); } catch {}
  }
}

async function main() {
  console.log(`# ${os.platform()} ${system ? 'system' : 'user'} services, runtime ${runtime}`);
  const wdir = fs.mkdtempSync(path.join(place, 'wdir-'));
  fs.chmodSync(wdir, 0o755);

  // 1. A service that starts by itself, with arguments and variables a shell or XML would break.
  const main = `${prefix}.main`;
  const registered = await register(main, {
    command: [runtime, worker, ...tricky],
    // UID is kept read-only by bash, which is macOS's /bin/sh: the variables must not be read by it.
    env: { WORKER_A: 'x<y & "z" it\'s `q` \\', WORKER_B: '50% of $PATH', UID: '4242' },
    wdir
  });
  check('register returns registered: true', registered?.registered === true, registered);
  check('it runs', (await until(main, 'running')) === 'running');

  await sleep(1500);
  const logs = await call({ action: 'logs', name: main, lines: 20 });
  check('every argument arrives as written', logs.includes(`argv=${JSON.stringify(tricky)}`), logs);
  check('every variable arrives as written', logs.includes(`env=${JSON.stringify({ A: 'x<y & "z" it\'s `q` \\', B: '50% of $PATH', UID: '4242' })}`), logs);
  check('it runs in its working directory', logs.includes(`cwd=${fs.realpathSync(wdir)}`) || logs.includes(`cwd=${wdir}`), logs);
  check('stderr is in the logs', logs.includes('worker stderr line'), logs);

  const health = await call({ action: 'health', name: main });
  check('health: healthy, with a pid', health.healthy === true && Number.isInteger(health.pid), health);

  const inspect = await call({ action: 'inspect', name: main });
  check('inspect gives the file, and says it is ours', typeof inspect.configContent === 'string' && fs.existsSync(inspect.configPath) && inspect.registeredBy === '@fnet/service', inspect);
  if (os.platform() !== 'win32') {
    // A LaunchAgent keeps them in its plist (its domain is the user's); a daemon and a unit do not.
    if (system || os.platform() !== 'darwin') {
      check('the variables are not in the plist or the unit (launchctl print and systemctl show show those)', !inspect.configContent.includes('x<y') && !inspect.configContent.includes('x&lt;y'), inspect.configContent);
    }
    const mode = fs.statSync(registered.environmentPath).mode & 0o777;
    check('the file of the variables is readable by its owner only (0600)', mode === 0o600, mode.toString(8));
  }

  const replaced = await call({ action: 'register', name: main, description: 'Replaced', command: [runtime, worker, 'replaced'], replace: true });
  check('replace: true registers it again', replaced?.registered === true && (await until(main, 'running')) === 'running', replaced);
  await sleep(1500);
  check('…with the new command', (await call({ action: 'logs', name: main, lines: 5 })).includes('argv=["replaced"]'));

  let refused;
  try {
    await register(main, { command: [runtime, worker] });
  } catch (error) {
    refused = error;
  }
  check('a second register of the same name is refused (SERVICE_EXISTS)', refused?.code === 'SERVICE_EXISTS', refused?.message);

  const stopped = await call({ action: 'stop', name: main });
  check('stop: stopped', stopped.status === 'stopped', stopped);
  await sleep(12_000); // longer than launchd's 10 s throttle and systemd's RestartSec
  check('…and it stays stopped (restart: always does not bring it back)', (await call({ action: 'status', name: main })) === 'stopped');

  const started = await call({ action: 'start', name: main });
  check('start: running', started.status === 'running', started);

  const removed = await call({ action: 'unregister', name: main });
  check('unregister returns unregistered: true', removed?.unregistered === true, removed);
  made.delete(main);
  check('after unregister: unknown', (await call({ action: 'status', name: main })) === 'unknown');

  // 2. A service that does not start by itself.
  const manual = `${prefix}.manual`;
  await register(manual, { command: [runtime, worker], autoStart: false });
  await sleep(2000);
  check('autoStart: false does not start it', (await call({ action: 'status', name: manual })) === 'stopped');
  check('start runs it', (await call({ action: 'start', name: manual })).status === 'running');
  await call({ action: 'stop', name: manual });
  check('stop stops it', (await call({ action: 'status', name: manual })) === 'stopped');
  await call({ action: 'unregister', name: manual });
  made.delete(manual);

  // 3. restart: on-failure. A program that fails is started again; one that exits 0 is not.
  const failing = `${prefix}.failing`;
  await register(failing, { command: [runtime, worker], env: { WORKER_AFTER: '300', WORKER_EXIT: '3' }, restart: 'on-failure' });
  await sleep(13_000); // launchd waits 10 s before it starts a job that ended again
  const failingHealth = await call({ action: 'health', name: failing });
  check('a failing program is reported failed, or running again', ['failed', 'running'].includes(failingHealth.status), failingHealth);
  const failingLogs = await call({ action: 'logs', name: failing, lines: 200 });
  check('…and it was started more than once', (failingLogs.match(/worker started/g) || []).length >= 2, failingLogs);
  await call({ action: 'unregister', name: failing });
  made.delete(failing);

  const done = `${prefix}.done`;
  await register(done, { command: [runtime, worker], env: { WORKER_AFTER: '300', WORKER_EXIT: '0' }, restart: 'on-failure' });
  await sleep(4000);
  const doneLogs = await call({ action: 'logs', name: done, lines: 200 });
  check('a program that exits 0 is not started again', (doneLogs.match(/worker started/g) || []).length === 1, doneLogs);
  check('…and it is stopped, not failed', (await call({ action: 'status', name: done })) === 'stopped');
  await call({ action: 'unregister', name: done });
  made.delete(done);

  // 4. A service this node did not register is left alone, unless the call says force: true.
  const foreign = `${prefix}.foreign`;
  const madeForeign = makeForeign(foreign);
  if (madeForeign) {
    let error;
    try {
      await call({ action: 'unregister', name: foreign });
    } catch (thrown) {
      error = thrown;
    }
    check('unregister of a service it did not register is refused (SERVICE_FOREIGN)', error?.code === 'SERVICE_FOREIGN', error?.message);
    const inspected = await call({ action: 'inspect', name: foreign });
    check('…inspect says it is not ours', inspected.registeredBy === null, inspected.registeredBy);
    removeForeign(foreign);
  }

  // 5. What is refused before anything is touched.
  for (const [what, config, code] of [
    ['a name with a slash', { action: 'status', name: '../evil' }, 'SERVICE_INVALID'],
    ['a name with a space', { action: 'status', name: 'two words' }, 'SERVICE_INVALID'],
    ['register under a name Windows keeps for a device', { action: 'register', name: 'NUL', description: 'x', command: [runtime] }, 'SERVICE_INVALID'],
    ['register under a name ending with a dot', { action: 'register', name: `${prefix}.`, description: 'x', command: [runtime] }, 'SERVICE_INVALID'],
    ['a program that is not there', { action: 'register', name: `${prefix}.missing`, description: 'x', command: ['/no/such/program'] }, 'SERVICE_INVALID'],
    ['an argument with a line break', { action: 'register', name: `${prefix}.newline`, description: 'x', command: [runtime, 'a\nb'] }, 'SERVICE_INVALID'],
    ['unregister of a service that is not there', { action: 'unregister', name: `${prefix}.nothing` }, 'SERVICE_NOT_FOUND']
  ]) {
    let error;
    try {
      await call(config);
    } catch (thrown) {
      error = thrown;
    }
    check(`refused: ${what} (${code})`, error?.code === code, error?.message);
  }
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`FAIL  unexpected error: ${error?.code ?? ''} ${error?.stack ?? error}`);
} finally {
  for (const name of made) {
    try {
      await call({ action: 'unregister', name });
      console.log(`      cleaned up ${name}`);
    } catch (error) {
      if (error?.code !== 'SERVICE_NOT_FOUND') console.log(`      could not clean up ${name}: ${error?.message}`);
    }
  }
}

// What the test services wrote, and the copied worker: the test's own files only.
for (const dir of logDirs) if (path.basename(dir).startsWith(prefix)) fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(place, { recursive: true, force: true });

console.log(failures === 0 ? '# all passed' : `# ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
