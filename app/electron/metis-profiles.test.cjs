const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
require('ts-node/register/transpile-only');

test('profile removal requires confirmation and keeps the active, default and neighboring profiles', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metis-profile-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'Metis');
  const directory = root + '-profiles';
  for (const dir of [root, ...['Home', 'Work', 'Work-2'].map(name => path.join(directory, name))]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sample'), 'data');
  }
  fs.writeFileSync(path.join(directory, 'active-profile'), 'Home');
  const handlers = new Map();
  const frame = {};
  const sender = { mainFrame: frame };
  const event = { sender, senderFrame: frame };
  let response = 0;
  const electron = {
    app: { getPath: () => root, setPath() {}, setAppLogsPath() {} },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog: { showMessageBox: async () => ({ response }) },
  };
  const load = Module._load;
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  Module._load = (id, ...args) => {
    if (id === 'electron') return electron;
    if (id === './various-shared') return {};
    if (id === './main-window') return { getWin: () => ({ webContents: sender }) };
    return load(id, ...args);
  };
  try {
    const profiles = require('./metis-profiles.ts');
    profiles.applyMetisProfile();
    profiles.initMetisProfiles();
  } finally {
    Module._load = load;
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
  const remove = handlers.get('METIS_PROFILE_REMOVE');
  for (const name of ['Home', 'home', 'Default', '../Metis', 'Missing']) {
    await assert.rejects(remove(event, name));
  }
  await assert.rejects(remove({ ...event, senderFrame: {} }, 'Work'));
  const device = 'a'.repeat(32);
  handlers.get('METIS_WIFI_PROFILES_SET')(event, device, ['Work', 'Work-2']);
  assert.equal(await remove(event, 'Work'), false);
  assert.ok(fs.existsSync(path.join(directory, 'Work', 'sample')));
  response = 1;
  assert.equal(await remove(event, 'Work'), true);
  assert.ok(!fs.existsSync(path.join(directory, 'Work')));
  const info = handlers.get('METIS_PROFILES_GET')(event);
  assert.deepEqual(info.profiles, ['Default', 'Home', 'Work-2']);
  assert.deepEqual(info.wifiProfiles[device], ['Work-2']);
  assert.ok(fs.existsSync(path.join(root, 'sample')));
  assert.ok(fs.existsSync(path.join(directory, 'Home', 'sample')));
  assert.ok(fs.existsSync(path.join(directory, 'Work-2', 'sample')));
});
