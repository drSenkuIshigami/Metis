import { app, dialog, ipcMain } from 'electron';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { quitApp } from './various-shared';
import { getWin } from './main-window';

const supported =
  process.platform === 'win32' &&
  !process.argv.some((arg) => arg.includes('--user-data-dir='));
const root = app.getPath('userData');
// Keep named profiles outside the default profile's renderer-accessible data root.
const directory = join(dirname(root), `${basename(root)}-profiles`);
const selectionFile = join(directory, 'active-profile');
const wifiSettings = join(directory, 'wifi-profiles.json');
const validDevice = (id: unknown): id is string =>
  typeof id === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(id);
const readWifiSettings = (): {
  deviceId: string;
  wifiProfiles: Record<string, string[]>;
} => {
  try {
    const data = JSON.parse(readFileSync(wifiSettings, 'utf8'));
    if (
      !validDevice(data.deviceId) ||
      !data.wifiProfiles ||
      Object.entries(data.wifiProfiles).some(
        ([id, names]) =>
          !validDevice(id) || !Array.isArray(names) || !names.every(validName),
      )
    )
      throw new Error('Invalid Wi-Fi profile settings.');
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const data = { deviceId: randomBytes(16).toString('hex'), wifiProfiles: {} };
    saveWifiSettings(data);
    return data;
  }
};
const saveWifiSettings = (data: ReturnType<typeof readWifiSettings>): void => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(wifiSettings + '.tmp', JSON.stringify(data), 'utf8');
  renameSync(wifiSettings + '.tmp', wifiSettings);
};
export const getWifiDeviceId = (): string | undefined =>
  supported ? readWifiSettings().deviceId : undefined;
const defaultProfile = 'Default';
const validName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name === name.trim() &&
  /^[a-z0-9][a-z0-9 _-]{0,39}$/i.test(name) &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
let active = defaultProfile;
let removing = false;

export const getActiveMetisProfile = (): string => active;

export const applyMetisProfile = (): void => {
  if (!supported) return;
  mkdirSync(directory, { recursive: true });
  try {
    const selected = readFileSync(selectionFile, 'utf8').trim();
    if (!validName(selected)) throw new Error('Invalid active Metis profile.');
    active = selected;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (active !== defaultProfile) {
    const profilePath = join(directory, active);
    mkdirSync(profilePath, { recursive: true });
    app.setPath('userData', profilePath);
    app.setPath('sessionData', profilePath);
    app.setAppLogsPath();
  }
};

const namedProfiles = (): string[] =>
  readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        validName(entry.name) &&
        entry.name.toLowerCase() !== defaultProfile.toLowerCase(),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

export const initMetisProfiles = (): void => {
  ipcMain.handle('METIS_PROFILES_GET', (event) => {
    if (
      event.sender !== getWin().webContents ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error('Invalid profile request.');
    if (!supported) return { supported: false, active, profiles: [defaultProfile] };
    mkdirSync(directory, { recursive: true });
    return {
      supported: true,
      active,
      profiles: [defaultProfile, ...namedProfiles()],
      wifiProfiles: readWifiSettings().wifiProfiles,
    };
  });
  ipcMain.handle(
    'METIS_WIFI_PROFILES_SET',
    (event, deviceId: unknown, profiles: unknown) => {
      if (
        !supported ||
        event.sender !== getWin().webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        !validDevice(deviceId) ||
        !Array.isArray(profiles) ||
        !profiles.every(validName)
      )
        throw new Error('Invalid Wi-Fi profile selection.');
      const data = readWifiSettings();
      data.wifiProfiles[deviceId] = [...new Set(profiles)];
      saveWifiSettings(data);
    },
  );
  ipcMain.handle('METIS_PROFILE_REMOVE', async (event, requested: unknown) => {
    const win = getWin();
    if (
      removing ||
      !supported ||
      event.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !validName(requested) ||
      requested.toLowerCase() === active.toLowerCase() ||
      !namedProfiles().includes(requested)
    )
      throw new Error('Only inactive named profiles can be removed.');
    removing = true;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Cancel', 'Remove profile'],
        defaultId: 0,
        cancelId: 0,
        message: `Remove “${requested}” from this device?`,
        detail:
          'This permanently deletes its local tasks, settings, backups and Wi-Fi pairings. Other devices keep their copies.',
      });
      if (response !== 1 || !namedProfiles().includes(requested)) return false;
      await rm(join(directory, requested), { recursive: true, maxRetries: 2 });
      const settings = readWifiSettings();
      for (const [id, names] of Object.entries(settings.wifiProfiles)) {
        settings.wifiProfiles[id] = names.filter(
          (name) => name.toLowerCase() !== requested.toLowerCase(),
        );
      }
      saveWifiSettings(settings);
      return true;
    } finally {
      removing = false;
    }
  });
  ipcMain.handle('METIS_PROFILE_SWITCH', (event, requested: unknown) => {
    if (
      !supported ||
      event.sender !== getWin().webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !validName(requested) ||
      removing
    )
      throw new Error('Invalid profile request.');
    const name = requested.trim();
    const existing =
      name.toLowerCase() === defaultProfile.toLowerCase()
        ? defaultProfile
        : (readdirSync(directory, { withFileTypes: true }).find(
            (entry) =>
              entry.isDirectory() && entry.name.toLowerCase() === name.toLowerCase(),
          )?.name ?? name);
    if (existing === active) return;
    if (existing !== defaultProfile)
      mkdirSync(join(directory, existing), { recursive: true });
    writeFileSync(selectionFile + '.tmp', existing, 'utf8');
    renameSync(selectionFile + '.tmp', selectionFile);
    const portable = process.env.PORTABLE_EXECUTABLE_FILE;
    app.relaunch(portable ? { execPath: portable, args: [] } : undefined);
    quitApp();
  });
};
