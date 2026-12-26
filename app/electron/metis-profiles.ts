import { app, ipcMain } from 'electron';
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
const defaultProfile = 'Default';
const validName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name === name.trim() &&
  /^[a-z0-9][a-z0-9 _-]{0,39}$/i.test(name) &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
let active = defaultProfile;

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

export const initMetisProfiles = (): void => {
  ipcMain.handle('METIS_PROFILES_GET', (event) => {
    if (
      event.sender !== getWin().webContents ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error('Invalid profile request.');
    if (!supported) return { supported: false, active, profiles: [defaultProfile] };
    mkdirSync(directory, { recursive: true });
    const profiles = readdirSync(directory, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          validName(entry.name) &&
          entry.name.toLowerCase() !== defaultProfile.toLowerCase(),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    return { supported: true, active, profiles: [defaultProfile, ...profiles] };
  });
  ipcMain.handle('METIS_PROFILE_SWITCH', (event, requested: unknown) => {
    if (
      !supported ||
      event.sender !== getWin().webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !validName(requested)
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
