/**
 * The unit file of a systemd service, written from a configuration.
 *
 * systemd reads ExecStart with its own rules, not a shell's: words split at spaces, "double
 * quotes" keep a word together with C escapes inside, $NAME and ${NAME} are variables (a literal
 * $ is $$), and %x is a specifier (a literal % is %%). Every argument is quoted by those rules.
 *
 * queries: what unit file does @fnet/service write · systemd ExecStart quoting · Restart= of a
 * service
 */

/** A word of ExecStart: quoted, with \ and " escaped, $ and % doubled. */
export const execWord = (value) =>
  `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '$$$$')
    .replace(/%/g, '%%')}"`;

/** One Environment= assignment, quoted: \ and " escaped, % doubled ($ is not expanded there). */
export const environmentAssignment = (key, value) =>
  `"${`${key}=${value}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

/** A value systemd takes as it is, but with specifiers: % doubled. */
const plain = (value) => String(value).replace(/%/g, '%%');

const RESTART = { always: 'always', 'on-failure': 'on-failure', never: 'no' };

/**
 * @param {Object} service
 * @param {string} service.description
 * @param {string[]} service.command
 * @param {'always' | 'on-failure' | 'never'} service.restart
 * @param {boolean} service.system - a system unit (multi-user.target) or a user unit (default.target)
 * @param {string} [service.user] - a system unit only
 * @param {string} [service.workingDirectory]
 * @param {Record<string, string>} [service.environment]
 * @returns {string}
 */
export const renderUnit = (service) => {
  const lines = [
    '# Written by @fnet/service.',
    '[Unit]',
    `Description=${plain(service.description)}`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${service.command.map(execWord).join(' ')}`,
    `Restart=${RESTART[service.restart]}`
  ];
  if (service.restart !== 'never') lines.push('RestartSec=2');
  if (service.system && service.user) lines.push(`User=${service.user}`);
  if (service.workingDirectory) lines.push(`WorkingDirectory=${plain(service.workingDirectory)}`);
  for (const [key, value] of Object.entries(service.environment || {})) {
    lines.push(`Environment=${environmentAssignment(key, value)}`);
  }
  lines.push('', '[Install]', `WantedBy=${service.system ? 'multi-user.target' : 'default.target'}`, '');
  return lines.join('\n');
};
