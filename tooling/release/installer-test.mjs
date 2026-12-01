import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RELEASE_REPO, readPackage } from './package.mjs';
import { smoke } from './mcp-smoke.mjs';

const { values } = parseArgs({
  options: { package: { type: 'string' }, mode: { type: 'string', default: 'both' } },
});

const pkg = await readPackage(values.package);

assert.ok(['fake', 'real', 'both'].includes(values.mode), 'Use --mode fake|real|both.');

let script = await readFile(join(pkg.root, 'install.sh'), 'utf8');

const directory = await mkdtemp(join(tmpdir(), `${pkg.name}-installer-`));

// Redirect host probes to fixtures, so fake tests are independent of the test host.
const pid1 = join(directory, 'pid1');

const dockerenv = join(directory, 'dockerenv');

if (pkg.name === 'inna-mcp' && values.mode !== 'real') {
  await writeFile(pid1, 'systemd\n');
  script = script.replaceAll('/proc/1/comm', pid1).replaceAll('/.dockerenv', dockerenv);
}

const fakeBin = join(directory, 'commands');

const noLsofBin = join(directory, 'commands-no-lsof');

const temporary = join(directory, 'temporary files');

const prefix = join(directory, 'prefix with spaces');

const binary = join(prefix, 'bin', pkg.name);

const lsofMap = join(directory, 'lsof-map');

const env = {
  ...process.env,
  PATH: `${fakeBin}:/usr/bin:/bin`,
  TMPDIR: temporary,
  TEST_ASSETS: directory,
  TEST_FAILURE: '',
  TEST_LSOF_MAP: lsofMap,
  TEST_PROCESS_COMMAND: binary,
  TEST_UNRELATED_COMMAND: '',
  TEST_UNRELATED_PID: '',
  [pkg.envPrefix + '_PREFIX']: prefix,
  [pkg.envPrefix + '_VERSION']: pkg.version,
};

// inna-mcp's scheduled renewal writes under HOME and runs systemctl, loginctl and launchctl: the
// test gives it a scratch HOME and fakes of those commands that record their arguments, so the
// real user manager, launchd and HOME are never touched.
const renewalHome = join(directory, 'renewal home');

const renewalCalls = join(directory, 'renewal-calls');

// The fakes keep the scheduler's state in these files: the timer enabled, the agent loaded.
const timerState = join(directory, 'timer-enabled');

const agentState = join(directory, 'agent-loaded');

if (pkg.name === 'inna-mcp') {
  env.HOME = renewalHome;
  env.USER = 'parent';
  env.TEST_RENEWAL_CALLS = renewalCalls;
  env.TEST_TIMER_STATE = timerState;
  env.TEST_AGENT_STATE = agentState;
  delete env.XDG_CONFIG_HOME;
}

/** @param {string} path */
const exists = (path) =>
  readFile(path).then(
    () => true,
    () => false,
  );

/**
 * The calls the renewal fakes recorded: each is its command name, the argument count, then each
 * argument, NUL-terminated, so an argument split or joined by the shell shows.
 * @param {string} text
 */
const parseCalls = (text) => {
  const fields = text.split('\0');
  assert.equal(fields.pop(), '');
  /** @type {string[][]} */
  const calls = [];

  for (let index = 0; index < fields.length;) {
    const count = Number(fields[index + 1]);
    assert.ok(Number.isInteger(count) && index + 2 + count <= fields.length, text);
    calls.push([fields[index] ?? '', ...fields.slice(index + 2, index + 2 + count)]);
    index += 2 + count;
  }

  return calls;
};

/**
 * A failed renewal removal keeps the files, the job and the saved choice, and says what to run.
 * @param {{ status: number | null, stdout: string, stderr: string, saved: string }} failed
 * @param {string} command
 */
const keptAfter = (failed, command) => {
  assert.equal(failed.status, 1, failed.stdout);
  assert.ok(failed.stderr.includes(`were kept. Run:\n  ${command}\nThen rerun`), failed.stderr);
  assert.ok(!failed.stdout.includes('Scheduled renewal removed.'), failed.stdout);
  assert.equal(failed.saved, 'on');
};

/** @param {import('node:child_process').ChildProcess} child */
async function stopProcess(child) {
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const pid = child.pid;
  assert.ok(pid);

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The installer may have already stopped it.
  }

  await exited;
}

try {
  await mkdir(fakeBin);
  await mkdir(noLsofBin);
  await mkdir(temporary);
  await mkdir(join(prefix, 'bin'), { recursive: true });
  await writeFile(lsofMap, '');

  if (pkg.name === 'inna-mcp') {
    await mkdir(renewalHome);
    await writeFile(renewalCalls, '');
    await writeFile(
      join(fakeBin, 'systemctl'),
      `#!/bin/sh
printf '%s\\0' systemctl "$#" "$@" >> "$TEST_RENEWAL_CALLS"
[ "$1" = --user ] || exit 64
[ "\${TEST_NO_SYSTEMD:-}" != 1 ] || exit 1
[ "\${TEST_SYSTEMCTL_FAIL:-}" != "$2" ] || exit 1
case "$2" in
  enable) : > "$TEST_TIMER_STATE" ;;
  disable) [ "\${TEST_SYSTEMCTL_STUCK:-}" = 1 ] || rm -f "$TEST_TIMER_STATE" ;;
  is-active|is-enabled)
    if [ "\${TEST_SYSTEMCTL_QUERY:-}" = error ]; then echo 'Failed to connect to bus' >&2; exit 1; fi
    if [ -e "$TEST_TIMER_STATE" ]; then answer=active,enabled; code=0; else answer=inactive,disabled; code=3; fi
    if [ "$2" = is-active ]; then answer=\${answer%,*}; else answer=\${answer#*,}; fi
    [ "$3" = --quiet ] || echo "$answer"
    exit "$code"
    ;;
esac
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(fakeBin, 'loginctl'),
      `#!/bin/sh
printf '%s\\0' loginctl "$#" "$@" >> "$TEST_RENEWAL_CALLS"
printf 'Linger=%s\\n' "\${TEST_LINGER:-no}"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(fakeBin, 'launchctl'),
      `#!/bin/sh
printf '%s\\0' launchctl "$#" "$@" >> "$TEST_RENEWAL_CALLS"
case "$1" in
  bootstrap) [ ! -e "$TEST_AGENT_STATE" ] || exit 5; : > "$TEST_AGENT_STATE" ;;
  bootout) [ "\${TEST_LAUNCHCTL_FAIL:-}" != bootout ] || exit 1; [ -e "$TEST_AGENT_STATE" ] || exit 3; rm -f "$TEST_AGENT_STATE" ;;
  print) [ "\${TEST_LAUNCHCTL_PRINT:-}" != error ] || exit 5; [ -e "$TEST_AGENT_STATE" ] || exit 113 ;;
esac
`,
      { mode: 0o755 },
    );
  }

  await writeFile(
    join(fakeBin, 'curl'),
    `#!/bin/sh
set -eu
[ "$TEST_FAILURE" != download ] || exit 22
while [ "$#" -gt 0 ]; do
  case "$1" in https://github.com/${RELEASE_REPO}/releases/download/${pkg.name}@${pkg.version}/*) url=$1 ;; -o) shift; output=$1 ;; esac
  shift
done
cp "$TEST_ASSETS/\${url##*/}" "$output"
`,
    { mode: 0o755 },
  );

  if (values.mode !== 'real') {
    await writeFile(
      join(fakeBin, 'uname'),
      `#!/bin/sh
case "$1:$TEST_FAILURE" in
  -s:platform) printf 'Unsupported\\n' ;;
  -m:arch) printf 'Unsupported\\n' ;;
  -s:*) printf '%s\\n' "\${TEST_PLATFORM:-Linux}" ;;
  -m:*) printf 'x86_64\\n' ;;
esac
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(fakeBin, 'lsof'),
      `#!/bin/sh
set -eu
pid=
while [ "$#" -gt 0 ]; do
  case "$1" in -p) shift; pid=$1 ;; esac
  shift
done
case "$(ps -p "$pid" -o stat= 2>/dev/null || true)" in *Z*) exit 0 ;; esac
while IFS="$(printf '\\t')" read -r mapped_pid mapped_path; do
  [ "$mapped_pid" = "$pid" ] || continue
  printf 'n%s\\n' "$mapped_path"
done < "$TEST_LSOF_MAP"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(fakeBin, 'ps'),
      `#!/bin/sh
if [ "$1" = -axo ]; then
  while IFS="$(printf '\\t')" read -r mapped_pid mapped_path; do
    [ -n "$mapped_pid" ] && printf '%s %s serve\\n' "$mapped_pid" "$TEST_PROCESS_COMMAND"
  done < "$TEST_LSOF_MAP"
  if [ -n "\${TEST_UNRELATED_PID:-}" ]; then
    printf '%s %s\\n' "$TEST_UNRELATED_PID" "$TEST_UNRELATED_COMMAND"
  fi
else
  exec /bin/ps "$@"
fi
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(fakeBin, 'mv'),
      '#!/bin/sh\n[ "$TEST_FAILURE" != install ] || exit 17\nexec /bin/mv "$@"\n',
      { mode: 0o755 },
    );
    await writeFile(join(fakeBin, 'sudo'), '#!/bin/sh\necho "Unexpected sudo" >&2\nexit 1\n', {
      mode: 0o755,
    });

    for (const command of [
      'cat',
      'chmod',
      'cp',
      'curl',
      'gzip',
      'id',
      'ln',
      'mkdir',
      'mktemp',
      'mv',
      'ps',
      'readlink',
      'rm',
      'sha256sum',
      'shasum',
      'sleep',
      'tar',
      'tr',
      'uname',
    ]) {
      try {
        const path = execFileSync('/bin/sh', ['-c', `command -v ${command}`], {
          encoding: 'utf8',
          env,
        }).trim();

        await symlink(path, join(noLsofBin, command));
      } catch {
        // sha256sum is absent on macOS and shasum is absent on some Linux images.
      }
    }

    const payload = join(directory, pkg.name);
    await mkdir(join(payload, 'bin'), { recursive: true });

    for (const file of ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.txt'])
      await writeFile(join(payload, file), `synthetic ${file}`);

    for (const file of pkg.familyMcp.release.extraFiles) {
      const path = join(payload, file.destination);
      await mkdir(join(path, '..'), { recursive: true });
      await copyFile(join(pkg.root, file.source), path);
    }

    const archive = `${pkg.name}-${pkg.version}-linux-x64.tar.gz`;

    for (const failure of [
      'checksum',
      'filename',
      'download',
      'missing',
      'prefix',
      'platform',
      'arch',
      'version',
      'archive',
      'install',
      'directory',
      'none',
    ]) {
      await writeFile(binary, 'previous installation');

      if (failure === 'directory') {
        await rm(binary);
        await mkdir(binary);
      }

      await writeFile(
        join(payload, 'bin', pkg.name),
        `#!/bin/sh\nprintf '${failure === 'version' ? 'wrong' : pkg.version}\\n'\n`,
      );
      execFileSync('tar', ['-czf', join(directory, archive), '-C', directory, pkg.name]);

      if (failure === 'archive') await writeFile(join(directory, archive), 'not an archive');

      const digest = createHash('sha256')
        .update(await readFile(join(directory, archive)))
        .digest('hex');

      await writeFile(
        join(directory, archive + '.sha256'),
        `${failure === 'checksum' ? '0'.repeat(64) : digest}  ${failure === 'filename' ? 'wrong.tar.gz' : archive}\n`,
      );

      const result = spawnSync(process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh', [], {
        input: script,
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          ...env,
          PATH: failure === 'missing' ? temporary : env.PATH,
          TEST_FAILURE: failure,
          [pkg.envPrefix + '_PREFIX']: failure === 'prefix' ? 'relative/path' : prefix,
        },
      });

      assert.equal(result.status === 0, failure === 'none', `${failure}: ${result.stderr}`);
      assert.deepEqual(await readdir(temporary), [], `Temporary downloads leaked: ${failure}`);
      assert.deepEqual(await readdir(join(prefix, 'bin')), [pkg.name]);

      if (['checksum', 'filename'].includes(failure))
        assert.match(result.stderr, /checksum verification failed/);

      if (failure === 'version') assert.match(result.stderr, /unexpected version/);

      if (failure === 'missing') assert.match(result.stderr, /Required command missing/);

      if (failure === 'prefix') assert.match(result.stderr, /absolute path/);

      if (failure === 'platform') assert.match(result.stderr, /Supported systems/);

      if (failure === 'arch') assert.match(result.stderr, /Supported CPUs/);

      if (failure === 'directory') {
        assert.match(result.stderr, /destination is a directory/);
        assert.deepEqual(await readdir(binary), []);
        await rm(binary, { recursive: true });
      } else if (failure === 'none') {
        assert.match(result.stdout, new RegExp(`Installed ${pkg.name}`));
        assert.ok(result.stdout.includes(prefix));
        assert.equal(
          await readFile(join(await readlink(binary), '../../LICENSE'), 'utf8'),
          'synthetic LICENSE',
        );
        assert.equal(
          await readFile(binary, 'utf8'),
          await readFile(join(payload, 'bin', pkg.name), 'utf8'),
        );
      } else
        assert.equal(
          await readFile(binary, 'utf8'),
          'previous installation',
          `Previous install damaged: ${failure}`,
        );
    }

    /** @param {string[]} [args] @param {NodeJS.ProcessEnv} [extraEnv] */
    const runInstaller = (args = [], extraEnv = {}) =>
      spawnSync(
        process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh',
        args.length ? ['-s', '--', ...args] : [],
        {
          input: script,
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...env, ...extraEnv },
        },
      );

    if (pkg.name === 'infomentor-mcp') {
      const calls = join(directory, 'network-admin-calls');
      await writeFile(calls, '');
      await writeFile(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n', { mode: 0o755 });
      await writeFile(
        join(fakeBin, 'sudo'),
        `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$TEST_NETWORK_CALLS"
if [ "$1" = /usr/bin/python3 ]; then cmp "$3" "$TEST_ROUTE_SOURCE"; fi
[ "$TEST_FAILURE" != route ] || exit 42
cat >/dev/null
`,
        { mode: 0o755 },
      );

      const networkEnv = {
        TEST_NETWORK_CALLS: calls,
        TEST_ROUTE_SOURCE: join(pkg.root, 'scripts/direct-route.py'),
      };

      const networkPath = join(prefix, 'share/infomentor-mcp/network');

      const scenarios = [
        {
          args: ['--with-direct-route'],
          mode: 'direct-route',
          actions: ['direct-route.py install'],
        },
        { args: [], mode: 'direct-route', actions: ['direct-route.py install'] },
        { args: ['--without-warp'], mode: 'direct', actions: ['direct-route.py remove'] },
        { args: ['--without-direct-route'], mode: 'direct', actions: ['direct-route.py remove'] },
        { args: ['--with-warp'], mode: 'warp', actions: ['warp.sh install'] },
        {
          args: ['--with-direct-route'],
          mode: 'direct-route',
          actions: ['direct-route.py install'],
        },
        {
          args: ['--with-warp'],
          mode: 'warp',
          actions: ['warp.sh install', 'direct-route.py remove'],
        },
        { args: ['--without-warp'], mode: 'direct', actions: [] },
      ];

      for (const { args, mode, actions } of scenarios) {
        await writeFile(calls, '');
        const result = runInstaller(args, networkEnv);
        assert.equal(result.status, 0, result.stderr);
        assert.equal((await readFile(networkPath, 'utf8')).trim(), mode);
        assert.ok(
          (await readlink(binary)).endsWith(
            mode === 'warp' ? '/infomentor-mcp-warp' : '/infomentor-mcp',
          ),
        );
        const invoked = (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean);
        assert.equal(invoked.length, actions.length);

        assert.ok(invoked.every((call) => call.includes('/infomentor-install.')));
        assert.deepEqual(
          invoked.map((call) => call.split('/').at(-1)),
          actions,
        );
      }

      const previousCommand = await readlink(binary);

      const failed = runInstaller(['--with-direct-route'], {
        ...networkEnv,
        TEST_FAILURE: 'route',
      });

      assert.notEqual(failed.status, 0);
      assert.equal(await readlink(binary), previousCommand);
      assert.equal((await readFile(networkPath, 'utf8')).trim(), 'direct');

      for (const args of [
        ['--with-warp', '--with-direct-route'],
        ['--with-direct-route', '--without-direct-route'],
      ]) {
        const conflicting = runInstaller(args, networkEnv);
        assert.notEqual(conflicting.status, 0);
        assert.match(conflicting.stderr, /Usage:/);
      }

      const unsupported = runInstaller(['--with-direct-route'], {
        ...networkEnv,
        TEST_PLATFORM: 'Darwin',
      });

      assert.notEqual(unsupported.status, 0);
      assert.match(unsupported.stderr, /requires Linux/);
      await rm(join(fakeBin, 'id'));
      await writeFile(join(fakeBin, 'sudo'), '#!/bin/sh\necho "Unexpected sudo" >&2\nexit 1\n', {
        mode: 0o755,
      });
      console.log(
        'infomentor-mcp: direct-route selection, upgrades, removal, WARP switching, and failure preservation passed.',
      );
    }

    const darwinArchive = `${pkg.name}-${pkg.version}-darwin-x64.tar.gz`;
    await copyFile(join(directory, archive), join(directory, darwinArchive));

    const darwinDigest = createHash('sha256')
      .update(await readFile(join(directory, darwinArchive)))
      .digest('hex');

    await writeFile(
      join(directory, darwinArchive + '.sha256'),
      `${darwinDigest}  ${darwinArchive}\n`,
    );

    if (pkg.name === 'inna-mcp') {
      const marker =
        'Installed by the inna-mcp installer for scheduled renewal; it removes this file when renewal is turned off.';

      const units = join(renewalHome, '.config/systemd/user');
      const service = join(units, 'inna-mcp-renew.service');
      const timer = join(units, 'inna-mcp-renew.timer');
      const plist = join(renewalHome, 'Library/LaunchAgents/is.olinn.inna-mcp.renew.plist');
      const savedPath = join(prefix, 'share/inna-mcp/renewal');
      const uid = execFileSync('id', ['-u'], { encoding: 'utf8' }).trim();
      const domain = `gui/${uid}`;

      /** @param {string[]} args @param {NodeJS.ProcessEnv} [extraEnv] */
      const renewalRun = async (args, extraEnv = {}) => {
        await writeFile(renewalCalls, '');
        const result = runInstaller(args, extraEnv);
        const calls = parseCalls(await readFile(renewalCalls, 'utf8'));
        assert.ok(!result.stderr.includes('Unexpected sudo'), result.stderr);
        assert.deepEqual(await readdir(temporary), [], `Temporary files leaked: ${args.join(' ')}`);

        return { ...result, calls, saved: (await readFile(savedPath, 'utf8')).trim() };
      };

      const show = ['systemctl', '--user', 'show-environment'];
      const reload = ['systemctl', '--user', 'daemon-reload'];

      const enabled = [
        show,
        reload,
        ['systemctl', '--user', 'enable', '--now', 'inna-mcp-renew.timer'],
        ['loginctl', 'show-user', 'parent', '-p', 'Linger'],
      ];

      const disable = ['systemctl', '--user', 'disable', '--now', 'inna-mcp-renew.timer'];
      const isActive = ['systemctl', '--user', 'is-active', 'inna-mcp-renew.timer'];
      const isEnabled = ['systemctl', '--user', 'is-enabled', 'inna-mcp-renew.timer'];
      const removed = [show, disable, isActive, isEnabled, reload];

      // Off by default: nothing written, no command run.
      let run = await renewalRun([]);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, []);
      assert.ok(!(await exists(timer)) && !(await exists(service)));

      // Linux install, lingering off: the exact advice, never sudo.
      run = await renewalRun(['--with-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'on');
      assert.deepEqual(run.calls, enabled);
      assert.ok(run.stdout.includes('\n  sudo loginctl enable-linger parent\n'), run.stdout);
      assert.ok(run.stdout.includes('systemd user timer inna-mcp-renew.timer'), run.stdout);
      const serviceText = await readFile(service, 'utf8');
      const timerText = await readFile(timer, 'utf8');
      assert.equal(serviceText.split('\n')[0], `# ${marker}`);
      assert.equal(timerText.split('\n')[0], `# ${marker}`);
      assert.ok(serviceText.includes('\nType=oneshot\n'));
      assert.ok(serviceText.includes(`\nExecStart="${prefix}/bin/inna-mcp" auth renew\n`));

      for (const line of ['OnCalendar=*:0/10', 'Persistent=true', 'RandomizedDelaySec=60'])
        assert.ok(timerText.includes(`\n${line}\n`), line);

      // Upgrade without a flag keeps the choice and rewrites the units; lingering on: no advice.
      await writeFile(service, serviceText.replace('auth renew', 'auth status'));
      run = await renewalRun([], { TEST_LINGER: 'yes' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'on');
      assert.deepEqual(run.calls, enabled);
      assert.ok(!run.stdout.includes('enable-linger'), run.stdout);
      assert.equal(await readFile(service, 'utf8'), serviceText);

      // A failed enable is reported as a failure.
      run = await renewalRun([], { TEST_SYSTEMCTL_FAIL: 'enable' });
      assert.equal(run.status, 1);
      assert.match(run.stderr, /could not enable inna-mcp-renew\.timer/);

      // Removal never deletes units systemd still runs, or that a failed reload would leave loaded.
      const unitFiles = [await readFile(service, 'utf8'), await readFile(timer, 'utf8')];
      run = await renewalRun(['--without-renewal'], { TEST_SYSTEMCTL_FAIL: 'disable' });
      keptAfter(run, disable.join(' '));
      assert.deepEqual(run.calls, [show, disable, isActive, isEnabled]);
      run = await renewalRun(['--without-renewal'], { TEST_SYSTEMCTL_STUCK: '1' });
      keptAfter(run, disable.join(' '));
      assert.deepEqual(run.calls, [show, disable, isActive, isEnabled]);

      // A failed status query is no proof the timer stopped, whether or not the disable failed.
      for (const failure of [{ TEST_SYSTEMCTL_FAIL: 'disable' }, {}]) {
        run = await renewalRun(['--without-renewal'], {
          ...failure,
          TEST_SYSTEMCTL_QUERY: 'error',
        });
        keptAfter(run, disable.join(' '));
        assert.deepEqual(run.calls, [show, disable, isActive, isEnabled]);
        await writeFile(timerState, '');
      }

      run = await renewalRun(['--without-renewal'], { TEST_SYSTEMCTL_FAIL: 'daemon-reload' });
      keptAfter(run, 'systemctl --user daemon-reload');
      assert.deepEqual(run.calls, removed);
      assert.deepEqual([await readFile(service, 'utf8'), await readFile(timer, 'utf8')], unitFiles);

      // A timer systemd answers is inactive and disabled is removed even when the disable fails.
      await rm(timerState, { force: true });
      run = await renewalRun(['--without-renewal'], { TEST_SYSTEMCTL_FAIL: 'disable' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, removed);
      assert.ok(!(await exists(timer)) && !(await exists(service)));
      run = await renewalRun(['--with-renewal']);
      assert.equal(run.status, 0, run.stderr);

      // Removal takes exactly the marked units.
      run = await renewalRun(['--without-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, removed);
      assert.match(run.stdout, /Scheduled renewal removed\./);
      assert.ok(!(await exists(timer)) && !(await exists(service)));
      assert.deepEqual(await readdir(units), []);

      // Nothing to remove: no command.
      run = await renewalRun(['--without-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, []);
      assert.ok(!run.stdout.includes('removed'), run.stdout);

      // A hand-written unit is never replaced or removed, and blocks the install before any change.
      const handWritten = '[Timer]\nOnCalendar=hourly\n';
      await writeFile(timer, handWritten);
      const linked = await readlink(binary);
      run = await renewalRun(['--with-renewal']);
      assert.equal(run.status, 1);
      assert.ok(run.stderr.includes(`${timer} exists and this installer did not write it`));
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, []);
      assert.equal(await readlink(binary), linked);
      assert.ok(!(await exists(service)));
      await writeFile(service, `# ${marker}\n[Service]\n`);
      run = await renewalRun(['--without-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, [show, reload]);
      assert.ok(run.stdout.includes(`Left ${timer} in place: this installer did not write it.`));
      assert.equal(await readFile(timer, 'utf8'), handWritten);
      assert.ok(!(await exists(service)));
      await rm(timer);

      // No systemd user manager: a clear message, nothing written; the choice is still saved.
      run = await renewalRun(['--with-renewal'], { TEST_NO_SYSTEMD: '1' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /No systemd user manager is available/);
      assert.equal(run.saved, 'on');
      assert.deepEqual(run.calls, [show]);
      assert.ok(!(await exists(timer)) && !(await exists(service)));
      run = await renewalRun(['--without-renewal'], { TEST_NO_SYSTEMD: '1' });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, []);

      for (const init of ['tini', 'dumb-init', 'sh']) {
        await writeFile(pid1, `${init}\n`);
        run = await renewalRun(['--with-renewal'], { TEST_NO_SYSTEMD: '1' });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stderr, /No renewal timer was installed.*PID 1 is not systemd/s);
        assert.match(run.stderr, /inna_sign_in/);
        assert.match(run.stderr, /3\|4\).*break/);
        assert.match(run.stderr, /cannot survive pauses/);
        assert.deepEqual(run.calls, [show]);
        assert.ok(!(await exists(timer)) && !(await exists(service)));
      }

      await writeFile(pid1, 'systemd\n');
      await writeFile(dockerenv, '');
      run = await renewalRun(['--with-renewal'], { TEST_NO_SYSTEMD: '1' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /No renewal timer was installed.*container/s);
      assert.deepEqual(run.calls, [show]);
      assert.ok(!(await exists(timer)) && !(await exists(service)));
      // Container markers do not prevent a working user manager from installing the timer.
      await writeFile(pid1, 'tini\n');
      run = await renewalRun(['--with-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, enabled);
      assert.ok((await exists(timer)) && (await exists(service)));
      run = await renewalRun(['--without-renewal']);
      assert.equal(run.status, 0, run.stderr);
      assert.ok(!(await exists(timer)) && !(await exists(service)));
      await rm(dockerenv);
      await writeFile(pid1, 'systemd\n');

      // Without a user manager nothing runs the timer: its marked units and enablement link go.
      run = await renewalRun(['--with-renewal']);
      assert.equal(run.status, 0, run.stderr);
      const wants = join(units, 'timers.target.wants/inna-mcp-renew.timer');
      await mkdir(join(wants, '..'));
      await symlink(timer, wants);
      run = await renewalRun(['--without-renewal'], { TEST_NO_SYSTEMD: '1' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, [show]);
      assert.deepEqual(await readdir(units), ['timers.target.wants']);
      assert.deepEqual(await readdir(join(wants, '..')), []);

      // Mixed ownership without a user manager: the marked service goes; the hand-written timer
      // and its enablement link stay.
      await writeFile(service, `# ${marker}\n[Service]\n`);
      await writeFile(timer, handWritten);
      await symlink(timer, wants);
      run = await renewalRun(['--without-renewal'], { TEST_NO_SYSTEMD: '1' });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, [show]);
      assert.ok(run.stdout.includes(`Left ${timer} in place: this installer did not write it.`));
      assert.ok(!(await exists(service)));
      assert.equal(await readFile(timer, 'utf8'), handWritten);
      assert.equal(await readlink(wants), timer);
      await rm(wants);
      await rm(timer);
      await rm(join(wants, '..'), { recursive: true });
      await rm(timerState, { force: true });

      // A prefix that a unit or agent cannot name safely is refused before any change.
      const odd = runInstaller(['--with-renewal'], { INNA_PREFIX: join(directory, 'odd%prefix') });
      assert.equal(odd.status, 1);
      assert.match(odd.stderr, /Scheduled renewal needs an install prefix/);

      for (const args of [
        ['--with-renewal', '--without-renewal'],
        ['--without-renewal', '--without-renewal'],
        ['--with-renewal', '--with-warp'],
      ]) {
        const conflicting = runInstaller(args);
        assert.notEqual(conflicting.status, 0);
        assert.match(
          conflicting.stderr,
          /Usage: install\.sh \[--with-renewal\|--without-renewal\]/,
        );
      }

      // macOS: a LaunchAgent, loaded into the GUI domain and replaced in place on upgrade.
      const darwin = { TEST_PLATFORM: 'Darwin' };
      // The paths hold spaces (the scratch HOME and prefix); each must stay one argument.
      assert.match(domain, /^gui\/\d+$/);
      assert.ok(plist.includes(' ') && prefix.includes(' '));
      const bootout = ['launchctl', 'bootout', `${domain}/is.olinn.inna-mcp.renew`];
      const bootstrap = ['launchctl', 'bootstrap', domain, plist];
      const print = ['launchctl', 'print', `${domain}/is.olinn.inna-mcp.renew`];
      run = await renewalRun(['--with-renewal'], darwin);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'on');
      assert.deepEqual(run.calls, [bootstrap]);
      const plistText = await readFile(plist, 'utf8');
      assert.equal(plistText.split('\n')[1], `<!-- ${marker} -->`);

      for (const part of [
        '<key>Label</key>\n  <string>is.olinn.inna-mcp.renew</string>',
        `<array>\n    <string>${prefix}/bin/inna-mcp</string>\n    <string>auth</string>\n    <string>renew</string>\n  </array>`,
        '<key>StartInterval</key>\n  <integer>600</integer>',
        '<key>RunAtLoad</key>\n  <true/>',
      ])
        assert.ok(plistText.includes(part), part);
      assert.ok(!plistText.includes('KeepAlive'));
      assert.ok(!plistText.includes('StandardOutPath') && !plistText.includes('StandardErrorPath'));

      if (process.platform === 'darwin') execFileSync('plutil', ['-lint', '-s', plist]);

      await writeFile(plist, plistText.replace('<integer>600</integer>', '<integer>60</integer>'));
      run = await renewalRun([], darwin);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, [bootout, print, bootstrap]);
      assert.equal(await readFile(plist, 'utf8'), plistText);

      // An agent launchd will not unload is neither replaced nor removed: one copy, everything kept.
      await writeFile(plist, plistText.replace('<integer>600</integer>', '<integer>60</integer>'));
      const loadedText = await readFile(plist, 'utf8');
      run = await renewalRun([], { ...darwin, TEST_LAUNCHCTL_FAIL: 'bootout' });
      assert.equal(run.status, 1, run.stdout);
      assert.ok(
        run.stderr.includes(`were kept. Run:\n  ${bootout.join(' ')}\nThen rerun`),
        run.stderr,
      );
      assert.deepEqual(run.calls, [bootout, print]);
      assert.equal(await readFile(plist, 'utf8'), loadedText);
      assert.equal(run.saved, 'on');
      run = await renewalRun(['--without-renewal'], { ...darwin, TEST_LAUNCHCTL_FAIL: 'bootout' });
      assert.equal(run.status, 1, run.stdout);
      assert.ok(
        run.stderr.includes(`were kept. Run:\n  ${bootout.join(' ')}\nThen rerun`),
        run.stderr,
      );
      assert.ok(!run.stdout.includes('Scheduled renewal removed.'), run.stdout);
      assert.deepEqual(run.calls, [bootout, print]);
      assert.equal(await readFile(plist, 'utf8'), loadedText);
      assert.equal(run.saved, 'on');
      assert.ok(await exists(agentState));

      // A failed print is no proof the agent is gone, whether or not the unload failed: neither
      // removal nor upgrade goes ahead.
      const bootoutFails = { TEST_LAUNCHCTL_FAIL: 'bootout' };

      for (const { args, failure } of [
        { args: ['--without-renewal'], failure: bootoutFails },
        { args: ['--without-renewal'], failure: {} },
        { args: [], failure: bootoutFails },
        { args: [], failure: {} },
      ]) {
        run = await renewalRun(args, { ...darwin, ...failure, TEST_LAUNCHCTL_PRINT: 'error' });
        keptAfter(run, bootout.join(' '));
        assert.deepEqual(run.calls, [bootout, print]);
        assert.equal(await readFile(plist, 'utf8'), loadedText);
        // A successful unload cleared the fake's state; the agent counts as loaded again.
        await writeFile(agentState, '');
      }

      // An agent launchd no longer has (bootout fails, print answers 113) is removed.
      await rm(agentState);
      run = await renewalRun(['--without-renewal'], darwin);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.saved, 'off');
      assert.deepEqual(run.calls, [bootout, print]);
      assert.match(run.stdout, /Scheduled renewal removed\./);
      assert.ok(!(await exists(plist)));
      assert.ok(!(await exists(agentState)));

      const ownAgent = '<plist version="1.0"><dict/></plist>\n';
      await writeFile(plist, ownAgent);
      run = await renewalRun(['--with-renewal'], darwin);
      assert.equal(run.status, 1);
      assert.ok(run.stderr.includes(`${plist} exists and this installer did not write it`));
      assert.deepEqual(run.calls, []);
      run = await renewalRun(['--without-renewal'], darwin);
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.calls, []);
      assert.ok(run.stdout.includes(`Left ${plist} in place: this installer did not write it.`));
      assert.equal(await readFile(plist, 'utf8'), ownAgent);
      await rm(plist);
      console.log(
        'inna-mcp: renewal off by default, systemd and launchd install, upgrade, removal, scheduler failures, lingering, no systemd, and hand-written files passed.',
      );
    }

    /** @param {string} label @param {boolean} [ignoreTerm] */
    const startOldProcess = async (label, ignoreTerm = false) => {
      const oldDir = join(prefix, 'share', pkg.name, label);
      const oldBinary = join(oldDir, 'bin', pkg.name);
      await mkdir(join(oldDir, 'bin'), { recursive: true });
      await writeFile(
        oldBinary,
        `#!/bin/sh\ntrap '${ignoreTerm ? '' : 'exit 0'}' TERM\nprintf 'ready\\n'\nwhile :; do /bin/sleep 1; done\n`,
        { mode: 0o755 },
      );
      await rm(binary, { force: true });
      await symlink(oldBinary, binary);
      const child = spawn(binary, [], { stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = child.pid;
      assert.ok(pid);
      // The shell must open the old symlink and install its trap before an upgrade replaces it.
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => reject(new Error('Old-process fixture exited before readiness.')));
        child.stdout.once('data', resolve);
      });
      await writeFile(lsofMap, `${pid}\t${oldBinary}\n`, { flag: 'a' });

      return { child, oldDir, pid };
    };

    /** @param {string} label */
    const startNativeOldProcess = async (label) => {
      const oldDir = join(prefix, 'share', pkg.name, label);
      const oldBinary = join(oldDir, 'bin', pkg.name);
      await mkdir(join(oldDir, 'bin'), { recursive: true });
      await copyFile('/bin/sleep', oldBinary);
      await chmod(oldBinary, 0o755);
      await rm(binary, { force: true });
      await symlink(oldBinary, binary);
      const child = spawn(binary, ['60'], { stdio: 'ignore' });
      const pid = child.pid;
      assert.ok(pid);

      return { child, oldDir, pid };
    };

    const macosArgs = pkg.name === 'infomentor-mcp' ? ['--without-warp'] : [];
    const noticed = await startOldProcess('0.0.0-old-notice');
    const noticedExit = new Promise((resolve) => noticed.child.once('exit', resolve));
    const notice = runInstaller(macosArgs, { TEST_PLATFORM: 'Darwin' });
    assert.equal(notice.status, 0, notice.stderr);
    assert.ok(
      notice.stdout.includes(`PID ${noticed.pid} (${noticed.oldDir})`),
      `stdout: ${notice.stdout}\nstderr: ${notice.stderr}`,
    );
    assert.match(
      notice.stdout,
      /Restart your MCP host \(Claude Desktop \/ Claude Code \/ Codex \/ the bot\).*--stop-running/,
    );
    process.kill(noticed.pid, 'SIGTERM');
    await noticedExit;

    const stopped = await startOldProcess('0.0.0-old-stop');
    const stoppedExit = new Promise((resolve) => stopped.child.once('exit', resolve));

    const stop = runInstaller(
      pkg.name === 'infomentor-mcp' ? ['--stop-running', '--without-warp'] : ['--stop-running'],
      { TEST_PLATFORM: 'Darwin' },
    );

    assert.equal(stop.status, 0, stop.stderr);
    assert.ok(stop.stdout.includes(`Stopped old ${pkg.name} process: PID ${stopped.pid}`));
    await stoppedExit;

    if (process.platform === 'linux') {
      const native = await startNativeOldProcess('0.0.0-old-linux-native');
      const nativeExit = new Promise((resolve) => native.child.once('exit', resolve));

      const nativeStop = runInstaller(
        pkg.name === 'infomentor-mcp' ? ['--stop-running', '--without-warp'] : ['--stop-running'],
        { TEST_PLATFORM: 'Linux' },
      );

      assert.equal(nativeStop.status, 0, nativeStop.stderr);
      assert.equal(nativeStop.stderr, '');
      assert.ok(
        nativeStop.stdout.includes(
          `Stopped old ${pkg.name} process: PID ${native.pid} (${native.oldDir})`,
        ),
        `stdout: ${nativeStop.stdout}\nstderr: ${nativeStop.stderr}`,
      );
      await nativeExit;
    }

    const unrelatedPath = join(directory, 'unrelated', pkg.name);
    await mkdir(join(unrelatedPath, '..'), { recursive: true });
    await writeFile(unrelatedPath, '#!/bin/sh\nwhile :; do /bin/sleep 1; done\n', {
      mode: 0o755,
    });
    const unrelated = spawn(unrelatedPath, [], { stdio: 'ignore' });
    const unrelatedPid = unrelated.pid;
    assert.ok(unrelatedPid);
    const unrelatedExit = new Promise((resolve) => unrelated.once('exit', resolve));

    const noFalsePositive = runInstaller(macosArgs, {
      TEST_PLATFORM: 'Darwin',
      TEST_UNRELATED_COMMAND: unrelatedPath,
      TEST_UNRELATED_PID: String(unrelatedPid),
    });

    assert.equal(noFalsePositive.status, 0, noFalsePositive.stderr);
    assert.ok(!noFalsePositive.stdout.includes(`PID ${unrelatedPid}`));
    process.kill(unrelatedPid, 'SIGTERM');
    await unrelatedExit;

    const ignored = await startOldProcess('0.0.0-old-ignore', true);

    const ignoredExit = new Promise((resolve) => ignored.child.once('exit', resolve));

    const ignore = runInstaller(
      pkg.name === 'infomentor-mcp' ? ['--stop-running', '--without-warp'] : ['--stop-running'],
      { TEST_PLATFORM: 'Darwin' },
    );

    assert.equal(ignore.status, 1, `stdout: ${ignore.stdout}\nstderr: ${ignore.stderr}`);
    assert.ok(
      ignore.stdout.includes(
        `Old ${pkg.name} process still running after SIGTERM: PID ${ignored.pid} (${ignored.oldDir})`,
      ),
      `stdout: ${ignore.stdout}\nstderr: ${ignore.stderr}`,
    );
    assert.equal(
      ignore.stderr,
      `Install succeeded, but old ${pkg.name} processes remained after SIGTERM. Restart your MCP host after stopping them.\n`,
    );
    await stopProcess(ignored.child);
    await ignoredExit;

    const unknown = await startOldProcess('0.0.0-old-unknown');
    const unknownExit = new Promise((resolve) => unknown.child.once('exit', resolve));

    const unknownNotice = runInstaller(macosArgs, {
      PATH: noLsofBin,
      TEST_PLATFORM: 'Darwin',
    });

    assert.equal(unknownNotice.status, 0, unknownNotice.stderr);
    assert.equal(unknownNotice.stderr, '');
    assert.ok(
      unknownNotice.stdout.includes(
        `Possibly old ${pkg.name} process still running: PID ${unknown.pid} (version unknown)`,
      ),
      `stdout: ${unknownNotice.stdout}\nstderr: ${unknownNotice.stderr}`,
    );
    process.kill(unknown.pid, 'SIGTERM');
    await unknownExit;

    if (pkg.name === 'infomentor-mcp') {
      await writeFile(join(directory, archive + '.sha256'), `${'0'.repeat(64)}  ${archive}\n`);

      const composed = runInstaller(['--stop-running', '--with-warp'], {
        TEST_FAILURE: 'checksum',
      });

      assert.notEqual(composed.status, 0);
      assert.match(composed.stderr, /checksum verification failed/);
    }

    // A piped truncation must not begin installation before the final main invocation.
    const truncated = spawnSync(process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh', [], {
      input: script.slice(0, script.lastIndexOf('main "$@"')),
      env,
      encoding: 'utf8',
    });

    assert.equal(truncated.status, 0);
    assert.deepEqual(await readdir(temporary), []);
    await rm(join(fakeBin, 'uname'));
    await rm(join(fakeBin, 'mv'));
    await rm(join(fakeBin, 'lsof'), { force: true });
    await rm(join(fakeBin, 'ps'));
    await rm(join(fakeBin, 'sudo'));
    await rm(prefix, { recursive: true });
    console.log(
      `${pkg.name}: all 12 piped-installer cases, old-process handling, and truncated-script check passed.`,
    );
  }

  if (values.mode !== 'fake') {
    const archive = `${pkg.name}-${pkg.version}-${process.platform}-${process.arch}.tar.gz`;

    for (const suffix of ['', '.sha256'])
      await copyFile(
        join(pkg.root, 'release', archive + suffix),
        join(directory, archive + suffix),
      );
    execFileSync(process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh', [], {
      input: script,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.equal(
      execFileSync(binary, ['--version'], { env, encoding: 'utf8' }).trim(),
      pkg.version,
    );
    assert.notEqual(
      spawnSync(
        process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh',
        [join(pkg.root, 'install.sh'), '--unknown'],
        { env },
      ).status,
      0,
    );

    if (pkg.name === 'infomentor-mcp' && process.platform === 'linux' && process.arch === 'x64') {
      // Exercise the real installer/wrapper, replacing only administrator commands.
      const calls = join(directory, 'warp-admin-calls');
      await writeFile(
        join(fakeBin, 'sudo'),
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TEST_WARP_CALLS"\ncat >/dev/null\n',
        { mode: 0o755 },
      );
      await writeFile(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n', { mode: 0o755 });
      const warpEnv = { ...env, TEST_WARP_CALLS: calls };
      execFileSync('/bin/sh', [join(pkg.root, 'install.sh'), '--with-warp'], {
        env: warpEnv,
        stdio: 'pipe',
      });
      assert.match(await readlink(binary), /\/infomentor-mcp-warp$/);
      assert.equal(
        (await readFile(join(prefix, 'share/infomentor-mcp/network'), 'utf8')).trim(),
        'warp',
      );
      execFileSync('/bin/sh', [join(pkg.root, 'install.sh')], { env: warpEnv, stdio: 'pipe' });
      assert.match(await readlink(binary), /\/infomentor-mcp-warp$/);
      execFileSync('/bin/sh', [join(pkg.root, 'install.sh'), '--without-warp'], {
        env: warpEnv,
        stdio: 'pipe',
      });
      assert.match(await readlink(binary), /\/bin\/infomentor-mcp$/);
      assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 2);
      assert.ok(
        (await readFile(calls, 'utf8'))
          .trim()
          .split('\n')
          .every((line) => line.includes('/infomentor-install.')),
      );

      const wrapperDirectory = join(directory, 'wrapper with spaces');
      await mkdir(wrapperDirectory);
      const wrapper = join(wrapperDirectory, 'infomentor-mcp-warp');
      await copyFile(join(pkg.root, 'scripts/warp-launcher.sh'), wrapper);
      await chmod(wrapper, 0o755);
      await writeFile(
        join(wrapperDirectory, 'infomentor-mcp'),
        '#!/bin/sh\nprintf "%s\\n" "$HTTPS_PROXY" "$https_proxy" "$NO_PROXY" "$no_proxy" "$@"\ncat\n',
        { mode: 0o755 },
      );

      const result = execFileSync(wrapper, ['serve', 'literal $(not-a-command)'], {
        env: { ...warpEnv, HTTPS_PROXY: 'https://old.invalid', NO_PROXY: '*', no_proxy: '*' },
        input: 'MCP initialization preserved\n',
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      assert.deepEqual(result.trimEnd().split('\n'), [
        'http://127.0.0.1:18443',
        'http://127.0.0.1:18443',
        '',
        '',
        'serve',
        'literal $(not-a-command)',
        'MCP initialization preserved',
      ]);
    }

    execFileSync(process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh', [], {
      input: script,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await writeFile(join(directory, archive + '.sha256'), `${'0'.repeat(64)}  ${archive}\n`);
    assert.notEqual(
      spawnSync(process.env.FAMILY_MCP_INSTALLER_SHELL ?? '/bin/sh', [], { input: script, env })
        .status,
      0,
    );
    assert.equal(
      execFileSync(binary, ['--version'], { env, encoding: 'utf8' }).trim(),
      pkg.version,
    );
    await smoke(binary, pkg.familyMcp.release.tools, pkg.version, true, pkg.name);
    console.log(
      `${pkg.name}: real archive installation, spaced prefix, reinstall, checksum rejection, previous-command preservation, and MCP smoke passed.`,
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
