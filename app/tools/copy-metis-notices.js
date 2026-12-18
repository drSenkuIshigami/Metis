const fs = require('node:fs');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.dirname(appRoot);
const output = path.resolve(appRoot, process.argv[2]);
const destination = path.join(output, 'browser', 'assets', 'legal');
fs.mkdirSync(destination, { recursive: true });

for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'PRIVACY.md']) {
  fs.copyFileSync(path.join(repoRoot, file), path.join(destination, file));
}
for (const file of [
  'MPL-2.0.txt',
  'Apache-2.0.txt',
  'Open-Sans-OFL-1.1.txt',
  'Material-Symbols-Apache-2.0.txt',
]) {
  fs.copyFileSync(path.join(repoRoot, 'licenses', file), path.join(destination, file));
}
fs.copyFileSync(
  path.join(output, '3rdpartylicenses.txt'),
  path.join(destination, '3rdpartylicenses.txt'),
);
