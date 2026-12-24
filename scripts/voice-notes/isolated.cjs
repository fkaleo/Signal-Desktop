// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// oxlint-disable typescript/no-var-requires -- Electron CommonJS entry point
// Runs before Signal imports anything that might open files or take a lock.
const { app } = require('electron');
const { mkdirSync, realpathSync, statSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const config = require('./config/production.json');

process.umask(0o077);
assert(app.isPackaged);
assert.match(app.getName(), /^Signal-VoiceLab(-Fixtures)?$/);
assert.equal(app.getName(), 'Signal-' + config.storageProfile);
assert.equal(config.storagePath, undefined);
assert.equal(config.updatesEnabled, false);
assert.equal(config.requireSafeStorage, true);
assert.equal(config.disableProtocolRegistration, true);
assert(!process.env.SIGNAL_TEST_INFRA_TEST);
const root = join(app.getPath('appData'), app.getName());
assert.equal(app.getPath('userData'), root);
function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assert.equal(realpathSync(path), path);
  const stat = statSync(path);
  assert.equal(stat.uid, process.getuid());
  // oxlint-disable-next-line no-bitwise
  assert.equal(stat.mode & 0o077, 0);
  return path;
}
app.setPath('userData', privateDirectory(root));
app.setPath('sessionData', privateDirectory(join(root, 'session')));
app.setPath('crashDumps', privateDirectory(join(root, 'crashes')));
app.setAppLogsPath(privateDirectory(join(root, 'logs')));
require('./bundles/main.js');
