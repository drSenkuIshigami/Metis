const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promises: fs } = require('node:fs');
const { join, resolve } = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const marker = 'host-build.sha256';

async function hashFiles(directory, hash, prefix = '') {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === marker) continue;
    const path = join(directory, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      await hashFiles(path, hash, name + '/');
    } else if (entry.isFile()) {
      const contents = await fs.readFile(path);
      hash.update(name + '\0' + contents.length + '\0');
      hash.update(contents);
    }
  }
}

async function verifyPackagedWifiHost(appOutDir) {
  const directory = resolve(appOutDir, 'resources', 'metis-wifi-host');
  const executable = join(directory, 'metis-wifi-host.exe');
  if (
    !(await fs.stat(executable)).isFile() ||
    !(await fs.stat(join(directory, '_internal'))).isDirectory()
  ) {
    throw new Error(
      'The Windows package is missing the Metis Wi-Fi host or its runtime libraries.',
    );
  }

  if (process.platform === 'win32') {
    const { stdout } = await run(executable, ['--help'], {
      cwd: directory,
      windowsHide: true,
      timeout: 60000,
    });
    if (!stdout.includes('--state') || !stdout.includes('--address')) {
      throw new Error('The packaged Metis Wi-Fi host failed its startup check.');
    }
  }

  const hash = createHash('sha256');
  await hashFiles(directory, hash);
  await fs.writeFile(join(directory, marker), hash.digest('hex'));
  console.log('[afterPack] Verified bundled Metis Wi-Fi host and runtime libraries');
}

module.exports = { verifyPackagedWifiHost };
