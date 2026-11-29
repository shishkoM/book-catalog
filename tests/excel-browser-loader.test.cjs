'use strict';
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

test('Excel browser harness resolves the CI dependency prefix without launching a browser', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-excel-loader-'));
  try {
    const modules = path.join(directory, '.ci-deps', 'node_modules');
    fs.mkdirSync(path.join(modules, 'playwright'), { recursive: true });
    fs.writeFileSync(path.join(modules, 'playwright', 'index.js'), "module.exports={chromium:{fixture:'ci-prefix',launch(){throw new Error('Browser must not launch in this test');}}};");
    const script = `
      const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
      const { createRequire } = require('node:module');
      const file = process.argv[1], source = fs.readFileSync(file, 'utf8');
      const start = source.indexOf('(async () => {');
      assert.ok(start > 0, 'Locate browser entry point without running it');
      const context = { require: createRequire(file), process };
      vm.runInNewContext(source.slice(0, start) + '\\nglobalThis.loadedChromium = chromium;', context);
      assert.equal(context.loadedChromium.fixture, 'ci-prefix');
    `;
    execFileSync(process.execPath, ['-e', script, path.join(__dirname, 'excel-browser.cjs')], {
      env: { ...process.env, NODE_PATH: '', CODEX_PRIMARY_RUNTIME_NODE_MODULES: modules }, stdio: 'pipe',
    });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
