# @fnet/service

Runs a program as a service the operating system keeps running: started at boot or login,
started again when it ends, stopped and removed when you say so. One function, the same
configuration on macOS (launchd), Linux (systemd) and Windows (the service control manager).

It is the node behind `fservice` of the [Flownet CLI](https://github.com/fnetai/cli), and the
last link of what Flownet gives a program: `fnet build` → `fbin install` → `fservice register`.

```js
import service from '@fnet/service';

await service({
  action: 'register',
  name: 'ai.example.worker',
  description: 'The worker of example',
  command: ['/usr/local/bin/worker', '--port', '8080'],
  env: { LOG_LEVEL: 'info' },
  system: false            // a service of this user: no root needed
});

await service({ action: 'status', name: 'ai.example.worker', system: false });  // 'running'
await service({ action: 'logs', name: 'ai.example.worker', system: false, lines: 20 });
await service({ action: 'stop', name: 'ai.example.worker', system: false });
await service({ action: 'unregister', name: 'ai.example.worker', system: false });
```

## Actions

| Action | Does | Returns |
| --- | --- | --- |
| `register` | writes the service's definition and, with `autoStart`, starts it now and at boot or login | `{ name, platform, system, registered: true, status, configPath, environmentPath?, logs? }` |
| `unregister` | stops it and removes its definition; what it wrote to its logs is kept | `{ name, platform, system, unregistered: true, configPath, logs }` |
| `start` | starts it | `{ name, platform, system, status }` |
| `stop` | stops it, and it stays stopped | `{ name, platform, system, status }` |
| `enable` | lets it start at boot or login | `{ name, platform, system, enabled: true }` |
| `status` | | `'running'`, `'stopped'`, `'failed'`, or `'unknown'` (not registered) |
| `health` | | `{ healthy, status, pid, lastExitCode, timestamp, logs? }` |
| `inspect` | | `{ name, platform, configType, configPath, configContent, serviceLevel, registeredBy, timestamp }` |
| `logs` | | the last `lines` lines the service wrote (default 50), as text |

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | | letters, digits, `.`, `_`, `-`, starting with a letter or a digit, not ending with `.`, not a Windows device name (`CON`, `NUL`, ...); reverse DNS on macOS (`ai.example.worker`) |
| `description` | | register: one line |
| `command` | | register: the program and its arguments. A program that is not a path is found on the PATH when it is registered. Each argument reaches it as written: there is no shell. On Windows the program is an `.exe` or `.com`. |
| `env` | `{}` | environment variables, readable by the service's account only. A system service keeps them in a file of their own, not in its definition: `launchctl print` and `systemctl show` show a definition's variables to any user. |
| `wdir` | | working directory |
| `user` | | the account a system service runs as (Windows: `LocalSystem`, `LocalService`, `NetworkService`) |
| `system` | `true` | a system service (root, or an administrator) or a service of the user (`false`, no root; not on Windows) |
| `autoStart` | `true` | start it now, and at boot (system) or login (user) |
| `restartOnFailure` | `true` | start it again whenever it ends; `false`: never |
| `restart` | | `always`, `on-failure` (only when it ends with an error), `never`. Says more than `restartOnFailure`, and wins over it. |
| `replace` | `false` | register: replace a service of the same name instead of refusing. If the new one fails, the old one is put back. |
| `force` | `false` | act on a service this node did not register (`unregister`, `start`, `stop`, `enable`, `replace`) |
| `lines` | `50` | logs: how many lines |

## Where things are

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| system service | `/Library/LaunchDaemons/<name>.plist` | `/etc/systemd/system/<name>.service` | `%ProgramFiles%\fnet-service\<name>\` |
| service of the user | `~/Library/LaunchAgents/<name>.plist` | `~/.config/systemd/user/<name>.service` | not supported |
| variables | in the plist of a service of the user (0600); `/Library/Application Support/fnet-service/<name>/environment` for a system service | `/etc/fnet-service/<name>/environment` or `~/.config/fnet-service/<name>/environment` (`EnvironmentFile=`) | in `service.json` |
| logs | `/Library/Logs/fnet-service/<name>/` or `~/Library/Logs/fnet-service/<name>/` (readable by the account) | the journal (`journalctl -u <name>`) | `...\<name>\logs\` |

On Windows a small service host is compiled for each service when it is registered, by the C#
compiler of the .NET Framework that Windows carries: a plain program cannot answer the service
control manager. Its folder is in Program Files, where a user can make nothing, and it is open
to SYSTEM, the Administrators and the service's account only.

## Errors

Every error is a `ServiceError` with a `code`, and its message says what to do:

| `code` | When |
| --- | --- |
| `SERVICE_INVALID` | the configuration (a name, a command, an option); every problem is listed at once, before anything is touched |
| `SERVICE_NEEDS_ROOT` | the action changes a system service and the process is not root (not an administrator on Windows). Nothing asks for a password. |
| `SERVICE_EXISTS` | register: a service of that name is there |
| `SERVICE_NOT_FOUND` | the service is not registered |
| `SERVICE_FOREIGN` | the service was not registered by this node (one of the system, of a package, of another tool), and the call would change it; `force: true` says it may |
| `SERVICE_COMMAND_FAILED` | launchctl, systemctl or sc refused; `details` has the command, its exit code and its output |
| `SERVICE_UNSUPPORTED` | the platform, or a service of the user on Windows |

```js
import service, { ErrorCode } from '@fnet/service';

try {
  await service({ action: 'start', name: 'ai.example.worker' });
} catch (error) {
  if (error.code === ErrorCode.NEEDS_ROOT) { /* run it with sudo, or use system: false */ }
}
```

## Good to know

- **Stop means stop.** On macOS a stopped service is unloaded: `launchctl stop` alone would be
  undone by launchd, which starts a kept-alive job again.
- **A service of the user on Linux** runs while the user is logged in, or always with
  lingering on (`sudo loginctl enable-linger <user>`).
- **macOS announces a new service** ("… can run in the background") by the name of its
  program. A system service with `env` starts through `/bin/dash`, so it is announced and listed
  in Login Items as "dash".
- **macOS privacy.** A service whose program or files are in `~/Desktop`, `~/Documents` or
  `~/Downloads` waits on a permission prompt, and looks `running` meanwhile. Keep what a
  service runs elsewhere (`~/.fnet/bin`, `/usr/local`, `/opt`).
- **sudo and a service of the user.** Under sudo, a service of the user would belong to root,
  so it is refused. Register it as the user.
- **Only its own services.** A name that is a service of the system or of another tool (`sshd`,
  a vendor's daemon) is left alone unless the call says `force: true`. Services registered by
  0.1.x are recognised as its own.

## From a flow, the terminal, an assistant

A flow calls it as a step:

```yaml
- status:
    call: npm:@fnet/service
    args:
      action: status
      name: ai.example.worker
      system: false
    result: status
```

`fnode build --ftag dev` in this repository builds its command line program
(`fnode cli --action status --name ai.example.worker --no-system`) and its MCP server
(`fnode cli --cli-mode mcp`, one tool: `service`).

## Tests

```bash
frun test          # unit tests, then a real lifecycle of a service of this user
sudo frun test-system
```

The same lifecycle runs in CI on macOS, Ubuntu and Windows, as root and as a user.
