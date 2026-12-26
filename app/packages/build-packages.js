#!/usr/bin/env node

// eslint-env node, es2021

const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { ensurePluginDeps } = require('./plugin-dev/scripts/install-deps');

function getParallelism() {
  const raw = Number.parseInt(process.env.METIS_BUILD_JOBS || '', 10);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return Math.max(
    1,
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length || 1,
  );
}

async function runPool(items, concurrency, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

const execAsync = promisify(exec);

// Colors for console output
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function log(message, color = '') {
  console.log(`${color}${message}${colors.reset}`);
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function getPlugins() {
  const pluginDevDir = path.join(__dirname, 'plugin-dev');
  const entries = await fs.readdir(pluginDevDir, { withFileTypes: true });

  const plugins = [];

  // Build sync-core before shared-schema. shared-schema re-exports generic
  // vector-clock algorithms from sync-core, while sync-core must not import
  // shared-schema; the sync core stays domain-agnostic.
  plugins.push({
    name: 'sync-core',
    path: 'packages/sync-core',
    buildCommand: 'npm run build',
    skipCopy: true,
  });

  // Provider contracts and implementations depend on public sync-core exports
  // but must stay outside the core package boundary.
  plugins.push({
    name: 'sync-providers',
    path: 'packages/sync-providers',
    buildCommand: 'npm run build',
    skipCopy: true,
  });

  // Add shared-schema after sync-core as it's needed for app/server type resolution.
  plugins.push({
    name: 'shared-schema',
    path: 'packages/shared-schema',
    buildCommand: 'npm run build',
    skipCopy: true,
  });

  // Add plugin-api as it's a dependency for plugins
  plugins.push({
    name: 'plugin-api',
    path: 'packages/plugin-api',
    buildCommand: 'npm run build',
    skipCopy: true,
  });

  // Add vite-plugin as it's a build dependency
  plugins.push({
    name: 'vite-plugin',
    path: 'packages/vite-plugin',
    buildCommand: 'npm run build',
    skipCopy: true,
  });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const pluginPath = path.join(pluginDevDir, entry.name);
      const packageJsonPath = path.join(pluginPath, 'package.json');

      try {
        await fs.access(packageJsonPath);
        const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8'));

        // Skip boilerplate and the issue-provider helper (bundled into plugins)
        if (
          entry.name === 'boilerplate-solid-js' ||
          entry.name === 'issue-provider-kit'
        ) {
          continue;
        }

        const buildScript = packageJson.scripts && packageJson.scripts.build;
        // Check if it's a real build script or just a placeholder
        const hasRealBuildScript =
          buildScript && !buildScript.includes("echo 'No build needed");

        // Read manifest.json to check for additional files (e.g., config schema)
        const files = ['manifest.json', 'plugin.js', 'icon.svg'];
        const requiredFiles = [...files];
        // manifest.json may live at the root or inside src/
        const manifestCandidates = [
          path.join(pluginPath, 'manifest.json'),
          path.join(pluginPath, 'src', 'manifest.json'),
        ];
        let manifestRead = false;
        for (const manifestPath of manifestCandidates) {
          try {
            const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
            manifestRead = true;
            if (manifest.iFrame !== false) {
              files.push('index.html');
              requiredFiles.push('index.html');
            }
            if (manifest.jsonSchemaCfg) {
              files.push(manifest.jsonSchemaCfg);
              requiredFiles.push(manifest.jsonSchemaCfg);
            }
            if (manifest.i18n?.languages) {
              for (const lang of manifest.i18n.languages) {
                requiredFiles.push(`i18n/${lang}.json`);
              }
            }
            break;
          } catch {
            // Try next candidate
          }
        }
        if (!manifestRead) {
          // No manifest.json found — assume index.html is needed
          files.push('index.html');
          requiredFiles.push('index.html');
        }

        plugins.push({
          name: entry.name,
          path: `packages/plugin-dev/${entry.name}`,
          buildCommand: hasRealBuildScript ? 'npm run build' : undefined,
          files,
          requiredFiles,
          sourcePath: hasRealBuildScript ? 'dist' : undefined,
        });
      } catch (e) {
        // Not a package, skip
      }
    }
  }

  return plugins;
}

async function ensureDir(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    // Directory might already exist
  }
}

async function copyFile(src, dest) {
  try {
    // console.log(`Copying ${src} to ${dest}`);
    await fs.copyFile(src, dest);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      log(`  ❌ Missing expected file: ${path.basename(src)} (path: ${src})`, colors.red);
      // We want to fail if a file is missing
      throw new Error(`Missing expected file: ${path.basename(src)}`);
    } else {
      log(`  ❌ Failed to copy ${path.basename(src)}: ${error.message}`, colors.red);
      throw error;
    }
  }
}

async function buildPlugin(plugin) {
  const startTime = Date.now();
  log(`\n📦 Processing ${plugin.name}...`, colors.cyan);

  try {
    // Check if plugin directory exists
    const pluginPath = path.resolve(plugin.path);
    try {
      await fs.access(pluginPath);
    } catch {
      throw new Error(`Plugin directory not found: ${plugin.path}`);
    }

    // Run build command if specified
    if (plugin.buildCommand) {
      log(`  Building...`, colors.yellow);
      await execAsync(`cd "${pluginPath}" && ${plugin.buildCommand}`);
    }

    // Copy files to assets if not skipped
    if (!plugin.skipCopy) {
      const targetDir = path.join('src/assets/bundled-plugins', plugin.name);
      await fs.rm(targetDir, { recursive: true, force: true });
      await ensureDir(targetDir);

      const filesToCopy = plugin.files || [];

      // Prefer dist if it exists, otherwise fall back to plugin root (for simple plugins)
      const preferredSourcePath = plugin.sourcePath
        ? path.join(pluginPath, plugin.sourcePath)
        : path.join(pluginPath, 'dist');
      const distExists = await pathExists(preferredSourcePath);
      const sourcePath = distExists ? preferredSourcePath : pluginPath;

      const requiredFiles = plugin.requiredFiles || filesToCopy;
      const missingFiles = [];

      if (distExists) {
        // Copy the full dist to preserve all chunks/assets
        await fs.cp(sourcePath, targetDir, { recursive: true });
      } else {
        // Simple plugins: copy listed files from the root
        for (const file of filesToCopy) {
          const src = path.join(sourcePath, file);
          const dest = path.join(targetDir, file);
          try {
            if (!(await copyFile(src, dest))) {
              missingFiles.push(file);
            }
          } catch (e) {
            throw e;
          }
        }

        // Copy i18n directory if it exists
        const i18nSrc = path.join(sourcePath, 'i18n');
        if (await pathExists(i18nSrc)) {
          const i18nDest = path.join(targetDir, 'i18n');
          await fs.cp(i18nSrc, i18nDest, { recursive: true });
        }
      }

      // Validate required files exist after copy
      for (const file of requiredFiles) {
        const dest = path.join(targetDir, file);
        if (!(await pathExists(dest))) {
          missingFiles.push(file);
        }
      }

      if (missingFiles.length) {
        throw new Error(
          `Missing required asset(s) for ${plugin.name}: ${missingFiles.join(', ')}`,
        );
      }

      if (distExists) {
        log(`  ✅ Copied dist to assets (${plugin.name})`, colors.green);
      } else {
        log(
          `  ✅ Copied ${filesToCopy.length}/${filesToCopy.length} files to assets`,
          colors.green,
        );
      }
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    log(`✅ ${plugin.name} completed (${duration}s)`, colors.green);

    return { plugin: plugin.name, success: true, duration };
  } catch (error) {
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    log(`❌ ${plugin.name} failed: ${error.message} (${duration}s)`, colors.red);
    return { plugin: plugin.name, success: false, error: error.message, duration };
  }
}

async function buildAll() {
  const jobs = getParallelism();
  log(`🚀 Building all packages (parallel jobs: ${jobs})...`, colors.bright);
  const startTime = Date.now();

  const plugins = await getPlugins();
  const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]));
  const wave1Names = ['sync-core', 'plugin-api', 'vite-plugin'];
  const wave2Names = ['sync-providers', 'shared-schema'];
  const coreNames = new Set([...wave1Names, ...wave2Names]);

  const wave1 = wave1Names.map((name) => byName.get(name)).filter(Boolean);
  const wave2 = wave2Names.map((name) => byName.get(name)).filter(Boolean);
  const pluginPackages = plugins.filter((plugin) => !coreNames.has(plugin.name));

  // Wave 1: independent core packages (sync-core, plugin-api, vite-plugin).
  const results = [...(await runPool(wave1, jobs, buildPlugin))];
  const wave1Failed = results.some((r) => !r.success);

  // Wave 2: packages that depend on sync-core (sync-providers, shared-schema).
  if (!wave1Failed && wave2.length) {
    results.push(...(await runPool(wave2, jobs, buildPlugin)));
  }

  // Install plugin-dev workspace deps once after plugin-api and vite-plugin
  // have built dist/ (npm < 9.4 copies file: links instead of symlinking).
  const prereqsReady =
    !wave1Failed &&
    results
      .filter((r) => r.plugin === 'plugin-api' || r.plugin === 'vite-plugin')
      .every((r) => r.success);
  if (prereqsReady && pluginPackages.length) {
    ensurePluginDeps({ log: (msg) => log(msg, colors.yellow) });
    // Wave 3: every plugin builds into its own dist/ and bundled-plugins/<name>.
    results.push(...(await runPool(pluginPackages, jobs, buildPlugin)));
  }

  // Summary
  const totalDuration = ((Date.now() - startTime) / 1000).toFixed(1);
  const successful = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;

  log('\n📊 Build Summary:', colors.bright);
  log(`  Total packages: ${plugins.length}`);
  log(`  Successful: ${successful}`, colors.green);
  if (failed > 0) {
    log(`  Failed: ${failed}`, colors.red);
    results
      .filter((r) => !r.success)
      .forEach((r) => {
        log(`    - ${r.plugin}: ${r.error}`, colors.red);
      });
  }
  log(`  Total time: ${totalDuration}s`);

  if (failed > 0) {
    process.exit(1);
  }
}

// Run if called directly
if (require.main === module) {
  buildAll().catch((error) => {
    log(`\n❌ Build failed: ${error.message}`, colors.red);
    process.exit(1);
  });
}

module.exports = { buildAll };
