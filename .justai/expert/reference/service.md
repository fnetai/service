---
tags:
  - service
  - flownet
  - node
  - launchd
  - systemd
  - windows
  - fservice
  - reference

summary: |
  The reference for `@fnet/service`: the Flownet node that runs a program as a service the
  operating system keeps running, on macOS (launchd), Linux (systemd) and Windows. It covers
  what the node is for, the configuration, each action and what it returns, how each platform
  does it and why, where the files and logs are, the errors, what keeps it safe, calling it from
  code, a flow, the terminal and an MCP client, what changed from 0.1.x, and symptoms.

queries:
  # Questions
  - "How do I run a program as a service with Flownet?"
  - "What is @fnet/service?"
  - "How do I register a background service on macOS, Linux and Windows from JavaScript?"
  - "How do I keep a local AI model server running in the background?"
  - "How do I make a program start at login on macOS?"
  - "How do I make a program start at boot on Linux?"
  - "What is the difference between a system service and a service of the user?"
  - "Does @fnet/service need sudo?"
  - "Why does launchctl stop not stop my service?"
  - "How do I stop a launchd service so it stays stopped?"
  - "How do I restart a service only when it fails?"
  - "Where are the logs of a service registered with @fnet/service?"
  - "Where is the plist or the unit file of a service?"
  - "How does @fnet/service run a program as a Windows service?"
  - "Why did my Windows service fail with error 1053?"
  - "How do I call @fnet/service from a flow?"
  - "Can an assistant manage services through MCP?"
  - "Which errors does @fnet/service throw?"
  - "What changed in @fnet/service 0.2.0?"
  - "Why does my macOS service hang and show running?"
  - "Why can a service of the user not be registered with sudo?"
  - "Why does systemctl --user fail with Failed to connect to bus?"

  # Noun/keyword phrases
  - "@fnet/service"
  - "fservice register"
  - "launchd LaunchAgent LaunchDaemon"
  - "systemd user service linger"
  - "Windows service host csc"
  - "restartOnFailure restart always on-failure never"
  - "autoStart"
  - "SERVICE_NEEDS_ROOT SERVICE_EXISTS SERVICE_NOT_FOUND SERVICE_INVALID"
  - "launchctl bootstrap bootout kickstart print"
  - "systemctl show ActiveState"
  - "sc create sc queryex"

  # Imperative/task forms
  - "Register a program as a service"
  - "Run a worker in the background"
  - "Stop a service and keep it stopped"
  - "Read the logs of a service"
  - "Register a service of the user without root"
  - "Remove a service"

  # Symptoms
  - "launchctl stop and the service comes back"
  - "Service is disabled"
  - "error 1053 the service did not respond"
  - "Failed to connect to bus"
  - "Configuration validation failed"
  - "is a system service, and register needs root"
  - "it would belong to root. Run it as the user, without sudo"
  - "bun would like to access files in your Desktop folder"
---

# `@fnet/service`

## What it is for

A program that should always be there (a server, a worker, a local model, an MCP server) is
started by the operating system, not by a person: at boot or at login, again when it ends,
stopped and removed when asked. Every system does this its own way: launchd plists, systemd
units, Windows services. `@fnet/service` is one function over all three, with one
configuration.

It is the last link of what Flownet gives a program: `fnet build` (or `fnode build`) builds it,
`fbin install` puts the executable in `~/.fnet/bin`, `fservice register` makes it a service.
`fservice` of the Flownet CLI calls this node for every action.

## The call

```js
import service from '@fnet/service';

const result = await service({ action, name, ...options });
```

| Key | Default | |
| --- | --- | --- |
| `action` | | `register`, `unregister`, `start`, `stop`, `enable`, `status`, `health`, `inspect`, `logs` |
| `name` | | `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`: it is a file name, a launchd label, a systemd unit and a Windows service at once. Reverse DNS on macOS (`ai.example.worker`). |
| `description` | | register: one line |
| `command` | | register: `[program, ...arguments]`. A program that is not a path is looked for on the PATH when it is registered and written as an absolute path (launchd and systemd search a short fixed PATH of their own). Numbers and booleans are taken as text. |
| `env` | `{}` | variables; names `^[A-Za-z_][A-Za-z0-9_]*$` |
| `wdir` | | an existing directory |
| `user` | | a system service runs as this account. macOS, Linux: a user of the system. Windows: `LocalSystem` (default), `LocalService`, `NetworkService`. Another Windows account would need its password, which the node does not take. |
| `system` | `true` | a system service, or a service of the user (`false`) |
| `autoStart` | `true` | start it now, and at boot (system) or login (user) |
| `restartOnFailure` | `true` | 0.1.x's option, with its meaning: `true` starts it again whenever it ends, `false` never |
| `restart` | | `always`, `on-failure`, `never`; wins over `restartOnFailure` |
| `replace` | `false` | register: replace a service of the same name |
| `lines` | `50` | logs: 1 to 10000 |

Everything is checked before anything on the system is touched, and every problem is said at
once:

```
Configuration validation failed:
Service name 'a/b' is not allowed: letters, digits, '.', '_' and '-' only, ...
Command array is required
```

## What each action returns

| Action | Returns |
| --- | --- |
| `status` | `'running'`, `'stopped'`, `'failed'`, `'unknown'` (no such service). A plain string, as in 0.1.x: `fservice status` prints it. |
| `health` | `{ healthy, status, pid, lastExitCode, timestamp, logs? }`; `logs` when it is not running |
| `inspect` | `{ name, platform, configType, configPath, configContent, serviceLevel, timestamp }` (macOS also `loaded`; Windows also `serviceManager`, what `sc qc` says). `configContent` is `null` when the file is readable by its owner only and the caller is not. |
| `logs` | text: the last lines of stderr and stdout (macOS, Windows: the log files; Linux: the journal) |
| `register` | `{ name, platform, system, registered: true, status, configPath, logs? }` |
| `unregister` | `{ name, platform, system, unregistered: true, configPath, logs }`; `logs` is the folder that is kept |
| `start`, `stop` | `{ name, platform, system, status }`, after waiting up to a few seconds for the state |
| `enable` | `{ name, platform, system, enabled: true }` |

`failed` means it is not running and ended with an error: a non-zero exit code or a signal.
Under `restart: always` or `on-failure`, a program that keeps failing is `failed` between two
starts.

## System service or service of the user

| | system (`system: true`) | of the user (`system: false`) |
| --- | --- | --- |
| who may change it | root (an administrator on Windows) | the user, and not root |
| runs | at boot, as root or `user` | at login (macOS); while the user's manager runs (Linux: logged in, or lingering on) |
| macOS | LaunchDaemon, domain `system` | LaunchAgent, domain `gui/<uid>` |
| Linux | system manager | `systemctl --user` |
| Windows | a Windows service | not supported (`SERVICE_UNSUPPORTED`) |

**No hidden sudo.** 0.1.x called `sudo` itself, which waits for a password forever without a
terminal (an MCP server, a flow, CI). Now an action that changes a system service, called
without root, throws `SERVICE_NEEDS_ROOT` and says how to run it. Reading (`status`, `health`,
`logs`, `inspect`) needs no root on macOS. On Linux, `systemctl` gets `--no-ask-password`.

**A service of the user under sudo** is refused: the home and the uid would be root's, and the
service would belong to root.

## How each platform does it, and why

### macOS: launchd

| Action | Does |
| --- | --- |
| register | writes the plist (owner-only when it has `env`), `plutil -lint`; `autoStart`: enable when disabled, `launchctl bootstrap`; without: `launchctl disable`, not loaded |
| start | enable when disabled, `bootstrap` when not loaded, `kickstart` when not running |
| stop | `launchctl bootout`; a service that does not start by itself is disabled again |
| status | `launchctl print <domain>/<name>`: 113 when not loaded; `state`, `pid`, `last exit code` |
| unregister | `bootout`, remove the plist; the logs stay |
| logs | the `StandardErrorPath` and `StandardOutPath` files of the plist |

Why, each seen on macOS 27:

- **`launchctl stop` does not stop.** With `KeepAlive`, launchd starts the job again, 10 s later
  (its throttle). `launchctl kill` is the same. Only unloading (`bootout`) stops a kept-alive
  job.
- **A loaded job with `KeepAlive` starts at once**, whatever `RunAtLoad` says, with
  `KeepAlive: true` and with `{ SuccessfulExit: false }` alike. So `autoStart: false` means not
  loaded, and disabled so the next login does not load it.
- **`ProgramArguments` reach the program as they are.** No shell: `two words` is one argument.
  Values are XML-escaped, and nothing else.
- **Restart policies:** `always` is `KeepAlive: true`. `on-failure` is
  `KeepAlive: { SuccessfulExit: false }`: started again after a non-zero exit or a signal, not
  after exit 0. `never` is `KeepAlive: false`.
- Enabling is written only when the job is disabled: launchd keeps an override for every label
  it is told about, and there is no command that removes one.

### Linux: systemd

| Action | Does |
| --- | --- |
| register | refuses a name systemd already has a unit for (one of a package); writes the unit (owner-only with `env`), `daemon-reload`, checks `LoadState=loaded`; `autoStart`: `enable --now` |
| start, stop, enable | `systemctl start`, `stop`, `enable` |
| status | `systemctl show`: `LoadState`, `ActiveState`, `SubState` (`activating` + `auto-restart` is failed), `MainPID`, `ExecMainStatus` |
| unregister | `disable --now`, remove the unit, `daemon-reload`, `reset-failed` |
| logs | `journalctl [--user] -u <name>.service` |

- **`ExecStart` is quoted by systemd's rules**, not a shell's: each word in `"..."` with `\` and `"`
  escaped, `$` as `$$` (a variable otherwise), `%` as `%%` (a specifier otherwise). Each variable
  is a line of its own: `Environment="KEY=value"`.
- **Restart policies:** `always`, `on-failure` and `never` (`Restart=no`), with `RestartSec=2`.
- **The user's manager** is found through `XDG_RUNTIME_DIR`; when it is not set, `/run/user/<uid>`
  is used if it exists.

### Windows: a compiled service host

A Windows service must answer the service control manager. A plain program does not, and
`sc start` fails with error 1053. 0.1.x registered a `.cmd` file, which never started.

So each service runs a small host, compiled at register time from C# source in the package
(`src/win32/host.js`) by `csc.exe` of the .NET Framework 4 that Windows 10, 11 and Server carry.
Nothing is downloaded. The host:

- reads `service.json` beside it;
- starts the program in a job object, so stopping the service ends the program and everything
  it started;
- appends its stdout and stderr to the log files;
- applies the restart policy: after 2 s for `always`; for `on-failure` only after a non-zero
  exit; for `never` the service stops, carrying the program's exit code, so the status reads
  `failed` when that code is not 0.

`sc failure` starts the host again if the host itself ends.

- **Files:** `%ProgramData%\fnet-service\<name>\` holds `fnet-service-host.exe`,
  `service.json` and `logs\`. The folder and its parent belong to the Administrators. SYSTEM
  and the Administrators may change them; Users may read. A folder found where the service's
  goes is removed first, since anyone could have put it there. `service.json` holds the
  environment, so only SYSTEM, the Administrators and the service's account may read it.
- **Arguments** are quoted by the rules of `CommandLineToArgvW`.
- **A `.cmd` or `.bat` program is refused:** arguments cannot be passed to a batch file safely.
  Name the `.exe`, or run `cmd.exe` yourself.
- **Status** comes from `sc queryex`: 1060 when not there; `STATE`, `WIN32_EXIT_CODE`,
  `SERVICE_EXIT_CODE`, `PID`.

## Where things are

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| system | `/Library/LaunchDaemons/<name>.plist` | `/etc/systemd/system/<name>.service` | `%ProgramData%\fnet-service\<name>\` |
| of the user | `~/Library/LaunchAgents/<name>.plist` | `$XDG_CONFIG_HOME/systemd/user/<name>.service` (`~/.config/...`) | |
| logs | `/Library/Logs/fnet-service/<name>/` or `~/Library/Logs/fnet-service/<name>/` (`stdout.log`, `stderr.log`) | the journal | `...\<name>\logs\` (`stdout.log`, `stderr.log`, `host.log`) |

The logs are kept when a service is unregistered: what a program wrote is the user's.

## Errors

A `ServiceError`, with `code` (`ErrorCode` is exported) and a message that says what to do:

| `code` | When |
| --- | --- |
| `SERVICE_INVALID` | the configuration; `details.errors` lists each problem |
| `SERVICE_NEEDS_ROOT` | changing a system service without root (an administrator on Windows) |
| `SERVICE_EXISTS` | register: that name is registered, or (Linux) systemd has a unit of that name; `replace: true` replaces a registered one |
| `SERVICE_NOT_FOUND` | the service is not registered |
| `SERVICE_COMMAND_FAILED` | the service manager refused; `details`: `command`, `exitCode`, `stdout`, `stderr` |
| `SERVICE_UNSUPPORTED` | the platform; a service of the user on Windows; no `csc.exe` |

Nothing is printed: 0.1.x printed every error and threw it too, and printed progress lines that
broke a program whose stdout is a protocol (an MCP server on stdio).

## What keeps it safe

- **No shell.** Every command runs with `execFile` and an argument array. A name, a path or an
  argument is one argument, whatever it holds. 0.1.x built shell strings, and a name could
  carry a command.
- **A checked name.** No `/`, no `..`, no spaces: a name cannot point outside its folder.
- **No control characters.** A line break would start a new line of a unit file or a script.
- **Owner-only files with `env`.** A variable is often a key.
- **Windows** files can only be changed by SYSTEM and the Administrators. 0.1.x wrote its script
  in the registering user's `%TEMP%`, where that user could change what the service ran.
- **No overwriting** of a service, or (Linux) of a unit that is not this node's, without
  `replace`.

## From a flow, the terminal, an MCP client

A flow:

```yaml
- status:
    call: npm:@fnet/service
    args:
      action: status
      name: ai.example.worker
      system: false
    result: status
```

The program and MCP server are built for development only (`t::dev::cli` in `fnode.yml`): a
package that can register services is a library first, and installs no program.

```bash
fnode build --ftag dev
fnode cli --action status --name ai.example.worker --no-system
fnode cli --cli-mode mcp         # one tool, service, with the input schema of fnet/input.yaml
```

A boolean flag is written `--no-system`; `--system false` is read as the text "false" and
refused by the schema (a limit of the CLI's flag parsing, not of this node).

## What changed from 0.1.x

The call, the action names, the defaults and `status` returning a string are the same.
`fservice` works unchanged.

| 0.1.x | 0.2.0 |
| --- | --- |
| macOS `stop` was undone by KeepAlive | `stop` unloads, and it stays stopped |
| macOS plist: shell-escaped arguments (`two\ words`), an `&` made it unreadable | XML-escaped, arguments as written |
| macOS `autoStart: false` started anyway | not loaded |
| Linux `status` of a stopped or failed service: `unknown` | `stopped`, `failed` |
| Linux `logs` read the user journal for every service | the right journal |
| Linux re-register overwrote silently | `SERVICE_EXISTS`, or `replace: true` |
| Windows: a `.cmd` that never started, in `%TEMP%` | a compiled host in a locked folder |
| `logs` missing on Windows (`TypeError`) | log files |
| called `sudo` | `SERVICE_NEEDS_ROOT` |
| printed progress and errors | prints nothing; `ServiceError` with a code |
| register returned a command's output (often empty) | an object |
| `package.json` named a CommonJS file that was not in the package | ES module only, as published; types (`dts`) |

A plist written by 0.1.x is read as it is: its status, health and inspect work. Its logs come
from the unified log of its program, because it names no log files. Register it again to get
log files.

## Symptoms

| You see | Because | Do |
| --- | --- | --- |
| a macOS prompt "… would like to access files in your Desktop folder", and the service `running` but doing nothing | its program or files are under `~/Desktop`, `~/Documents` or `~/Downloads`, which macOS guards | keep what a service runs elsewhere (`~/.fnet/bin`, `/usr/local`, `/opt`) |
| `SERVICE_NEEDS_ROOT` | a system service, without root | `sudo`, or `system: false` |
| `… it would belong to root. Run it as the user, without sudo` | `system: false` under sudo | run as the user |
| `The systemd manager of this user cannot be reached` | no session bus: SSH, a job | log in, or `sudo loginctl enable-linger <user>`, or `system: true` |
| a service of the user on Linux stops at logout | its manager ends with the session | lingering on |
| `SERVICE_EXISTS` on Linux with a name you never registered | a package has a unit of that name | another name |
| a Windows `SERVICE_UNSUPPORTED` about csc.exe | no .NET Framework 4 | install it (Windows features) |
| `failed`, and the logs show it starting again and again | it keeps exiting with an error under `always`/`on-failure` | read `logs`; `restart: never` to see the first failure |

## What it was tried with

`tests/lifecycle.mjs` runs on each platform:

1. register with arguments and variables that a shell, XML or systemd would break; it runs;
   every argument, variable and the working directory arrive as written;
2. stdout and stderr are in the logs; health and inspect; the file is owner-only;
3. a second register is refused; stop, and it stays stopped for 12 s; start; unregister, and
   the status is `unknown`;
4. `autoStart: false` does not run until `start`, and stops on `stop`;
5. `on-failure` starts a failing program again and does not start one that exits 0;
6. bad names, a missing program and a line break are refused; unregistering what is not there
   is `SERVICE_NOT_FOUND`.

It passed on macOS 27 (this Mac, a service of the user) and in CI on macos-latest (user and
root), ubuntu-latest (user with lingering, and root) and windows-latest (administrator).
