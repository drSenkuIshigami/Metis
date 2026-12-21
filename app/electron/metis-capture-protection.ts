import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE_NAME = 'metis-capture-protection.json';
let enabled: boolean | undefined;
let confirmationPending = false;
const supported = process.platform === 'win32';

const isEnabled = (): boolean => {
  if (!supported) return false;
  if (enabled !== undefined) return enabled;
  try {
    const value = JSON.parse(
      readFileSync(join(app.getPath('userData'), FILE_NAME), 'utf8'),
    ) as { enabled?: unknown };
    enabled = value.enabled !== false;
  } catch (error) {
    // Default off for new installations; retained but unreadable settings fail closed.
    enabled = (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return enabled;
};

const status = (): { supported: boolean; enabled: boolean } => ({
  supported,
  enabled: isEnabled(),
});

const apply = (win: BrowserWindow, value: boolean): void => {
  if (!win.isDestroyed()) win.setContentProtection(value);
};

export const initMetisCaptureProtection = (): void => {
  if (supported) {
    // This includes the main application, task widget, and auxiliary windows.
    app.on('browser-window-created', (_event, win) => {
      apply(win, isEnabled());
      win.on('show', () => apply(win, isEnabled()));
    });
    if (app.isReady())
      for (const win of BrowserWindow.getAllWindows()) apply(win, isEnabled());
  }
  ipcMain.handle('METIS_CAPTURE_PROTECTION_GET', status);
  ipcMain.handle('METIS_CAPTURE_PROTECTION_SET', async (event, value: unknown) => {
    if (
      !supported ||
      typeof value !== 'boolean' ||
      event.senderFrame !== event.sender.mainFrame ||
      confirmationPending
    ) {
      throw new Error('Invalid screen capture protection request.');
    }
    if (value === isEnabled()) return status();
    confirmationPending = true;
    try {
      // Plugins share the renderer, so a native confirmation prevents silent changes.
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: 'Metis screen capture protection',
        message: value
          ? 'Protect Metis from screenshots and screen recording?'
          : 'Allow screen capture of Metis again?',
        detail: value
          ? 'Supported capture tools will exclude or blank Metis windows.'
          : 'Metis windows may appear in screenshots, recordings and screen shares.',
        buttons: ['Cancel', value ? 'Protect screen' : 'Allow capture'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return status();
      const previous = isEnabled();
      const path = join(app.getPath('userData'), FILE_NAME);
      try {
        for (const win of BrowserWindow.getAllWindows()) apply(win, value);
        writeFileSync(path + '.tmp', JSON.stringify({ enabled: value }), { mode: 0o600 });
        renameSync(path + '.tmp', path);
        enabled = value;
      } catch (error) {
        for (const win of BrowserWindow.getAllWindows()) apply(win, previous);
        throw error;
      }
      return status();
    } finally {
      confirmationPending = false;
    }
  });
};
