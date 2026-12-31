import { initMetisProfiles } from './metis-profiles';
import { initMetisCaptureProtection } from './metis-capture-protection';
import { initMetisNetworkPolicyIpc } from './metis-network-policy';
import { ipcMain } from 'electron';
import { getWin } from './main-window';
import { setTaskWidgetLocalSecurityLocked } from './task-widget/task-widget';
import { log } from 'electron-log/main';
import { pluginNodeExecutor } from './plugin-node-executor';
import {
  initAppControlIpc,
  initAppDataIpc,
  initGlobalShortcutsIpc,
  initJiraIpc,
  initSystemIpc,
} from './ipc-handlers';
import { initClipboardImageHandlers } from './clipboard-image-handler';
import { initLocalRestApi } from './local-rest-api';
import { initMetisLocalAi, setLocalAiLocked } from './metis-local-ai';
import { initMetisWifiHost } from './metis-wifi-host';

export const initIpcInterfaces = (): void => {
  // Initialize plugin node executor (registers IPC handlers)
  // This is needed for plugins with nodeExecution permission
  // The constructor automatically sets up the IPC handlers
  log('Initializing plugin node executor');
  if (!pluginNodeExecutor) {
    log('Warning: Plugin node executor failed to initialize');
  }

  initAppDataIpc();
  initAppControlIpc();
  initMetisProfiles();
  initSystemIpc();
  initJiraIpc();
  initGlobalShortcutsIpc();
  initClipboardImageHandlers();
  initLocalRestApi();
  initMetisWifiHost();
  initMetisLocalAi();
  initMetisNetworkPolicyIpc();
  initMetisCaptureProtection();
  ipcMain.handle('METIS_LOCAL_SECURITY_LOCKED', (event, locked: unknown) => {
    if (
      event.sender !== getWin().webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      typeof locked !== 'boolean'
    ) {
      throw new Error('Invalid local security request.');
    }
    setTaskWidgetLocalSecurityLocked(locked);
    setLocalAiLocked(locked);
  });
};
