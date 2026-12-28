import { app, ipcMain } from 'electron';
import { log } from 'electron-log/main';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { defaultRouteAddresses, lanAddresses } from './metis-wifi-address';
import { mergeWifiWorkspace } from './metis-wifi-workspace';
import { createHash, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { access, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  MetisSyncTargetScope,
  MetisScopeOffer,
  MetisSyncTargetSummary,
  MetisWifiHost,
} from './shared-with-frontend/metis-wifi-sync.model';
import { getActiveMetisProfile, getWifiDeviceId } from './metis-profiles';

let child: ChildProcess | undefined;
let pending: Promise<MetisWifiHost> | undefined;
let address: string | undefined;
let host: MetisWifiHost | undefined;
let masterPassword: string | undefined;
let lastOrigin: string | undefined;

const readDefaultRoutes = async (): Promise<string[]> => {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return [];
  const result = await promisify(execFile)(
    join(process.env.SystemRoot, 'System32', 'route.exe'),
    ['print', '-4', '0.0.0.0'],
    { windowsHide: true, timeout: 2000, encoding: 'utf8' },
  ).catch(() => undefined);
  return defaultRouteAddresses(result?.stdout ?? '');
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
  masterPassword = undefined;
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
      '--device-id',
      getWifiDeviceId() ?? '',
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
        masterPassword = result.password;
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
        masterPassword = undefined;
      }
      reject(new Error('The Wi-Fi host stopped.'));
    });
  });
};

const startHost = (requested?: string): Promise<MetisWifiHost> => {
  if (pending) return pending;
  pending = (async () => {
    const interfaces = networkInterfaces();
    const candidates = lanAddresses(interfaces, []);
    const current = candidates.find((candidate) => candidate.address === address);
    const adapters = current
      ? candidates
      : lanAddresses(interfaces, await readDefaultRoutes());
    const nextAddress = requested ?? current?.address ?? adapters[0]?.address;
    if (!nextAddress || !adapters.some((adapter) => adapter.address === nextAddress))
      throw new Error('Choose an available local IPv4 address.');
    const active =
      child && host && address === nextAddress ? host : await spawnHost(nextAddress);
    return { ...active, adapters };
  })().finally(() => {
    pending = undefined;
  });
  return pending;
};

// A phone can register its canonical workspace after the QR code was rendered.
// Refresh the host metadata immediately before the desktop starts a sync.
const refreshWorkspace = async (pairing: MetisWifiHost): Promise<MetisWifiHost> => {
  if (!pairing.hubSupported) return pairing;
  if (!masterPassword) throw new Error('Host master authorization unavailable.');
  const url = new URL('metis-relay/status', pairing.url);
  const ca = new X509Certificate(Buffer.from(pairing.ca, 'base64')).toString();
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        ca,
        timeout: 5000,
        headers: {
          Authorization: `Basic ${Buffer.from(`metis:${masterPassword}`).toString('base64')}`,
        },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 512 * 1024)
            req.destroy(new Error('Invalid workspace response.'));
        });
        response.on('end', () => {
          try {
            if (response.statusCode !== 200)
              throw new Error(`Wi-Fi workspace status failed (${response.statusCode}).`);
            const status = JSON.parse(body) as Pick<
              MetisWifiHost,
              | 'workspaceId'
              | 'phoneDeviceId'
              | 'lastPhonePollAgeSeconds'
              | 'phoneRelayStatus'
              | 'encryptKey'
              | 'password'
              | 'scope'
              | 'previousScope'
              | 'scopeReady'
              | 'scopeTransportSupported'
              | 'scopeOffer'
              | 'bootstrapSource'
              | 'revoked'
              | 'targetsCount'
            >;
            const updated = mergeWifiWorkspace(pairing, status);
            if (
              status.phoneRelayStatus &&
              status.phoneRelayStatus !== pairing.phoneRelayStatus
            ) {
              log(
                'Metis Wi-Fi phone relay status',
                status.phoneRelayStatus,
                'last poll age (seconds)',
                status.lastPhonePollAgeSeconds,
              );
            }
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

const postMasterJson = async <T>(
  pairing: MetisWifiHost,
  path: string,
  body: unknown,
  maxBytes = 65536,
  method: 'POST' | 'DELETE' = 'POST',
): Promise<T> => {
  if (!masterPassword) throw new Error('Host master authorization unavailable.');
  const url = new URL(path, pairing.url);
  const ca = new X509Certificate(Buffer.from(pairing.ca, 'base64')).toString();
  const payload = method === 'DELETE' ? '' : JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        ca,
        timeout: 10000,
        headers: {
          Authorization: `Basic ${Buffer.from(`metis:${masterPassword}`).toString('base64')}`,
          ['Content-Type']: 'application/json',
          ['Content-Length']: Buffer.byteLength(payload),
        },
      },
      (response) => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          raw += chunk;
          if (raw.length > maxBytes) req.destroy(new Error('Invalid host response.'));
        });
        response.on('end', () => {
          try {
            if (response.statusCode !== 200)
              throw new Error(`Host request rejected (${response.statusCode}).`);
            resolve(JSON.parse(raw) as T);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Wi-Fi host request timed out.')));
    req.write(payload);
    req.end();
  });
};

const reviseScope = async (
  pairing: MetisWifiHost,
  nextScope: MetisSyncTargetScope,
): Promise<MetisWifiHost> => {
  if (
    !nextScope ||
    !/^[a-f0-9]{32}$/.test(nextScope.targetId) ||
    !Number.isSafeInteger(nextScope.revision) ||
    nextScope.revision < 2 ||
    !Array.isArray(nextScope.projectIds) ||
    !nextScope.projectIds.length ||
    (pairing.scope &&
      pairing.scope.targetId === nextScope.targetId &&
      nextScope.revision !== pairing.scope.revision + 1)
  ) {
    throw new Error('Invalid scope revision transition.');
  }
  const status = await postMasterJson<Partial<MetisWifiHost>>(
    pairing,
    'metis-relay/revise',
    { scope: nextScope },
    8192,
  );
  if (!status.scope || status.scope.revision !== nextScope.revision)
    throw new Error('Unexpected scope revision response.');
  const updated = { ...pairing, ...status };
  if (
    host?.id === pairing.id &&
    (!pairing.scope || pairing.scope.targetId === nextScope.targetId)
  ) {
    host = updated;
  }
  return updated;
};

const listTargets = async (pairing: MetisWifiHost): Promise<MetisSyncTargetSummary[]> => {
  if (!pairing.hubSupported) return [];
  const data = await postMasterJson<{ targets?: MetisSyncTargetSummary[] }>(
    pairing,
    'metis-relay/targets',
    {},
    256 * 1024,
  );
  if (!Array.isArray(data.targets)) throw new Error('Invalid Wi-Fi target list.');
  return data.targets;
};

const revokeTarget = async (
  pairing: MetisWifiHost,
  targetId: string,
): Promise<{ targetId: string; revoked: boolean }> => {
  if (!/^[a-f0-9]{32}$/.test(targetId)) {
    throw new Error('Invalid target identifier.');
  }
  await postMasterJson(pairing, 'metis-relay/targets/revoke', { targetId }, 8192);
  if (host?.id === pairing.id && host.scope?.targetId === targetId) {
    host = { ...host, revoked: true, scopeReady: false };
  }
  return { targetId, revoked: true };
};

export const initMetisWifiHost = (): void => {
  ipcMain.handle('METIS_WIFI_CONFIGURED', async (event) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    // A standard sync click must not start the LAN server on an unpaired PC.
    const state = join(app.getPath('userData'), 'wifi-sync');
    const read = async (name: string): Promise<unknown> => {
      try {
        return JSON.parse(await readFile(join(state, name), 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return null;
      }
    };
    const workspace = (await read('phone-workspace.json')) as {
      workspaceId?: string;
      revoked?: boolean;
    } | null;
    if (workspace?.workspaceId && !workspace.revoked) return true;
    const targets = (await read('targets.json')) as Record<
      string,
      { revoked?: boolean }
    > | null;
    return Object.values(targets ?? {}).some((target) => !target.revoked);
  });
  ipcMain.handle('METIS_WIFI_HOST', async (event, requested?: string) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    return refreshWorkspace(await startHost(requested));
  });
  ipcMain.handle(
    'METIS_WIFI_REVISE_SCOPE',
    async (
      event,
      requestPayload:
        | MetisSyncTargetScope
        | { targetId: string; scope: MetisSyncTargetScope },
    ) => {
      if (event.senderFrame !== event.sender.mainFrame)
        throw new Error('Invalid sender.');
      const nextScope = 'scope' in requestPayload ? requestPayload.scope : requestPayload;
      if (
        'targetId' in requestPayload &&
        'scope' in requestPayload &&
        requestPayload.targetId !== nextScope.targetId
      ) {
        throw new Error('Scope target mismatch.');
      }
      const current = await refreshWorkspace(await startHost());
      return reviseScope(current, nextScope);
    },
  );
  ipcMain.handle('METIS_WIFI_SCOPE_OFFER', async (event, offer?: MetisScopeOffer) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    const current = await refreshWorkspace(await startHost());
    await postMasterJson(
      current,
      'metis-scoped-setup',
      offer,
      512 * 1024,
      offer ? 'POST' : 'DELETE',
    );
  });
  ipcMain.handle('METIS_WIFI_LIST_TARGETS', async (event) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    // Listing uses the host's administrative credential directly. A transient
    // workspace status failure must not prevent a phone-initiated import.
    return listTargets(await startHost());
  });
  ipcMain.handle('METIS_WIFI_REVOKE_TARGET', async (event, targetId: string) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    const current = await refreshWorkspace(await startHost());
    return revokeTarget(current, targetId);
  });
  ipcMain.handle('METIS_WIFI_DETACH_WORKSPACE', async (event) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid sender.');
    const current = await refreshWorkspace(await startHost());
    const status = await postMasterJson<Partial<MetisWifiHost>>(
      current,
      'metis-relay/detach-workspace',
      {},
      8192,
    );
    const updated: MetisWifiHost = {
      ...current,
      ...status,
      workspaceId: undefined,
      scope: undefined,
      previousScope: undefined,
      scopeReady: undefined,
      revoked: undefined,
    };
    if (host?.id === current.id) host = updated;
    return updated;
  });
  app.on('before-quit', () => child?.kill());
};
