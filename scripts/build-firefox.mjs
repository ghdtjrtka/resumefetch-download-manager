/**
 * Firefox build: derives dist/firefox from the single Chromium source tree.
 *
 * The extension source is shared verbatim between browsers; only the manifest
 * differs (Firefox MV3 has no `service_worker` and no `offscreen` permission ?? * the background is an event page that hosts offscreen.html as an iframe).
 * Run: node scripts/build-firefox.mjs
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--out')) {
  throw new Error('Usage: node scripts/build-firefox.mjs [--out <new-output-directory>]');
}
const outputRoot = args.length ? resolve(args[1]) : join(root, 'dist');
const out = join(outputRoot, 'firefox');

const chromeManifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

const { service_worker: serviceWorker, type } = chromeManifest.background;

const firefoxManifest = {
  ...chromeManifest,
  permissions: chromeManifest.permissions.filter((name) => name !== 'offscreen'),
  background: { scripts: [serviceWorker], type },
  browser_specific_settings: {
    gecko: {
      id: 'all-in-one-downloader@dldr.local',
      strict_min_version: '142.0',
      data_collection_permissions: { required: ['none'] },
    },
  },
};

// Chromium load-unpacked copy (dist/ext): same source, unmodified manifest.
const chromeOut = join(outputRoot, 'ext');
mkdirSync(chromeOut, { recursive: true });
cpSync(join(root, 'src'), join(chromeOut, 'src'), { recursive: true, force: true });
writeFileSync(join(chromeOut, 'manifest.json'), `${JSON.stringify(chromeManifest, null, 2)}\n`);
console.log(`chromium build written: ${chromeOut}`);

mkdirSync(out, { recursive: true });
cpSync(join(root, 'src'), join(out, 'src'), { recursive: true, force: true });
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(firefoxManifest, null, 2)}\n`);

console.log(`firefox build written: ${out}`);
