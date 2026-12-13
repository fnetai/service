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
  - "Are the environment variables of a service secret?"
  - "Why does @fnet/service refuse to stop a service it did not register?"

  # Noun/keyword phrases
  - "@fnet/service"
  - "fservice register"
  - "launchd LaunchAgent LaunchDaemon"
  - "systemd user service linger"
  - "Windows service host csc"
  - "restartOnFailure restart always on-failure never"
  - "autoStart"
  - "SERVICE_NEEDS_ROOT SERVICE_EXISTS SERVICE_NOT_FOUND SERVICE_INVALID SERVICE_FOREIGN"
  - "force: true"
  - "EnvironmentFile"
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
  - "was not registered by @fnet/service, so unregister leaves it alone"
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
| `name` | | `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. For register also: not ending with `.` (Windows drops it: `foo.` would be `foo`'s folder), not a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`9`, `LPT0`–`9`, with or without an extension; a service 0.1.x registered under such a name can still be managed): it is a file name, a launchd label, a systemd unit and a Windows service at once. Reverse DNS on macOS (`ai.example.worker`). |
| `description` | | register: one line |
| `command` | | register: `[program, ...arguments]`. A program that is not a path is looked for on the PATH when it is registered and written as an absolute path (launchd and systemd search a short fixed PATH of their own). Numbers and booleans are taken as text. On Windows the program is an `.exe` or `.com` (read as Windows reads a name: `run.bat.` is `run.bat`). |
| `env` | `{}` | variables; names `^[A-Za-z_][A-Za-z0-9_]*$`. Kept in a file readable by the service's account only, not in the definition (see "Variables"). |
| `wdir` | | an existing directory |
| `user` | | a system service runs as this account. macOS, Linux: a user of the system. Windows: `LocalSystem` (default), `LocalService`, `NetworkService`. Another Windows account would need its password, which the node does not take. |
| `system` | `true` | a system service, or a service of the user (`false`) |
| `autoStart` | `true` | start it now, and at boot (system) or login (user) |
| `restartOnFailure` | `true` | 0.1.x's option, with its meaning: `true` starts it again whenever it ends, `false` never |
| `restart` | | `always`, `on-failure`, `never`; wins over `restartOnFailure` |
| `replace` | `false` | register: replace a service of the same name; if the new one fails, the old one is put back as it was |
| `force` | `false` | let `unregister`, `start`, `stop`, `enable` and `replace` act on a service this node did not register |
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
| `inspect` | `{ name, platform, configType, configPath, configContent, serviceLevel, registeredBy, timestamp }`; `registeredBy` is `'@fnet/service'`, `'@fnet/service 0.1.x'` or `null` (not this node's). macOS also gives `loaded`; Windows `serviceManager` (what `sc qc` says). `configContent` is `null` when the caller may not read the file. |
| `logs` | text: the last lines of stderr and stdout (macOS, Windows: the log files; Linux: the journal) |
| `register` | `{ name, platform, system, registered: true, status, configPath, environmentPath?, logs? }` |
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

## Only its own services

`unregister`, `start`, `stop`, `enable` and `replace` act only on a service this node registered.
`status`, `health`, `inspect` and `logs` read any. A service is this node's when:

| | it carries | or it has the shape 0.1.x wrote |
| --- | --- | --- |
| macOS | `<!-- Written by @fnet/service` in the plist | a plist that begins with a line break and an indented XML declaration |
| Linux | `# Written by @fnet/service` as the first line of the unit | exactly 0.1.x's lines: `[Unit]`, `Description=`, `After=network.target`, `[Service]`, `ExecStart=`, `Restart=always|no`, optional `User=`, `WorkingDirectory=`, `Environment=`, `[Install]`, `WantedBy=` |
| Windows | a binPath that runs `fnet-service-host.exe` in its folder | a binPath ending with `<name>-wrapper.cmd` |

Anything else (a service of the system such as `sshd`, a package's unit, a vendor's daemon, a
symbolic link) throws `SERVICE_FOREIGN`, unless the call says `force: true`. An MCP client may be
let to "stop" more easily than to "register"; this keeps a stop to what the node made.

## Variables

`launchctl print system/<name>` shows a daemon's environment, and `systemctl show -p Environment`
a unit's, to any user of the machine. So:

- **macOS, a service of the user:** the variables are in the plist, which is then 0600, and the
  program runs directly. The user's domain (`gui/<uid>`) is the user's and root's. macOS's Login
  Items and its "can run in the background" notification then name the program itself.
- **macOS, a system service:** the variables are not in the plist. They are in a file
  `environment` (`KEY='value'` lines, single-quoted for the shell), 0600, owned by the account
  the service runs as, in `/Library/Application Support/fnet-service/<name>/`. The plist runs
  `/bin/dash -c 'set -a && . "$1" && set +a && shift && exec "$@"' fnet-service <file> <program> <args...>`.
  The shell reads the file, then becomes the program: the same process, with the program's pid.
  macOS's Login Items then show such a daemon as "dash".
  It is dash because macOS's `/bin/sh` is bash, which keeps `UID`, `EUID`, `PPID`,
  `SHELLOPTS`, `BASHOPTS` and `BASH_VERSINFO` read-only: a file that set one would stop before
  the program started. On a Mac without `/bin/dash`, `/bin/sh` is used and those names are
  refused.
- **Linux:** `/etc/fnet-service/<name>/environment` or
  `$XDG_CONFIG_HOME/fnet-service/<name>/environment` (`KEY="value"`, with `\`, `"`, `$` and a
  backquote escaped), 0600, named by `EnvironmentFile=`. systemd reads it itself before the
  program runs.
- **Windows:** in `service.json`, in a folder open to SYSTEM, the Administrators and the
  service's account only.

`register` gives `environmentPath`. A running program's environment can still be read by root
and by its own account (`/proc/<pid>/environ`, `ps eww`), as for any process.

## How each platform does it, and why

### macOS: launchd

| Action | Does |
| --- | --- |
| register | refuses a plist that differs only by case; makes the log files (0600, owned by the account) and the variables file; writes the plist, `plutil -lint`; `autoStart`: enable when disabled, `launchctl bootstrap`; without: `launchctl disable`, not loaded |
| start | enable when disabled, `bootstrap` when not loaded, `kickstart` when not running |
| stop | `launchctl bootout`; a service that does not start by itself is disabled again |
| status | `launchctl print <domain>/<name>`: 113 when not loaded; `state`, `pid`, `last exit code` |
| unregister | `bootout`, remove the plist; the logs stay |
| logs | the `StandardErrorPath` and `StandardOutPath` files of the plist of the level asked, read without following a link |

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
- **Log files are made before launchd opens them**, owned by the account and readable by it
  only, in a folder that belongs to whoever registered (root for a daemon): the account cannot
  put a link where a log goes.
- `last exit code` is read as its leading number (`78: EX_CONFIG` is 78).

### Linux: systemd

| Action | Does |
| --- | --- |
| register | refuses a name systemd already has a unit for (one of a package); writes the variables file and the unit, `daemon-reload`, checks `LoadState=loaded`; `autoStart`: `enable --now` |
| start, stop, enable | `systemctl start`, `stop`, `enable` |
| status | `systemctl show`: `LoadState`, `ActiveState`, `SubState`, `MainPID`, `ExecMainStatus`, `Result`. `activating` + `auto-restart` is failed after a failure, running after a clean end (`restart: always`). |
| unregister | `disable --now`, remove the unit, `daemon-reload`, `reset-failed` |
| logs | `journalctl [--user] -u <name>.service` |

- **`ExecStart` is quoted by systemd's rules**, not a shell's: each word in `"..."` with `\` and `"`
  escaped, `$` as `$$` (a variable otherwise), `%` as `%%` (a specifier otherwise).
- systemctl, journalctl and id are run from `/usr/bin`, `/bin`, `/usr/sbin` or `/sbin`, not found
  on the PATH.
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
- puts itself in a job that ends everything in it when the host ends, even when the host is
  killed, so nothing it starts outlives it;
- gives each run of the program a job of its own, ended on stop and before a restart, so a
  program and what it started end together;
- appends its stdout and stderr to the log files;
- applies the restart policy: after 2 s for `always`; for `on-failure` only after a non-zero
  exit; for `never` the service stops, carrying the program's exit code, so the status reads
  `failed` when that code is not 0.

`sc failure` starts the host again if the host itself ends.

- **Files:** `%ProgramFiles%\fnet-service\<name>\` holds `fnet-service-host.exe`,
  `service.json` (with the environment) and `logs\`.
  - The folder is in Program Files, where a user can make nothing, so nothing can be put there
    before a service is registered. (`%ProgramData%`, which 0.2.0's first draft used, lets any
    user make a folder and own it.)
  - The service's folder is open to SYSTEM and the Administrators, and readable by the
    service's account. It is locked before `service.json` is written.
  - The host is built as `fnet-service-host.exe.new` first, so a missing compiler leaves a
    service that is there as it was.
  - **A replace changes the service in place** (`sc config`), and does not delete it and create
    it again. A deleted service stays "marked for deletion" while any handle to it is open
    (services.msc, a host that has not ended yet). Neither a new service nor the old one could
    then be made under its name. If the change fails, the old files (kept as `.previous`) and
    the old `binPath`, start type and account are put back.
  - A service that is there but whose configuration `sc qc` cannot read is taken as not this
    node's.
- **Arguments** are quoted by the rules of `CommandLineToArgvW`.
- **Only an `.exe` or `.com` program:** Windows runs a `.bat` or `.cmd` through cmd.exe, which
  reads `&` and `|` in its arguments. Name the `.exe`, or run `cmd.exe` yourself.
- **Status** comes from `sc queryex`: `STATE`, `WIN32_EXIT_CODE`, `SERVICE_EXIT_CODE`, `PID`.
- **sc's errors** are read from its own line (`[SC] OpenService FAILED 1060:`, in the words of
  the system's language: the number before the colon), not from its exit code. On
  windows-latest the exit code arrived cut to its low byte (1060, "does not exist", as 36). An
  error also matches when only its low byte is there.
- **An administrator** is a process whose token has the high integrity level, read from
  `whoami /groups`. `net session` would need the Server service.

## Where things are

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| system | `/Library/LaunchDaemons/<name>.plist` | `/etc/systemd/system/<name>.service` | `%ProgramFiles%\fnet-service\<name>\` |
| of the user | `~/Library/LaunchAgents/<name>.plist` | `$XDG_CONFIG_HOME/systemd/user/<name>.service` (`~/.config/...`) | |
| variables | in the plist (of the user, 0600); `/Library/Application Support/fnet-service/<name>/environment` (system) | `/etc/fnet-service/<name>/environment`, `$XDG_CONFIG_HOME/fnet-service/<name>/environment` | `service.json` |
| logs | `/Library/Logs/fnet-service/<name>/` or `~/Library/Logs/fnet-service/<name>/` (`stdout.log`, `stderr.log`, 0600, the account's) | the journal | `...\<name>\logs\` (`stdout.log`, `stderr.log`, `host.log`), readable by administrators |

The logs are kept when a service is unregistered: what a program wrote is the user's.

## Errors

A `ServiceError`, with `code` (`ErrorCode` is exported) and a message that says what to do:

| `code` | When |
| --- | --- |
| `SERVICE_INVALID` | the configuration; `details.errors` lists each problem |
| `SERVICE_NEEDS_ROOT` | changing a system service without root (an administrator on Windows) |
| `SERVICE_EXISTS` | register: that name is registered, or (Linux) systemd has a unit of that name; `replace: true` replaces a registered one |
| `SERVICE_NOT_FOUND` | the service is not registered |
| `SERVICE_FOREIGN` | the service was not registered by this node and the call would change it; `force: true` |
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
- **Variables in an owner-only file**, never in a definition that `launchctl print` or
  `systemctl show` shows to everyone.
- **Only its own services** are changed, unless `force: true`. On macOS a job loaded under the
  name without a plist at the node's place (a vendor's agent in `/Library/LaunchAgents`) is not
  its own either.
- **Everything that can be checked is checked before an old service is touched** by a replace
  (the account, the program, ownership). A failed replace restores the old files with their
  modes, and their enabled or disabled state.
- **Files are written and read without being led elsewhere.** A temporary file is made with
  O_EXCL and its mode set before anything is in it, then renamed into place. Files are read
  with O_NOFOLLOW.
- **Windows** files are in Program Files and open to SYSTEM and the Administrators only. 0.1.x
  wrote its script in the registering user's `%TEMP%`, where that user could change what the
  service ran.
- **No overwriting** of a service, or (Linux) of a unit that is not this node's, without
  `replace`, and a failed replace puts the old one back.

An independent review of the first draft (security and correctness) found, among others, the
`%ProgramData%` folder that a user could make first, the variables shown by
`launchctl print`/`systemctl show`, and actions that reached services of the system. All are
fixed as above.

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
| a macOS notification "… can run in the background" at each register | macOS (Ventura and later) announces every new LaunchAgent and LaunchDaemon, by the name of its program, or of its signer | nothing to do; a system service with variables is announced as "dash" (see Variables) |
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
2. stdout and stderr are in the logs; health and inspect; the variables are not in the plist or
   unit, and their file is 0600;
3. a second register is refused; stop, and it stays stopped for 12 s; start; unregister, and
   the status is `unknown`;
4. `autoStart: false` does not run until `start`, and stops on `stop`;
5. `on-failure` starts a failing program again and does not start one that exits 0;
6. `replace: true` registers it again with the new command;
7. a service of the test's name written by hand (as another tool would) is refused with
   `SERVICE_FOREIGN`, and `inspect` says it is not this node's;
8. bad names (a slash, a space, `NUL`, a trailing dot), a missing program and a line break are
   refused; unregistering what is not there is `SERVICE_NOT_FOUND`.

It passed on macOS 27 (this Mac, a service of the user) and in CI on macos-latest (user and
root), ubuntu-latest (user with lingering, and root) and windows-latest (administrator).
