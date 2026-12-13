/**
 * The errors of the node.
 *
 * Every error the node throws is a ServiceError with a code a caller can test, so a program does
 * not read messages to know what went wrong. The message says it for a person: what was asked,
 * why it cannot be done, and what to do instead.
 *
 * queries: which errors does @fnet/service throw · SERVICE_NEEDS_ROOT · SERVICE_EXISTS
 */

export const ErrorCode = Object.freeze({
  /** The configuration is not one the node can act on (a name, a command, an option). */
  INVALID: 'SERVICE_INVALID',
  /** The action changes a system service, and the process is not root. */
  NEEDS_ROOT: 'SERVICE_NEEDS_ROOT',
  /** register: a service of that name is already there. */
  EXISTS: 'SERVICE_EXISTS',
  /** The service named is not registered. */
  NOT_FOUND: 'SERVICE_NOT_FOUND',
  /**
   * The service is there, but this node did not write it (one of the system, of a package, of
   * another tool), and the call would change it. force: true says it may.
   */
  FOREIGN: 'SERVICE_FOREIGN',
  /** The service manager of the system refused or failed (launchctl, systemctl, schtasks). */
  FAILED: 'SERVICE_COMMAND_FAILED',
  /** The platform, or the action on it, is not supported. */
  UNSUPPORTED: 'SERVICE_UNSUPPORTED'
});

export class ServiceError extends Error {
  /**
   * @param {string} code - one of ErrorCode
   * @param {string} message - for a person
   * @param {object} [details] - what a program may want: the command, its exit code, its output
   */
  constructor(code, message, details) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    if (details) this.details = details;
  }
}

/** Throws a ServiceError. */
export const fail = (code, message, details) => {
  throw new ServiceError(code, message, details);
};

/**
 * Throws FAILED for a command of the service manager that did not succeed, with what it said.
 * @param {string} doing - what the node was doing, as a phrase ("loading the service")
 * @param {{ file: string, args: string[], code: number, stdout: string, stderr: string }} result
 */
export const failedCommand = (doing, result) => {
  const said = (result.stderr || result.stdout || '').trim();
  fail(
    ErrorCode.FAILED,
    `${doing} failed: ${[result.file, ...result.args].join(' ')} exited with ${result.code}${said ? `: ${said}` : ''}`,
    { command: [result.file, ...result.args], exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
  );
};
