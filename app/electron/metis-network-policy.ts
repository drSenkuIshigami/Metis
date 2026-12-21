import { permitsRestrictedNetworkUrl } from './metis-network-url';
import { app, dialog, ipcMain, Session, WebContents } from 'electron';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { matchesMetisWifiHost } from './metis-wifi-host';

const FILE_NAME = 'metis-network-policy.json';
let restricted: boolean | undefined;
let confirmationPending = false;
const sessions = new Map<Session, Set<WebContents>>();
const errorMessage = 'Internet access is disabled in Metis Local Network Only mode.';

export const isMetisLocalNetworkOnly = (): boolean => {
  if (restricted !== undefined) return restricted;
  try {
    const value = JSON.parse(
      readFileSync(join(app.getPath('userData'), FILE_NAME), 'utf8'),
    ) as { restricted?: unknown };
    restricted = value.restricted !== false;
  } catch (error) {
    // New installs are online. An unreadable existing preference fails closed.
    restricted = (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return restricted;
};

export const requireMetisInternet = (): void => {
  if (isMetisLocalNetworkOnly()) throw new Error(errorMessage);
};

export const isMetisNetworkUrlAllowed = (url: string, appOrigin?: string): boolean =>
  !isMetisLocalNetworkOnly() ||
  permitsRestrictedNetworkUrl(url, matchesMetisWifiHost, appOrigin);

const applySessionPolicy = async (
  session: Session,
  contents: Set<WebContents>,
): Promise<void> => {
  const localOnly = isMetisLocalNetworkOnly();
  for (const webContents of contents) {
    if (!webContents.isDestroyed())
      webContents.setWebRTCIPHandlingPolicy(
        localOnly ? 'disable_non_proxied_udp' : 'default',
      );
  }
  // Additional egress guard for Chromium paths outside standard HTTP interception.
  // Exact request filtering still controls access to LAN destinations.
  await session.setProxy(
    localOnly
      ? {
          mode: 'fixed_servers',
          proxyRules: 'http=127.0.0.1:1;https=127.0.0.1:1;socks=127.0.0.1:1',
          proxyBypassRules: 'localhost;127.0.0.1;10.0.0.0/8;172.16.0.0/12;192.168.0.0/16',
        }
      : { mode: 'system' },
  );
  await session.closeAllConnections();
};

export const installMetisNetworkPolicy = async (
  contents: WebContents,
  appOrigin?: string,
): Promise<void> => {
  const session = contents.session;
  let windows = sessions.get(session);
  if (!windows) {
    windows = new Set();
    sessions.set(session, windows);
    session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isMetisNetworkUrlAllowed(details.url, appOrigin) });
    });
  }
  windows.add(contents);
  contents.once('destroyed', () => windows.delete(contents));
  if (isMetisLocalNetworkOnly()) await applySessionPolicy(session, windows);
};

export const initMetisNetworkPolicyIpc = (): void => {
  ipcMain.handle('METIS_NETWORK_POLICY_GET', () => isMetisLocalNetworkOnly());
  ipcMain.handle('METIS_NETWORK_POLICY_SET', async (event, value: unknown) => {
    if (
      typeof value !== 'boolean' ||
      event.senderFrame !== event.sender.mainFrame ||
      confirmationPending
    )
      throw new Error('Invalid network policy request.');
    if (value === isMetisLocalNetworkOnly()) return value;
    confirmationPending = true;
    try {
      // Plugins share the renderer context. A native confirmation is necessary
      // before granting internet access, even if a plugin calls this API.
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        title: 'Metis network access',
        message: value
          ? 'Restrict Metis to local Wi-Fi synchronization?'
          : 'Allow Metis to access the internet again?',
        detail: value
          ? 'Online integrations, plugin downloads and native plugin scripts will be blocked.'
          : 'Installed plugins and online integrations will be able to make network requests again.',
        buttons: ['Cancel', value ? 'Restrict network' : 'Allow internet'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response !== 1) return isMetisLocalNetworkOnly();
      const path = join(app.getPath('userData'), FILE_NAME);
      writeFileSync(path + '.tmp', JSON.stringify({ restricted: value }), {
        mode: 0o600,
      });
      renameSync(path + '.tmp', path);
      restricted = value;
      await Promise.all(
        [...sessions].map(([session, contents]) => applySessionPolicy(session, contents)),
      );
      return restricted;
    } finally {
      confirmationPending = false;
    }
  });
};
