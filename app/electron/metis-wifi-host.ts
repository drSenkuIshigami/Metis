import { app, ipcMain } from 'electron';
import { ChildProcess, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { access, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { MetisWifiHost } from './shared-with-frontend/metis-wifi-sync.model';
import { getActiveMetisProfile } from './metis-profiles';

let child: ChildProcess | undefined;
let pending: Promise<MetisWifiHost> | undefined;
let address: string | undefined;
let host: MetisWifiHost | undefined;
let lastOrigin: string | undefined;

const selectAddress = (): string => {
  const interfaces = Object.entries(networkInterfaces()).filter(
    ([name]) => !/virtual|vmware|vethernet|loopback|tun|vpn|bluetooth/i.test(name),
  );
  interfaces.sort(
    ([a], [b]) => Number(/wifi|wi-fi|wlan/i.test(b)) - Number(/wifi|wi-fi|wlan/i.test(a)),
  );
  for (const [, entries] of interfaces) {
    const usable = entries?.find(
      (entry) =>
        entry.family === 'IPv4' &&
        !entry.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address),
    );
    if (usable) return usable.address;
  }
  throw new Error('Connect Windows to the same Wi-Fi or phone hotspot first.');
};

export const matchesMetisWifiHost = (url: string): boolean => {
  try {
    return !!host && !!lastOrigin && new URL(url).origin === lastOrigin;
  } catch {
    return false;
  }
};

export const verifyMetisWifiCertificate = (url: string, pem: string): boolean => {
  if (!host || !matchesMetisWifiHost(url)) return false;
  try {
    const leaf = new X509Certificate(pem);
    return (
      !!leaf.checkIP(new URL(url).hostname) &&
      leaf.fingerprint256.replaceAll(':', '').toLowerCase() === host.leafFingerprint &&
      Date.now() >= Date.parse(leaf.validFrom) &&
      Date.now() <= Date.parse(leaf.validTo)
    );
  } catch {
    return false;
  }
};

const prepareHostExecutable = async (): Promise<string> => {
  const packaged = join(process.resourcesPath, 'metis-wifi-host');
  const runtime = join(app.getPath('userData'), 'wifi-host-runtime');
  const marker = 'host-build.sha256';
  const executable = join(runtime, 'metis-wifi-host.exe');
  try {
    const expected = await readFile(join(packaged, marker), 'utf8');
    const installed = await readFile(join(runtime, marker), 'utf8').catch(() => '');
    const available = await access(executable).then(
      () => true,
      () => false,
    );
    if (installed !== expected || !available) {
      // Keep the program path stable across portable extraction directories and builds.
      // The sync data and private keys live separately in wifi-sync.
      await rm(runtime, { recursive: true, force: true });
      await cp(packaged, runtime, {
        recursive: true,
        filter: (source) => source !== join(packaged, marker),
      });
      await writeFile(join(runtime, marker), expected);
    }
    return executable;
  } catch {
    throw new Error(
      'The bundled Wi-Fi host could not be installed. Rebuild or download Metis again.',
    );
  }
};

const spawnHost = async (nextAddress: string): Promise<MetisWifiHost> => {
  const previous = child;
  if (previous && previous.exitCode === null && previous.signalCode === null) {
    await new Promise<void>((resolve) => {
      previous.once('exit', resolve);
      if (!previous.kill()) resolve();
    });
  }
  host = undefined;
  address = nextAddress;

  const executable = await prepareHostExecutable();
  const processHandle = spawn(
    executable,
    [
      '--state',
      join(app.getPath('userData'), 'wifi-sync'),
      '--address',
      nextAddress,
      '--profile',
      getActiveMetisProfile(),
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child = processHandle;
  return new Promise<MetisWifiHost>((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => {
      processHandle.kill();
      reject(
        new Error('The Wi-Fi host did not start. Check Windows Firewall and port 2347.'),
      );
    }, 30000);
    processHandle.stdout?.on('data', (data: Buffer) => {
      if (host || child !== processHandle) return;
      output += data.toString();
      const lines = output.split('\n');
      output = lines.pop() ?? '';
      const ready = lines.find((line) => line.startsWith('METIS_WIFI_READY '));
      if (!ready) return;
      try {
        const result = JSON.parse(
          ready.slice('METIS_WIFI_READY '.length),
        ) as MetisWifiHost;
        const ca = Buffer.from(result.ca, 'base64');
        if (
          result.url !== `https://${nextAddress}:2347/` ||
          createHash('sha256').update(ca).digest('hex') !== result.id ||
          !/^[0-9a-f]{64}$/.test(result.leafFingerprint)
        ) {
          throw new Error('Invalid Wi-Fi host response.');
        }
        host = result;
        lastOrigin = new URL(result.url).origin;
        output = '';
        clearTimeout(timeout);
        resolve(result);
      } catch {
        clearTimeout(timeout);
        processHandle.kill();
        reject(new Error('The Wi-Fi host could not initialize.'));
      }
    });
    processHandle.stderr?.resume();
    processHandle.on('error', () => {
      clearTimeout(timeout);
      if (child === processHandle) child = undefined;
      reject(new Error('Could not start the packaged Wi-Fi host.'));
    });
    processHandle.on('exit', () => {
      clearTimeout(timeout);
      if (child === processHandle) {
        child = undefined;
        host = undefined;
      }
      reject(new Error('The Wi-Fi host stopped.'));
    });
  });
};

const startHost = (): Promise<MetisWifiHost> => {
  if (pending) return pending;
  const nextAddress = selectAddress();
  if (child && host && address === nextAddress) return Promise.resolve(host);
  pending = spawnHost(nextAddress).finally(() => {
    pending = undefined;
  });
  return pending;
};

// A phone can register its canonical workspace after the QR code was rendered.
// Refresh the host metadata immediately before the desktop starts a sync.
const refreshWorkspace = async (pairing: MetisWifiHost): Promise<MetisWifiHost> => {
  if (!pairing.hubSupported) return pairing;
  const url = new URL('metis-relay/status', pairing.url);
  const ca = new X509Certificate(Buffer.from(pairing.ca, 'base64')).toString();
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        ca,
        timeout: 5000,
        headers: {
          Authorization: `Basic ${Buffer.from(`metis:${pairing.password}`).toString('base64')}`,
        },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 8192) req.destroy(new Error('Invalid workspace response.'));
        });
        response.on('end', () => {
          try {
            if (response.statusCode !== 200)
              throw new Error('Unable to check phone workspace.');
            const status = JSON.parse(body) as Pick<
              MetisWifiHost,
              | 'workspaceId'
              | 'encryptKey'
              | 'password'
              | 'scope'
              | 'scopeReady'
              | 'scopeTransportSupported'
              | 'scopeOffer'
              | 'bootstrapSource'
            >;
            if (
              status.workspaceId &&
              (!/^[a-f0-9]{32}$/.test(status.workspaceId) ||
                !/^[A-Za-z0-9_-]{40,128}$/.test(status.encryptKey) ||
                (status.scope && !/^[A-Za-z0-9_-]{40,128}$/.test(status.password)))
            )
              throw new Error('Invalid workspace response.');
            const updated = { ...pairing, ...status };
            if (host?.id === pairing.id) host = updated;
            resolve(updated);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Unable to check phone workspace.')));
    req.end();
  });
};

export const initMetisWifiHost = (): void => {
  ipcMain.handle('METIS_WIFI_HOST', async (event) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    return refreshWorkspace(await startHost());
  });
  app.on('before-quit', () => child?.kill());
};
