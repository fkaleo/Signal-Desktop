// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };

assert(process.platform === 'darwin' && process.arch === 'arm64');
process.umask(0o077);
const qa = process.argv.includes('--qa');
const productName = qa ? 'Signal-VoiceLab-Fixtures' : 'Signal-VoiceLab';
const name = productName.toLowerCase();
const appId = `com.fkaleo.${name}`;
const output = `release/${name}`;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
mkdirSync('release/voice-config', { recursive: true });
mkdirSync(output, { recursive: true });

// Pack only staging defaults and our profile. Never inherit production.json,
// developer overrides, updater hooks or the Signal URL schemes.
const { buildCreation, buildExpiration } = JSON.parse(
  readFileSync('config/local-production.json', 'utf8')
);
writeFileSync(
  'release/voice-config/production.json',
  JSON.stringify({
    buildCreation,
    buildExpiration,
    storageProfile: productName.slice('Signal-'.length),
    updatesEnabled: false,
    disableProtocolRegistration: true,
    requireSafeStorage: true,
  })
);
const { asar, asarUnpack, files, afterPack, mac } = pkg.build;
const config = {
  appId,
  productName,
  directories: { output },
  asar,
  asarUnpack,
  afterPack,
  extraMetadata: {
    name,
    productName,
    main: 'isolated.cjs',
    version: pkg.version.replace('alpha', 'staging'),
    commit,
    environment: 'production',
  },
  mac: {
    icon: mac.icon,
    category: mac.category,
    identity: null,
    target: 'dir',
    helperBundleId: appId + '.helper',
  },
  files: [
    ...files.filter(
      file =>
        typeof file !== 'string' ||
        (!file.includes('SIGNAL_ENV') && file !== 'preload.bundle.cache')
    ),
    { from: 'release/voice-config', to: 'config', filter: ['production.json'] },
    { from: 'scripts/voice-notes', to: '.', filter: ['isolated.cjs'] },
  ],
  extraResources: [
    {
      from: 'release/tinyasr',
      to: '.',
      filter: ['voice-note-asr', 'tinyasr-GPL-3.0.txt'],
    },
    { from: 'scripts/voice-notes/notices.txt', to: 'tinyasr-notices.txt' },
    { from: 'LICENSE', to: 'AGPL-3.0.txt' },
  ],
};
const path = join(output, 'builder.json');
writeFileSync(path, JSON.stringify(config));
execFileSync(
  'pnpm',
  [
    'exec',
    'electron-builder',
    '--config',
    path,
    '--mac',
    'dir',
    '--arm64',
    '--publish',
    'never',
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_OPTIONS: '--import=tsx',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      SKIP_SIGNING_SCRIPT: '1',
    },
  }
);
const app = join(output, 'mac-arm64', productName + '.app');
const frameworks = join(app, 'Contents', 'Frameworks');
for (const file of readdirSync(frameworks)) {
  if (file.endsWith('.app')) {
    assert(file.startsWith(productName + ' Helper'));
    execFileSync('plutil', [
      '-replace',
      'CFBundleName',
      '-string',
      file.slice(0, -4),
      join(frameworks, file, 'Contents', 'Info.plist'),
    ]);
  }
}
execFileSync(
  'codesign',
  [
    '--force',
    '--sign',
    '-',
    '--identifier',
    appId + '.asr',
    join(app, 'Contents', 'Resources', 'voice-note-asr'),
  ],
  { stdio: 'inherit' }
);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], {
  stdio: 'inherit',
});
execFileSync('codesign', ['--verify', '--deep', '--strict', app], {
  stdio: 'inherit',
});
