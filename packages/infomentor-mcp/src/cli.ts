#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { startStdio } from '@family-mcp/mcp-runtime';
import { importSession, login } from './login.js';
import { InfoMentorClient } from './client.js';
import { createServer, packageInfo, type ServerOptions } from './server.js';
import { InfoMentorError, region, sessionPath } from './session.js';
import { checkStoreAtStartup, deleteCredentialsAdvice, migrate } from './store.js';

const help = [
  'Usage: infomentor-mcp [auth] [command] [options]',
  '',
  'Commands:',
  '  login              Sign in over HTTPS using privately injected secrets or a credentials file;',
  '                     the session and that sign-in are saved in the encrypted store',
  '  status             Verify the saved session and show how it is stored',
  '  migrate            Move a session saved by an older version out of its plaintext file;',
  '                     with --credentials, also store that sign-in for automatic renewal',
  '  logout             Delete the local session and stored sign-in (does not revoke it on',
  '                     InfoMentor)',
  '  serve              Start the stdio MCP server (default)',
  '',
  'Options:',
  '  --session FILE     Older plaintext session file, read until auth migrate or the next',
  '                     login or import; collection cursors stay beside it (default:',
  '                     ~/.config/infomentor-mcp/session.json, or',
  '                     ~/.infomentor-mcp/session.json when that legacy file exists)',
  '  --credentials FILE Private JSON file with username/password (login, migrate, and renewal',
  '                     when no sign-in is stored)',
  '  --import FILE      login: validate and import a session on a headless machine',
  '  --timeout SECONDS  login: maximum wait (default: 300)',
  '  --allow-account-change',
  '                     login: replace a saved session that belongs to another account',
  '  --allow-setup-tools',
  '                     serve: also register the login, setup-status, cancel, and logout tools',
  '  -h, --help         Show help',
  '  -v, --version      Show version',
  '',
  'Environment: INFOMENTOR_SESSION_PATH, INFOMENTOR_CREDENTIALS_FILE,',
  '             INFOMENTOR_USERNAME (kennitala or username), INFOMENTOR_PASSWORD,',
  '             INFOMENTOR_REGION (is, the default, or se), INFOMENTOR_BROWSER',
  '',
  'Sweden (INFOMENTOR_REGION=se): login opens a Chrome window where you sign in with',
  'BankID through your municipality; there is no password login and no automatic renewal.',
  '',
  'The session and the stored sign-in are saved encrypted, with the key in a separate private',
  'file: ~/Library/Application Support/family-mcp on macOS; ~/.config/infomentor-mcp with the key',
  'in ~/.local/share/family-mcp/keys on Linux.',
].join('\n');

const stdout = (message: string): void => {
  process.stdout.write(message + '\n');
};

const stderr = (message: string): void => {
  process.stderr.write(message + '\n');
};

async function main(): Promise<void> {
  let parsed;

  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        session: { type: 'string' },
        credentials: { type: 'string' },
        import: { type: 'string' },
        timeout: { type: 'string' },
        'allow-account-change': { type: 'boolean' },
        'allow-setup-tools': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch {
    // Retired: a stale password form can submit to a replacement loopback listener.
    if (
      process.argv.slice(2).some((arg) => arg === '--local-form' || arg.startsWith('--local-form='))
    )
      throw new InfoMentorError(
        'INVALID_CONFIGURATION',
        '--local-form has been removed. Use --credentials with a private JSON file or privately inject INFOMENTOR_USERNAME and INFOMENTOR_PASSWORD.',
      );
    throw new InfoMentorError(
      'INVALID_CONFIGURATION',
      'Invalid arguments. Run infomentor-mcp --help.',
    );
  }

  const { values, positionals } = parsed;

  if (values.help) {
    stdout(help);

    return;
  }

  if (values.version) {
    stdout(packageInfo.version);

    return;
  }

  // An invalid INFOMENTOR_REGION is refused before anything runs; help and version never read it.
  region();

  // The store is checked before anything serves or touches it; help and version never do.
  if (!(await checkStoreAtStartup())) {
    process.exitCode = 1;

    return;
  }

  // `auth login` and `login` are the same command.
  const words = positionals[0] === 'auth' ? positionals.slice(1) : positionals;

  if (words.length > 1 || (positionals[0] === 'auth' && words.length === 0))
    throw new InfoMentorError(
      'INVALID_CONFIGURATION',
      'Unexpected arguments. Run infomentor-mcp --help.',
    );
  const command = words[0] ?? 'serve';

  if (command !== 'login' && (values.import || values.timeout || values['allow-account-change'])) {
    throw new InfoMentorError('INVALID_CONFIGURATION', 'Login options only apply to login.');
  }

  if (command !== 'serve' && values['allow-setup-tools'])
    throw new InfoMentorError('INVALID_CONFIGURATION', 'Server options only apply to serve.');

  if (values.import && values.credentials)
    throw new InfoMentorError('INVALID_CONFIGURATION', 'Choose session import or login, not both.');

  const options: ServerOptions = {};

  if (values.session) options.sessionFile = resolve(values.session);

  if (values.credentials) options.credentialsFile = resolve(values.credentials);

  if (values['allow-setup-tools']) options.allowSetupTools = true;

  if (command === 'serve') {
    startStdio(() => createServer(options));

    return;
  }

  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);

  try {
    switch (command) {
      case 'login': {
        if (values.import) {
          await importSession(
            values.import,
            { ...options, allowAccountChange: values['allow-account-change'] ?? false },
            controller.signal,
          );
          stderr('Session imported and verified.');

          return;
        }

        // Swedish BankID sign-in opens a browser window, which only the native executable does.
        if (region() === 'se' && values.credentials)
          throw new InfoMentorError(
            'INVALID_CONFIGURATION',
            'Swedish InfoMentor signs in with BankID, not a password. Run infomentor-mcp login without --credentials.',
          );

        if (region() === 'se')
          throw new InfoMentorError(
            'INVALID_CONFIGURATION',
            'Swedish BankID sign-in needs the native infomentor-mcp executable. Use it, or import a captured session with --import.',
          );

        const timeout = z.coerce
          .number()
          .int()
          .positive()
          .max(3600)
          .safeParse(values.timeout ?? '300');

        if (!timeout.success)
          throw new InfoMentorError(
            'INVALID_CONFIGURATION',
            'Timeout must be between 0 and 3600 seconds, excluding 0.',
          );

        const loginOptions = {
          ...options,
          signal: controller.signal,
          allowAccountChange: values['allow-account-change'] ?? false,
          timeoutMs: timeout.data * 1000,
        };

        const file = await login(
          values.credentials
            ? { ...loginOptions, credentialsFile: resolve(values.credentials) }
            : loginOptions,
        );

        stderr('Signed in. Session saved in the encrypted store.');

        if (file) stderr(deleteCredentialsAdvice(values.credentials ?? file));

        return;
      }

      case 'migrate': {
        const result = await migrate(sessionPath(options.sessionFile), options.credentialsFile);

        if (result === 'migrated') {
          stderr('Moved the InfoMentor session into the encrypted store and removed its file.');

          if (values.credentials) stderr(deleteCredentialsAdvice(values.credentials));

          return;
        }

        stderr(
          result === 'already'
            ? 'The InfoMentor session is already in the encrypted store.'
            : 'The InfoMentor session is already in the encrypted store; removed the leftover plaintext file.',
        );

        if (values.credentials)
          stderr(
            'Your sign-in was not stored. Run infomentor-mcp login --credentials FILE to store it.',
          );

        return;
      }

      case 'status': {
        const client = new InfoMentorClient(options);

        try {
          const status = await client.getSessionStatus(controller.signal);
          stderr(
            status.authenticated
              ? `InfoMentor session is active. ${status.storage ?? ''}`.trim()
              : (status.nextStep ?? 'Sign in with infomentor_login.'),
          );

          if (!status.authenticated) process.exitCode = 1;
        } finally {
          await client.close();
        }

        return;
      }

      case 'logout': {
        const client = new InfoMentorClient(options);

        try {
          await client.logout();
        } finally {
          await client.close();
        }

        stderr('Local InfoMentor session and stored sign-in removed.');

        return;
      }

      default:
        throw new InfoMentorError(
          'INVALID_CONFIGURATION',
          'Unknown command. Run infomentor-mcp --help.',
        );
    }
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

void main().catch((cause: unknown) => {
  stderr(
    cause instanceof InfoMentorError
      ? cause.message
      : 'InfoMentor operation failed. Check the network and session-store permissions.',
  );
  process.exitCode = cause instanceof InfoMentorError && cause.code === 'CANCELLED' ? 130 : 1;
});
