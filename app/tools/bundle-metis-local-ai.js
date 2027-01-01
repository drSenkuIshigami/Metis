const { basename, join } = require('node:path');
const { createReadStream } = require('node:fs');
const { promises: fs } = require('node:fs');
const { statFile } = require('@electron/asar');
const { runtimes } = require('../electron/metis-local-ai-catalog');
const { fetchFile, saveVerified } = require('../electron/metis-local-ai-runtime');

// Cache verified archives outside the source tree. Package them intact so the
// app can check the same pinned hashes before extracting a runtime offline.
module.exports = async (appOutDir) => {
  const resources = join(appOutDir, 'resources');
  const asar = join(resources, 'app.asar');
  statFile(asar, join('node_modules', 'fflate', 'lib', 'node.cjs'));
  const target = join(resources, 'kairos-runtime');
  const cache = join(__dirname, '..', '..', 'Phase-0', 'kairos-runtime');
  const signal = AbortSignal.timeout(180000);
  for (const runtime of Object.values(runtimes)) {
    const name = basename(runtime.url);
    const cached = join(cache, name);
    if (!(await fs.stat(cached).catch(() => null))?.isFile()) {
      await saveVerified(
        cached,
        runtime,
        await fetchFile(runtime.url, signal, () => {}),
        signal,
        () => {},
      );
    }
    await saveVerified(
      join(target, name),
      runtime,
      createReadStream(cached),
      signal,
      () => {},
    );
  }
  await fs.copyFile(
    join(__dirname, '..', '..', 'licenses', 'llama.cpp-LICENSE.txt'),
    join(target, 'llama.cpp-LICENSE.txt'),
  );
  console.log('[afterPack] Verified fflate and bundled both Kairos runtimes');
};
