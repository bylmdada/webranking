const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const { getAppOptions, parseBoolean } = require('../src/app-options');

test('parseBoolean recognizes common truthy flags', () => {
  assert.equal(parseBoolean('true'), true);
  assert.equal(parseBoolean('1'), true);
  assert.equal(parseBoolean('YES'), true);
  assert.equal(parseBoolean('on'), true);
  assert.equal(parseBoolean('false'), false);
  assert.equal(parseBoolean(undefined), false);
});

test('getAppOptions enables dry-run from CLI flag', () => {
  const result = getAppOptions(['--dry-run'], {});

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.modules, ['audit']);
});

test('getAppOptions reads env module selection and dry-run flag', () => {
  const result = getAppOptions([], {
    RUN_MODULES: 'visit,indexnow',
    DRY_RUN: 'true',
  });

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.modules, ['visit', 'indexnow']);
});

test('getAppOptions keeps single-module CLI shortcuts', () => {
  const result = getAppOptions(['--search-only'], {
    RUN_MODULES: 'visit,indexnow',
    DRY_RUN: 'false',
  });

  assert.equal(result.dryRun, false);
  assert.deepEqual(result.modules, ['search']);
});

test('dry-run settings fail closed on typos and honour a --dry-run swallowed by npm', () => {
  assert.throws(() => getAppOptions([], { DRY_RUN: 'treu' }), /DRY_RUN/);
  assert.throws(() => getAppOptions(['--dry-run'], { DRY_RUN: 'treu' }), /DRY_RUN/);
  for (const value of ['', '0', 'no', 'OFF', 'false']) assert.equal(getAppOptions([], { DRY_RUN: value }).dryRun, false);
  assert.equal(getAppOptions([], { npm_config_dry_run: 'true' }).dryRun, true);
});

test('CLI exits non-zero on a DRY_RUN typo before any module runs', () => {
  const result = spawnSync(process.execPath, ['index.js', '--indexnow-only'], {
    cwd: path.join(__dirname, '..'),
    // An empty key and URL list keep this offline even if the validation regresses.
    env: { ...process.env, DRY_RUN: 'treu', INDEXNOW_API_KEY: '', INDEXNOW_URLS: '' },
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /DRY_RUN="treu"/);
  assert.doesNotMatch(result.stdout, /Modules:/);
});

test('module validation rejects typos and conflicting flags', () => {
  assert.throws(() => getAppOptions(['--unknown'], {}), /Unknown option/);
  assert.throws(() => getAppOptions(['--audit-only', '--search-only'], {}), /only one/);
  assert.throws(() => getAppOptions([], { RUN_MODULES: 'audti' }), /RUN_MODULES/);
  assert.deepEqual(getAppOptions([], { RUN_MODULES: 'audit,audit,indexnow' }).modules, ['audit', 'indexnow']);
});
