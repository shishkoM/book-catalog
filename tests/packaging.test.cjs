'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const files = JSON.parse(fs.readFileSync(path.join(root, 'plugin-files.json'), 'utf8'));
const version = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).version;
const tracking = fs.readFileSync(path.join(root, 'script.js'), 'utf8').match(/const BUILD_TRACKING_ID\s*=\s*([1-9][0-9]*)\s*;/)[1];
const basename = `book-catalog-${version}-build${tracking}`;

test('installable archives are reproducible, verified and contain all runtime resources', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-package-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const build = destination => {
    const result = spawnSync('python3', ['scripts/build_plugin.py', '--output-dir', destination], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(path.join(destination, `${basename}.otzplugin`));
  };
  const first = build(path.join(temp, 'one')), second = build(path.join(temp, 'two'));
  assert.deepEqual(first, second, 'same source gives identical archive bytes');
  assert.deepEqual(first, fs.readFileSync(path.join(temp, 'one', `${basename}.zip`)));
  const inspect = spawnSync('python3', ['-c',
    'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps(z.namelist()))',
    path.join(temp, 'one', `${basename}.otzplugin`)], { encoding: 'utf8' });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.deepEqual(JSON.parse(inspect.stdout), files);
  assert.ok(files.includes('excel-worker.js') && files.includes('catalog-background.js') && files.includes('catalog-runtime.js'));
  assert.ok(files.every(file => !file.startsWith('tests/') && !file.startsWith('.git')));
});

test('packaging rejects an omitted lazy resource and inconsistent release versions', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-invalid-package-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(temp, 'scripts'));
  fs.copyFileSync(path.join(root, 'scripts/build_plugin.py'), path.join(temp, 'scripts/build_plugin.py'));
  for (const file of files) fs.copyFileSync(path.join(root, file), path.join(temp, file));
  const run = () => spawnSync('python3', ['scripts/build_plugin.py'], { cwd: temp, encoding: 'utf8' });
  fs.writeFileSync(path.join(temp, 'plugin-files.json'), JSON.stringify(files.filter(file => file !== 'excel-worker.js')));
  let result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Runtime resources omitted.*excel-worker/);
  assert.equal(fs.existsSync(path.join(temp, 'dist')), false);
  fs.writeFileSync(path.join(temp, 'plugin-files.json'), JSON.stringify(files));
  const manifest = JSON.parse(fs.readFileSync(path.join(temp, 'manifest.json')));
  manifest.version = '9.9.9';
  fs.writeFileSync(path.join(temp, 'manifest.json'), JSON.stringify(manifest));
  result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PLUGIN_RELEASE_VERSION disagree/);
});

test('GitHub build metadata matches the installed tracking number', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-build-id-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const output = path.join(temp, 'outputs');
  const result = spawnSync('python3', ['scripts/build_plugin.py', '--output-dir', temp], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: output }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(output, 'utf8'), `version=${version}\nbuild=${tracking}\npackage=${basename}.otzplugin\nchecksum=${basename}.sha256\n`);
  assert.ok(fs.existsSync(path.join(temp, basename + '.otzplugin')));
});
