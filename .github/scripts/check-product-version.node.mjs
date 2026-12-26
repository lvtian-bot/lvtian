import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = new URL('./check-product-version.mjs', import.meta.url);
const run = (entry, ...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });

test('product version gate accepts the checked-in aligned manifests', () => {
    const result = run(fileURLToPath(script));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^\d+\.\d+\.\d+\n$/);
});

test('product version gate rejects stale server versions, lockfiles and release tags', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'product-version-'));
    const entry = path.join(root, '.github/scripts/check-product-version.mjs');
    mkdirSync(path.dirname(entry), { recursive: true });
    mkdirSync(path.join(root, 'server'));
    copyFileSync(script, entry);
    const write = (file, value) => writeFileSync(path.join(root, file), JSON.stringify(value));
    mkdirSync(path.join(root, 'desktop'));
    write('desktop/package.json', {});
    write('desktop/package-lock.json', { packages: { '': {} } });
    write('package.json', { version: '1.2.3' });
    write('server/package.json', { version: '1.2.2' });
    write('server/package-lock.json', { version: '1.2.3', packages: { '': { version: '1.2.3' } } });
    assert.match(run(entry).stderr, /Product version mismatch/);
    assert.equal(run(entry).status, 1);
    write('server/package.json', { version: '1.2.3' });
    assert.equal(run(entry, 'v1.2.3').status, 0);
    write('desktop/package.json', { version: '0.1.0' });
    assert.match(run(entry).stderr, /Desktop package must use/);
    write('desktop/package.json', {});
    write('desktop/package-lock.json', { packages: { '': { version: '0.1.0' } } });
    assert.match(run(entry).stderr, /Desktop package must use/);
    write('desktop/package-lock.json', { packages: { '': {} } });
    const badTag = run(entry, 'v1.2.2');
    assert.equal(badTag.status, 1);
    assert.match(badTag.stderr, /Release tag .* does not match/);
    write('server/package-lock.json', { version: '1.2.3', packages: { '': { version: '1.2.2' } } });
    assert.equal(run(entry).status, 1);
});
