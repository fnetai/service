/**
 * The property list of a launchd job, written from a configuration.
 *
 * launchd starts ProgramArguments itself, with no shell: each item reaches the program as it is.
 * So nothing is shell-escaped here; every value is XML-escaped, and nothing else.
 *
 * queries: what plist does @fnet/service write · KeepAlive RunAtLoad · where are the logs of a
 * service on macOS
 */

const xml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const string = (value) => `<string>${xml(value)}</string>`;

/**
 * KeepAlive for a restart policy.
 *   always      true: launchd starts the program again whenever it ends
 *   on-failure  { SuccessfulExit: false }: again when it ends with a failure (an exit code other
 *               than 0, or a signal), not when it exits 0
 *   never       false
 * Both true and the dictionary also start the job when it is loaded, whatever RunAtLoad says
 * (tried on macOS 27), which is why a service that does not start by itself is not loaded.
 */
const keepAlive = (restart) => {
  if (restart === 'always') return '<true/>';
  if (restart === 'on-failure') return '<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>';
  return '<false/>';
};

/**
 * @param {Object} job
 * @param {string} job.label
 * @param {string[]} job.programArguments
 * @param {boolean} job.runAtLoad
 * @param {'always' | 'on-failure' | 'never'} job.restart
 * @param {string} job.stdoutPath
 * @param {string} job.stderrPath
 * @param {string} [job.workingDirectory]
 * @param {string} [job.userName] - a LaunchDaemon only
 * @param {Record<string, string>} [job.environment]
 * @param {string} [job.description] - kept as a comment; launchd has no key for it
 * @returns {string}
 */
export const renderPlist = (job) => {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<!-- Written by @fnet/service.${job.description ? ` ${xml(job.description).replace(/--/g, '- -')}` : ''} -->`,
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t${string(job.label)}`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...job.programArguments.map((argument) => `\t\t${string(argument)}`),
    '\t</array>',
    '\t<key>RunAtLoad</key>',
    `\t<${job.runAtLoad ? 'true' : 'false'}/>`,
    '\t<key>KeepAlive</key>',
    `\t${keepAlive(job.restart)}`,
    '\t<key>StandardOutPath</key>',
    `\t${string(job.stdoutPath)}`,
    '\t<key>StandardErrorPath</key>',
    `\t${string(job.stderrPath)}`
  ];

  if (job.workingDirectory) {
    lines.push('\t<key>WorkingDirectory</key>', `\t${string(job.workingDirectory)}`);
  }
  if (job.userName) {
    lines.push('\t<key>UserName</key>', `\t${string(job.userName)}`);
  }
  const environment = Object.entries(job.environment || {});
  if (environment.length > 0) {
    lines.push('\t<key>EnvironmentVariables</key>', '\t<dict>');
    for (const [key, value] of environment) lines.push(`\t\t<key>${xml(key)}</key>`, `\t\t${string(value)}`);
    lines.push('\t</dict>');
  }

  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
};
