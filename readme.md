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
| `register` | writes the service's definition and, with `autoStart`, starts it now and at boot or login | `{ name, platform, system, registered: true, status, configPath, logs? }` |
| `unregister` | stops it and removes its definition; what it wrote to its logs is kept | `{ name, platform, system, unregistered: true, configPath, logs }` |
| `start` | starts it | `{ name, platform, system, status }` |
| `stop` | stops it, and it stays stopped | `{ name, platform, system, status }` |
| `enable` | lets it start at boot or login | `{ name, platform, system, enabled: true }` |
| `status` | | `'running'`, `'stopped'`, `'failed'`, or `'unknown'` (not registered) |
| `health` | | `{ healthy, status, pid, lastExitCode, timestamp, logs? }` |
| `inspect` | | `{ name, platform, configType, configPath, configContent, serviceLevel, timestamp }` |
| `logs` | | the last `lines` lines the service wrote (default 50), as text |

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | | letters, digits, `.`, `_`, `-`, starting with a letter or a digit; reverse DNS on macOS (`ai.example.worker`) |
| `description` | | register: one line |
| `command` | | register: the program and its arguments. A program that is not a path is found on the PATH when it is registered. Each argument reaches it as written: there is no shell. |
| `env` | `{}` | environment variables. A definition that holds them is readable by its owner only. |
| `wdir` | | working directory |
| `user` | | the account a system service runs as (Windows: `LocalSystem`, `LocalService`, `NetworkService`) |
| `system` | `true` | a system service (root, or an administrator) or a service of the user (`false`, no root; not on Windows) |
| `autoStart` | `true` | start it now, and at boot (system) or login (user) |
| `restartOnFailure` | `true` | start it again whenever it ends; `false`: never |
| `restart` | | `always`, `on-failure` (only when it ends with an error), `never`. Says more than `restartOnFailure`, and wins over it. |
| `replace` | `false` | register: replace a service of the same name instead of refusing |
| `lines` | `50` | logs: how many lines |

## Where things are

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| system service | `/Library/LaunchDaemons/<name>.plist` | `/etc/systemd/system/<name>.service` | `%ProgramData%\fnet-service\<name>\` |
| service of the user | `~/Library/LaunchAgents/<name>.plist` | `~/.config/systemd/user/<name>.service` | not supported |
| logs | `/Library/Logs/fnet-service/<name>/` or `~/Library/Logs/fnet-service/<name>/` | the journal (`journalctl -u <name>`) | `%ProgramData%\fnet-service\<name>\logs\` |

On Windows a small service host is compiled for each service when it is registered, by the C#
compiler of the .NET Framework that Windows carries: a plain program cannot answer the service
control manager. Its folder belongs to the Administrators, and only SYSTEM and the
Administrators may change it.

## Errors

Every error is a `ServiceError` with a `code`, and its message says what to do:

| `code` | When |
| --- | --- |
| `SERVICE_INVALID` | the configuration (a name, a command, an option); every problem is listed at once, before anything is touched |
| `SERVICE_NEEDS_ROOT` | the action changes a system service and the process is not root (not an administrator on Windows). Nothing asks for a password. |
| `SERVICE_EXISTS` | register: a service of that name is there |
| `SERVICE_NOT_FOUND` | the service is not registered |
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
- **macOS privacy.** A service whose program or files are in `~/Desktop`, `~/Documents` or
  `~/Downloads` waits on a permission prompt, and looks `running` meanwhile. Keep what a
  service runs elsewhere (`~/.fnet/bin`, `/usr/local`, `/opt`).
- **sudo and a service of the user.** Under sudo, a service of the user would belong to root,
  so it is refused. Register it as the user.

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
