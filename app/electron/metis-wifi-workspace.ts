import type { MetisWifiHost } from './shared-with-frontend/metis-wifi-sync.model';

/** A revoked registration is a valid status, with no usable credentials. */
export const mergeWifiWorkspace = (
  pairing: MetisWifiHost,
  status: Partial<MetisWifiHost>,
): MetisWifiHost => {
  const updated = { ...pairing, ...status };
  if (!status.workspaceId) return updated;
  if (
    !/^[a-f0-9]{32}$/.test(status.workspaceId) ||
    (status.scope && status.scope.targetId !== status.workspaceId)
  )
    throw new Error('Invalid workspace response.');
  if (status.revoked && status.scope) {
    return { ...updated, password: '', encryptKey: '', scopeReady: false };
  }
  if (
    !/^[A-Za-z0-9_-]{40,128}$/.test(status.encryptKey ?? '') ||
    (status.scope && !/^[A-Za-z0-9_-]{40,128}$/.test(status.password ?? ''))
  )
    throw new Error('Invalid workspace response.');
  return updated;
};
