// What the node writes, checked on any platform: the plist of launchd, the unit of systemd, and
// the checks made before anything is touched.
//
//   bun test tests/unit

import { describe, expect, test } from 'bun:test';
import { renderPlist } from '../../src/darwin/plist.js';
import { renderUnit, execWord, environmentAssignment, renderEnvironmentFile } from '../../src/linux/unit.js';
import { shellQuote } from '../../src/core/files.js';
import { readConfig, NAME, nameProblem } from '../../src/core/config.js';
import { quoteArgument } from '../../src/win32.js';

const job = (extra = {}) => ({
  label: 'ai.example.worker',
  programArguments: ['/usr/bin/env', 'two words', 'a&b<c>"d"', "it's"],
  runAtLoad: true,
  restart: 'always',
  stdoutPath: '/tmp/out.log',
  stderrPath: '/tmp/err.log',
  ...extra
});

describe('plist', () => {
  test('starts with the XML declaration', () => {
    expect(renderPlist(job()).startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
  });

  test('every argument is one <string>, XML-escaped and not shell-escaped', () => {
    const plist = renderPlist(job());
    expect(plist).toContain('<string>two words</string>');
    expect(plist).toContain('<string>a&amp;b&lt;c&gt;&quot;d&quot;</string>');
    expect(plist).toContain('<string>it&apos;s</string>');
    expect(plist).not.toContain('two\\ words');
  });

  test('restart policies', () => {
    expect(renderPlist(job({ restart: 'always' }))).toMatch(/<key>KeepAlive<\/key>\n\t<true\/>/);
    expect(renderPlist(job({ restart: 'never' }))).toMatch(/<key>KeepAlive<\/key>\n\t<false\/>/);
    expect(renderPlist(job({ restart: 'on-failure' }))).toMatch(/<key>SuccessfulExit<\/key>\n\t\t<false\/>/);
  });

  test('environment, working directory and user', () => {
    const plist = renderPlist(job({ environment: { A: 'x<y & "z"' }, workingDirectory: '/srv/a b', userName: 'worker' }));
    expect(plist).toContain('<key>A</key>\n\t\t<string>x&lt;y &amp; &quot;z&quot;</string>');
    expect(plist).toContain('<key>WorkingDirectory</key>\n\t<string>/srv/a b</string>');
    expect(plist).toContain('<key>UserName</key>\n\t<string>worker</string>');
  });

  test('the description stays a comment, whatever it holds', () => {
    const plist = renderPlist(job({ description: 'a -- b --> c' }));
    expect(plist).toContain('<!-- Written by @fnet/service. a - - b - -&gt; c -->');
  });
});

describe('unit', () => {
  test('ExecStart words are quoted by systemd rules', () => {
    expect(execWord('two words')).toBe('"two words"');
    expect(execWord('say "hi"')).toBe('"say \\"hi\\""');
    expect(execWord('$HOME')).toBe('"$$HOME"');
    expect(execWord('100%')).toBe('"100%%"');
    expect(execWord('back\\slash')).toBe('"back\\\\slash"');
  });

  test('one Environment= line for each variable', () => {
    const unit = renderUnit({
      description: 'Worker at 100%',
      command: ['/usr/bin/env', 'a b'],
      restart: 'on-failure',
      system: true,
      user: 'worker',
      workingDirectory: '/srv/w%',
      environment: { A: 'one two', B: 'say "x" 5%' }
    });
    expect(unit).toContain('Description=Worker at 100%%');
    expect(unit).toContain('ExecStart="/usr/bin/env" "a b"');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=2');
    expect(unit).toContain('User=worker');
    expect(unit).toContain('WorkingDirectory=/srv/w%%');
    expect(unit).toContain('Environment="A=one two"');
    expect(unit).toContain(`Environment=${environmentAssignment('B', 'say "x" 5%')}`);
    expect(environmentAssignment('B', 'say "x" 5%')).toBe('"B=say \\"x\\" 5%%"');
    expect(unit).toContain('WantedBy=multi-user.target');
  });

  test('variables go to an EnvironmentFile, not into the unit', () => {
    const unit = renderUnit({ description: 'w', command: ['/bin/true'], restart: 'always', system: true, environmentFile: '/etc/fnet-service/w/environment' });
    expect(unit).toContain('EnvironmentFile=/etc/fnet-service/w/environment');
    expect(unit).not.toContain('Environment="');
    expect(renderEnvironmentFile({ A: 'say "hi" $HOME `x` \\ 5%', B: "it's" })).toBe('A="say \\"hi\\" \\$HOME \\`x\\` \\\\ 5%"\nB="it\'s"\n');
  });

  test('a user unit has no User= and is wanted by default.target', () => {
    const unit = renderUnit({ description: 'w', command: ['/bin/true'], restart: 'never', system: false, user: 'worker' });
    expect(unit).not.toContain('User=');
    expect(unit).toContain('Restart=no');
    expect(unit).not.toContain('RestartSec');
    expect(unit).toContain('WantedBy=default.target');
  });
});

describe('shell and Windows quoting', () => {
  test('a shell value is single-quoted', () => {
    expect(shellQuote("it's $HOME")).toBe("'it'\\''s $HOME'");
  });

  test('a Windows argument is quoted by CommandLineToArgvW rules', () => {
    expect(quoteArgument('plain')).toBe('plain');
    expect(quoteArgument('two words')).toBe('"two words"');
    expect(quoteArgument('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteArgument('C:\\a b\\')).toBe('"C:\\a b\\\\"');
    expect(quoteArgument('')).toBe('""');
  });
});

describe('config', () => {
  const invalid = (input) => {
    try {
      readConfig(input);
    } catch (error) {
      return error;
    }
    return null;
  };

  test('names', () => {
    for (const name of ['ai.example.worker', 'worker', 'pro.netcapital.rest-api', 'a_b-c.d', '9lives']) expect(NAME.test(name)).toBe(true);
    for (const name of ['', '.hidden', '-x', '../x', 'a/b', 'two words', 'a;b', 'a$b', 'x'.repeat(129), 'a@b']) expect(NAME.test(name)).toBe(false);
    // Windows drops a dot at the end, and keeps device names.
    for (const name of ['foo.', 'CON', 'nul', 'com1', 'LPT9', 'con.service']) expect(nameProblem(name)).not.toBeNull();
    for (const name of ['console', 'nullable', 'ai.example.worker']) expect(nameProblem(name)).toBeNull();
  });

  test('the defaults of 0.1.x', () => {
    const config = readConfig({ action: 'status', name: 'worker' });
    expect(config.system).toBe(true);
    expect(config.autoStart).toBe(true);
    expect(config.restart).toBe('always');
    expect(readConfig({ action: 'status', name: 'w', restartOnFailure: false }).restart).toBe('never');
    expect(readConfig({ action: 'status', name: 'w', restartOnFailure: false, restart: 'on-failure' }).restart).toBe('on-failure');
  });

  test('everything wrong is said at once, before anything is touched', () => {
    const error = invalid({ action: 'register', name: 'a/b', command: [] });
    expect(error.code).toBe('SERVICE_INVALID');
    expect(error.message.startsWith('Configuration validation failed:')).toBe(true);
    expect(error.details.errors.length).toBeGreaterThanOrEqual(3);
  });

  test('the program is found on the PATH and made absolute', () => {
    const config = readConfig({ action: 'register', name: 'w', description: 'w', command: ['env', 'x'] });
    expect(config.command[0].startsWith('/')).toBe(true);
    expect(config.command[1]).toBe('x');
  });

  test('numbers and booleans in a command or env are taken as text', () => {
    const config = readConfig({ action: 'register', name: 'w', description: 'w', command: ['env', 4000, true], env: { PORT: 8080 } });
    expect(config.command.slice(1)).toEqual(['4000', 'true']);
    expect(config.env).toEqual({ PORT: '8080' });
  });

  test('refused', () => {
    expect(invalid({ action: 'register', name: 'w', description: 'w', command: ['env', 'a\nb'] }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'register', name: 'w', description: 'w', command: ['env'], env: { 'A-B': 'x' } }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'register', name: 'w', description: 'w', command: ['env'], restart: 'sometimes' }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'logs', name: 'w', lines: 0 }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'remove', name: 'w' }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'register', name: 'w', description: 'ends with \\', command: ['env'] }).code).toBe('SERVICE_INVALID');
    expect(invalid({ action: 'status', name: 'w', force: 'yes' }).code).toBe('SERVICE_INVALID');
  });

  test('an account of Windows may be written with NT AUTHORITY', () => {
    expect(readConfig({ action: 'register', name: 'w', description: 'w', command: ['env'], user: 'NT AUTHORITY\\LocalService' }).user).toBe('NT AUTHORITY\\LocalService');
  });
});
