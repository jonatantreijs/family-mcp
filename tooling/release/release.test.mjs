import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DOCUMENTATION_FILES, PACKAGE_NAMES, readPackage } from './package.mjs';
import { renderInstall } from './render-install.mjs';

const turboDryRun = z.object({
  tasks: z.array(z.object({ taskId: z.string(), hash: z.string() })),
});

const packageNames = PACKAGE_NAMES;

await test('release package constants stay pinned', () => {
  assert.deepEqual(
    [...PACKAGE_NAMES],
    ['abler-mcp', 'infomentor-mcp', 'inna-mcp', 'kronan-mcp', 'dominos-mcp', 'vedur-mcp'],
  );
  assert.deepEqual(DOCUMENTATION_FILES, {
    'abler-mcp': ['docs/AGENTS.md', 'docs/PUBLISHING.md'],
    'infomentor-mcp': ['docs/CONNECTIVITY.md', 'docs/RELEASING.md'],
    'inna-mcp': ['docs/RELEASING.md'],
    'kronan-mcp': ['docs/RELEASING.md'],
    'dominos-mcp': ['docs/RELEASING.md'],
    'vedur-mcp': ['docs/RELEASING.md'],
  });
});

/** @param {string} repository @param {string} workspace */
async function copySourceFiles(repository, workspace) {
  const result = spawnSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: repository, encoding: 'buffer' },
  );

  assert.equal(result.status, 0, result.stderr.toString());

  for (const file of result.stdout.toString('utf8').split('\0')) {
    if (!file) continue;
    const destination = join(workspace, file);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(repository, file), destination);
  }
}

await test('release generation, version tags, and package-specific assets stay consistent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'family-release-test-'));

  const rootReadme = [
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/abler-mcp@0.0.1/packages/abler-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/abler-mcp@0.0.1/packages/abler-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/infomentor-mcp@0.0.1/packages/infomentor-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/infomentor-mcp@0.0.1/packages/infomentor-mcp/install.sh | sh -s -- --with-warp',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/infomentor-mcp@0.0.1/packages/infomentor-mcp/install.sh | sh -s -- --without-warp',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/inna-mcp@0.0.1/packages/inna-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/kronan-mcp@0.0.1/packages/kronan-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/dominos-mcp@0.0.1/packages/dominos-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/vedur-mcp@0.0.1/packages/vedur-mcp/install.sh | sh',
    'curl -fsSL https://raw.githubusercontent.com/jonatantreijs/family-mcp/kronan-mcp@0.0.1/packages/kronan-mcp/install.sh | sh',
  ].join('\n');

  try {
    for (const name of packageNames) {
      const root = join(directory, 'packages', name);
      await mkdir(join(root, 'docs'), { recursive: true });

      const manifest = {
        name,
        version: '9.8.7',
        packageManager: 'bun@1.4.2',
        familyMcp: { release: { tools: ['ping'], extraFiles: [] } },
      };

      await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
      const stale = `https://raw.githubusercontent.com/jonatantreijs/family-mcp/${name}@0.0.1/packages/${name}/install.sh\nhttps://github.com/jonatantreijs/family-mcp/releases/download/${name}@0.0.1/${name}-0.0.1-darwin-arm64.tar.gz\nCurrent ${name}@0.0.1 archive ${name}-0.0.1-darwin-arm64.tar.gz\n`;

      const docs = ['README.md', ...DOCUMENTATION_FILES[name]];

      for (const file of docs) await writeFile(join(root, file), stale);

      await writeFile(join(directory, 'README.md'), rootReadme);
      await writeFile(join(root, 'install.sh'), 'stale installer\n');
      const sync = fileURLToPath(new URL('./sync-version.mjs', import.meta.url));
      assert.equal(spawnSync(process.execPath, [sync, '--package', root, '--check']).status, 1);
      const result = spawnSync(process.execPath, [sync, '--package', root], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const generated = await renderInstall(await readPackage(root));
      assert.equal(await readFile(join(root, 'install.sh'), 'utf8'), generated);
      assert.ok(generated.endsWith('main "$@"\n'));
      assert.ok(generated.includes('tar -xOzf'));
      assert.ok(!generated.includes('tar -xzf'));
      assert.ok(generated.includes(`_VERSION:-9.8.7`));
      // Scheduled renewal is inna-mcp's alone.
      assert.equal(generated.includes('--with-renewal'), name === 'inna-mcp');
      assert.equal(generated.includes('install_renewal'), name === 'inna-mcp');
      assert.equal(spawnSync('/bin/sh', ['-n'], { input: generated }).status, 0);

      for (const file of docs)
        assert.equal(await readFile(join(root, file), 'utf8'), stale.replaceAll('0.0.1', '9.8.7'));
      assert.equal(spawnSync(process.execPath, [sync, '--package', root, '--check']).status, 0);
      assert.equal(spawnSync(process.execPath, [sync, '--package', root]).status, 0);
      assert.equal(await readFile(join(root, 'install.sh'), 'utf8'), generated);
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          ...manifest,
          familyMcp: {
            release: {
              tools: ['ping'],
              extraFiles: [{ source: '../escape', destination: 'bin/extra', platform: 'linux' }],
            },
          },
        }),
      );
      await assert.rejects(readPackage(root), /Invalid input/);
      await writeFile(join(root, 'package.json'), JSON.stringify(manifest));

      const workflow = await readFile(
        new URL('../../.github/workflows/release.yml', import.meta.url),
        'utf8',
      );

      const scripts = [
        ...workflow.matchAll(/node --input-type=module <<'NODE'\n([\s\S]*?)\n\s+NODE/g),
      ].map((match) => match[1]);

      assert.equal(scripts.length, 2);
      const output = join(directory, 'outputs');

      const env = {
        ...process.env,
        RELEASE_TAG: `${name}@9.8.7`,
        REF_TYPE: 'tag',
        GITHUB_OUTPUT: output,
      };

      const verify = spawnSync(process.execPath, ['--input-type=module'], {
        input: scripts[0],
        cwd: directory,
        env,
        encoding: 'utf8',
      });

      assert.equal(verify.status, 0, verify.stderr);
      assert.ok((await readFile(output, 'utf8')).includes(`package=${name}\nversion=9.8.7\n`));

      for (const badTag of ['other@9.8.7', `${name}@9.8.8`, `${name}@9.8.7;echo nope`]) {
        assert.notEqual(
          spawnSync(process.execPath, ['--input-type=module'], {
            input: scripts[0],
            cwd: directory,
            env: { ...env, RELEASE_TAG: badTag },
          }).status,
          0,
        );
      }

      assert.notEqual(
        spawnSync(process.execPath, ['--input-type=module'], {
          input: scripts[0],
          cwd: directory,
          env: { ...env, REF_TYPE: 'branch' },
        }).status,
        0,
      );
      const runner = join(directory, name);
      const artifacts = join(runner, 'release-artifacts');
      await mkdir(artifacts, { recursive: true });

      for (const packageName of packageNames) {
        const assets = [
          '-darwin-arm64.tar.gz',
          '-darwin-x64.tar.gz',
          '-linux-arm64.tar.gz',
          '-linux-x64.tar.gz',
        ].map((suffix) => `${packageName}-9.8.7${suffix}`);

        for (const file of assets) {
          const bytes = `synthetic ${file}`;
          await writeFile(join(artifacts, file), bytes);
          await writeFile(
            join(artifacts, file + '.sha256'),
            `${createHash('sha256').update(bytes).digest('hex')}  ${file}\n`,
          );
        }
      }

      const releaseEnv = {
        ...env,
        RUNNER_TEMP: runner,
        RELEASE_PACKAGE: name,
        RELEASE_VERSION: '9.8.7',
      };

      const selected = spawnSync(process.execPath, ['--input-type=module'], {
        input: scripts[1],
        cwd: directory,
        env: releaseEnv,
        encoding: 'utf8',
      });

      assert.equal(selected.status, 0, selected.stderr);
      const files = await readdir(join(runner, 'release-assets'));
      assert.equal(files.length, 9);
      assert.ok(files.every((file) => file === 'install.sh' || file.startsWith(`${name}-9.8.7`)));
      await rm(join(runner, 'release-assets'), { recursive: true });
      await writeFile(join(artifacts, `${name}-9.8.7-darwin-arm64.tar.gz`), 'corrupt');
      assert.notEqual(
        spawnSync(process.execPath, ['--input-type=module'], {
          input: scripts[1],
          cwd: directory,
          env: releaseEnv,
        }).status,
        0,
      );
    }

    const rootSync = fileURLToPath(new URL('./sync-root-readme.mjs', import.meta.url));
    assert.equal(spawnSync(process.execPath, [rootSync], { cwd: directory }).status, 0);
    assert.equal(
      await readFile(join(directory, 'README.md'), 'utf8'),
      rootReadme
        .replaceAll('abler-mcp@0.0.1', 'abler-mcp@9.8.7')
        .replaceAll('infomentor-mcp@0.0.1', 'infomentor-mcp@9.8.7')
        .replaceAll('inna-mcp@0.0.1', 'inna-mcp@9.8.7')
        .replaceAll('kronan-mcp@0.0.1', 'kronan-mcp@9.8.7')
        .replaceAll('dominos-mcp@0.0.1', 'dominos-mcp@9.8.7')
        .replaceAll('vedur-mcp@0.0.1', 'vedur-mcp@9.8.7'),
    );
    assert.equal(spawnSync(process.execPath, [rootSync, '--check'], { cwd: directory }).status, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('shared source changes invalidate server quality task hashes', async () => {
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'family-cache-key-test-'));
  const workspace = join(directory, 'workspace');

  try {
    await copySourceFiles(repository, workspace);

    const turbo = join(repository, 'node_modules', '.bin', 'turbo');

    // vedur-mcp has no TypeScript sources, so it has no test, typecheck or lint task.
    const qualityTaskIds = packageNames
      .filter((name) => name !== 'vedur-mcp')
      .flatMap((name) => ['test', 'typecheck', 'lint'].map((task) => `${name}#${task}`));

    const releaseTaskIds = packageNames.map((name) => `${name}#release:check`);
    const taskIds = [...qualityTaskIds, ...releaseTaskIds];

    const hashes = () => {
      const result = spawnSync(
        turbo,
        ['run', 'test', 'typecheck', 'lint', 'release:check', '--dry=json'],
        { cwd: workspace, encoding: 'utf8' },
      );

      assert.equal(result.status, 0, result.stderr);

      const dryRun = turboDryRun.parse(JSON.parse(result.stdout));
      const hashesByTask = new Map(dryRun.tasks.map(({ taskId, hash }) => [taskId, hash]));

      return new Map(taskIds.map((taskId) => [taskId, hashesByTask.get(taskId)]));
    };

    const baseline = hashes();

    for (const source of [
      'packages/mcp-runtime/src/index.ts',
      'packages/session-store/src/index.ts',
    ]) {
      const file = join(workspace, source);
      const original = await readFile(file, 'utf8');
      await writeFile(file, `${original}\n// cache-key regression probe\n`);
      const changed = hashes();

      for (const taskId of qualityTaskIds)
        assert.notEqual(
          changed.get(taskId),
          baseline.get(taskId),
          `${taskId} was not invalidated by ${source}`,
        );

      await writeFile(file, original);
    }

    const rootReadme = join(workspace, 'README.md');
    const original = await readFile(rootReadme, 'utf8');
    await writeFile(rootReadme, `${original}\n<!-- cache-key regression probe -->\n`);
    const changed = hashes();

    for (const taskId of releaseTaskIds)
      assert.notEqual(
        changed.get(taskId),
        baseline.get(taskId),
        `${taskId} was not invalidated by README.md`,
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('Turbo release synchronization preserves root README pins', async () => {
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const directory = await mkdtemp(join(tmpdir(), 'family-release-race-test-'));
  const workspace = join(directory, 'workspace');

  try {
    await copySourceFiles(repository, workspace);
    await symlink(join(repository, 'node_modules'), join(workspace, 'node_modules'), 'dir');

    const turbo = join(repository, 'node_modules', '.bin', 'turbo');

    const synchronize = () => {
      const result = spawnSync(
        turbo,
        [
          'run',
          'release:sync',
          '--filter=abler-mcp',
          '--filter=infomentor-mcp',
          '--filter=inna-mcp',
          '--filter=kronan-mcp',
          '--filter=dominos-mcp',
          '--filter=vedur-mcp',
          '--force',
        ],
        { cwd: workspace, encoding: 'utf8' },
      );

      assert.equal(result.status, 0, result.stderr);
    };

    /** @param {string} name @param {string} version */
    const setVersion = async (name, version) => {
      const file = join(workspace, 'packages', name, 'package.json');
      const original = await readFile(file, 'utf8');

      const updated = original.replace(
        /"version": "\d+\.\d+\.\d+(?:-[\w.-]+)?"/,
        `"version": "${version}"`,
      );

      assert.notEqual(updated, original);
      await writeFile(file, updated);
    };

    const rootReadme = join(workspace, 'README.md');

    await setVersion('abler-mcp', '1.2.3');
    await setVersion('infomentor-mcp', '4.5.6');
    await setVersion('kronan-mcp', '7.8.9');
    await setVersion('inna-mcp', '2.3.4');
    await setVersion('abler-mcp', '1.2.4');
    synchronize();

    /** A crate's version in its manifest and in the lock every crate shares. @param {string} crate */
    const crateVersions = async (crate) => [
      /^version = "([^"]+)"$/m.exec(
        await readFile(join(workspace, 'rust', crate, 'Cargo.toml'), 'utf8'),
      )?.[1],
      new RegExp(`^\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = "([^"]+)"$`, 'm').exec(
        await readFile(join(workspace, 'rust/Cargo.lock'), 'utf8'),
      )?.[1],
    ];

    // The Rust crates that provide abler-mcp and kronan-mcp follow their package versions, in
    // their manifests and in the shared lock, although the package tasks run in parallel.
    assert.deepEqual(await crateVersions('abler-mcp'), ['1.2.4', '1.2.4']);
    assert.deepEqual(await crateVersions('kronan-mcp'), ['7.8.9', '7.8.9']);
    await writeFile(
      join(workspace, 'rust/abler-mcp/Cargo.toml'),
      (await readFile(join(workspace, 'rust/abler-mcp/Cargo.toml'), 'utf8')).replace(
        'version = "1.2.4"',
        'version = "1.2.3"',
      ),
    );

    /** sync-version --check for one package. @param {string} name */
    const check = (name) =>
      spawnSync(process.execPath, [
        fileURLToPath(new URL('./sync-version.mjs', import.meta.url)),
        '--package',
        join(workspace, 'packages', name),
        '--check',
      ]).status;

    assert.equal(check('abler-mcp'), 1);
    synchronize();
    assert.equal(check('abler-mcp'), 0);

    // A stale lock entry fails the check as well, until release:sync rewrites it.
    const lock = join(workspace, 'rust/Cargo.lock');

    const stale = (await readFile(lock, 'utf8')).replace(
      'name = "kronan-mcp"\nversion = "7.8.9"',
      'name = "kronan-mcp"\nversion = "7.8.8"',
    );

    assert.deepEqual(await crateVersions('kronan-mcp'), ['7.8.9', '7.8.9']);
    await writeFile(lock, stale);
    assert.equal(check('kronan-mcp'), 1);
    synchronize();
    assert.equal(check('kronan-mcp'), 0);
    assert.deepEqual(await crateVersions('kronan-mcp'), ['7.8.9', '7.8.9']);
    let output = await readFile(rootReadme, 'utf8');
    assert.match(output, /abler-mcp@1\.2\.4\/packages\/abler-mcp\/install\.sh/);
    assert.match(output, /infomentor-mcp@4\.5\.6\/packages\/infomentor-mcp\/install\.sh/);
    assert.match(output, /kronan-mcp@7\.8\.9\/packages\/kronan-mcp\/install\.sh/);
    assert.match(output, /inna-mcp@2\.3\.4\/packages\/inna-mcp\/install\.sh/);

    await setVersion('infomentor-mcp', '4.5.7');
    synchronize();
    output = await readFile(rootReadme, 'utf8');
    assert.match(output, /abler-mcp@1\.2\.4\/packages\/abler-mcp\/install\.sh/);
    assert.match(output, /infomentor-mcp@4\.5\.7\/packages\/infomentor-mcp\/install\.sh/);
    assert.match(output, /kronan-mcp@7\.8\.9\/packages\/kronan-mcp\/install\.sh/);

    await setVersion('kronan-mcp', '7.8.10');
    synchronize();
    assert.deepEqual(await crateVersions('kronan-mcp'), ['7.8.10', '7.8.10']);
    assert.deepEqual(await crateVersions('abler-mcp'), ['1.2.4', '1.2.4']);
    output = await readFile(rootReadme, 'utf8');
    assert.match(output, /abler-mcp@1\.2\.4\/packages\/abler-mcp\/install\.sh/);
    assert.match(output, /infomentor-mcp@4\.5\.7\/packages\/infomentor-mcp\/install\.sh/);
    assert.match(output, /kronan-mcp@7\.8\.10\/packages\/kronan-mcp\/install\.sh/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
