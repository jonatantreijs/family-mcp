import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DOCUMENTATION_FILES, RELEASE_REPO, readPackage } from './package.mjs';
import { renderInstall } from './render-install.mjs';

const { values } = parseArgs({
  options: { package: { type: 'string' }, check: { type: 'boolean' } },
});

const pkg = await readPackage(values.package);

const tag = `${pkg.name}@${pkg.version}`;

const installUrl = `https://raw.githubusercontent.com/${RELEASE_REPO}/${tag}/packages/${pkg.name}/install.sh`;

const files = ['README.md', ...DOCUMENTATION_FILES[pkg.name]].map((file) => join(pkg.root, file));

const outputs = new Map([[join(pkg.root, 'install.sh'), await renderInstall(pkg)]]);

for (const file of files) {
  let text = await readFile(file, 'utf8');
  text = text.replace(
    new RegExp(
      `https://raw\\.githubusercontent\\.com/${RELEASE_REPO}/[^/]+/packages/${pkg.name}/install\\.sh`,
      'g',
    ),
    installUrl,
  );
  text = text.replace(
    new RegExp(`https://github\\.com/${RELEASE_REPO}/releases/tag/[^\\s)\\x60]+`, 'g'),
    `https://github.com/${RELEASE_REPO}/releases/tag/${tag}`,
  );
  text = text.replace(
    new RegExp(`${pkg.name}@\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`, 'g'),
    tag,
  );
  text = text.replace(
    new RegExp(
      `${pkg.name}-\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?-(darwin|linux)-(arm64|x64)\\.tar\\.gz`,
      'g',
    ),
    `${pkg.name}-${pkg.version}-$1-$2.tar.gz`,
  );
  outputs.set(file, text);
}

const crate = pkg.familyMcp.release.rust;

if (crate) {
  // The Rust executable prints its crate version, and `cargo build --locked` needs the lock to agree.
  const rust = resolve(pkg.root, '../../rust');
  const manifest = join(rust, crate, 'Cargo.toml');
  const pattern = /^(version = ")[^"]+(")$/m;
  const text = await readFile(manifest, 'utf8');
  assert.match(text, pattern, `No crate version in ${relative(pkg.root, manifest)}`);
  outputs.set(manifest, text.replace(pattern, `$1${pkg.version}$2`));

  // Every crate shares rust/Cargo.lock, so release:sync:root writes its entries once before the
  // package tasks run in parallel; here the entry is only checked.
  if (values.check) {
    const lock = join(rust, 'Cargo.lock');

    const entry = new RegExp(
      `^\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = "([^"]+)"$`,
      'm',
    );

    assert.equal(
      entry.exec(await readFile(lock, 'utf8'))?.[1],
      pkg.version,
      `Run release:sync for ${pkg.name}: ${relative(pkg.root, lock)}`,
    );
  }
}

for (const [file, text] of outputs) {
  if (values.check)
    assert.equal(
      await readFile(file, 'utf8'),
      text,
      `Run sync-version for ${pkg.name}: ${relative(pkg.root, file)}`,
    );
  else await writeFile(file, text);
}

console.log(
  `${pkg.name}: installer and documentation pins ${values.check ? 'checked' : 'synchronized'} at ${tag}.`,
);
