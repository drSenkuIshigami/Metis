import { Injectable } from '@angular/core';
import { registerPlugin } from '@capacitor/core';
import type {
  MetisSyncTargetScope,
  MetisWifiPairing,
} from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';
import {
  ScopedDeliveryAcknowledgement,
  ScopedDeliveryEnvelope,
} from './scoped-project-delivery-store.service';

interface ConnectionBase {
  scope: MetisSyncTargetScope;
  targetKey: string;
}
export type ScopedWifiConnection = ConnectionBase &
  ({ role: 'pc'; url: string; password: string } | { role: 'phone'; hostId: string });

const wifi = registerPlugin<{
  connectScopedHost(options: {
    host: MetisWifiPairing;
    scope: MetisSyncTargetScope;
  }): Promise<{ hostId: string; scope: MetisSyncTargetScope; targetKey: string }>;
  scopedDeliveryRequest(options: {
    hostId: string;
    targetId: string;
    revision: number;
    route: string;
    body?: string;
  }): Promise<{ status: number; data: string }>;
}>('MetisWifi');

const checkedUrl = (raw: string): URL => {
  const url = new URL(raw);
  const parts = url.hostname.split('.').map(Number);
  const privateAddress =
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) &&
    parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) &&
    (parts[0] === 10 ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31));
  if (
    !privateAddress ||
    url.protocol !== 'https:' ||
    url.port !== '2347' ||
    url.pathname !== '/' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid scoped Wi-Fi host URL');
  return url;
};

const assertScope = (scope: MetisSyncTargetScope): void => {
  if (
    !/^[a-f0-9]{32}$/.test(scope.targetId) ||
    !Number.isSafeInteger(scope.revision) ||
    scope.revision < 1 ||
    !Array.isArray(scope.projectIds) ||
    !Array.isArray(scope.pluginIds)
  )
    throw new Error('Invalid scoped Wi-Fi target');
  if (scope.pluginIds.length) throw new Error('Selective plugin data is not ready');
};

const ackIdentity = (
  value: ScopedDeliveryAcknowledgement,
): ScopedDeliveryAcknowledgement => ({
  targetId: value.targetId,
  revision: value.revision,
  sequence: value.sequence,
  messageId: value.messageId,
});

const assertIdentity = (
  scope: MetisSyncTargetScope,
  value: ScopedDeliveryAcknowledgement,
): void => {
  if (
    !value ||
    value.targetId !== scope.targetId ||
    value.revision !== scope.revision ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence < 1 ||
    typeof value.messageId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.messageId)
  )
    throw new Error('Invalid scoped Wi-Fi delivery response');
};

/** Dedicated mailbox transport. It never configures or invokes the ordinary
 * full-profile WebDAV provider. Android requests use the saved host-specific CA
 * and native relay credential; Windows requests use the pinned local host. */
@Injectable({ providedIn: 'root' })
export class ScopedWifiTransportService {
  async provisionPhone(
    host: MetisWifiPairing,
    scope: MetisSyncTargetScope,
  ): Promise<ScopedWifiConnection> {
    assertScope(scope);
    const connection = await wifi.connectScopedHost({ host, scope });
    if (
      connection.scope.targetId !== scope.targetId ||
      connection.scope.revision !== scope.revision ||
      !connection.targetKey
    )
      throw new Error('Unexpected scoped registration');
    return { role: 'phone', ...connection };
  }

  desktopConnection(host: MetisWifiPairing): ScopedWifiConnection {
    if (
      !host.scope ||
      !host.scopeTransportSupported ||
      host.workspaceId !== host.scope.targetId ||
      !/^[A-Za-z0-9_-]{40,128}$/.test(host.password) ||
      !/^[A-Za-z0-9_-]{40,128}$/.test(host.encryptKey)
    )
      throw new Error('Scoped Wi-Fi transport is unavailable');
    assertScope(host.scope);
    checkedUrl(host.url);
    return {
      role: 'pc',
      scope: host.scope,
      url: host.url,
      password: host.password,
      targetKey: host.encryptKey,
    };
  }

  async publish(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
  ): Promise<void> {
    assertIdentity(connection.scope, envelope);
    await this._request(
      connection,
      this._outbound(connection) + '/message',
      'PUT',
      envelope,
    );
  }

  async receive(
    connection: ScopedWifiConnection,
  ): Promise<ScopedDeliveryEnvelope | undefined> {
    const result = await this._request(
      connection,
      this._inbound(connection) + '/message',
      'GET',
    );
    if (result.value === null) return undefined;
    const envelope = result.value as ScopedDeliveryEnvelope;
    assertIdentity(connection.scope, envelope);
    if (typeof envelope.ciphertext !== 'string' || !envelope.ciphertext)
      throw new Error('Invalid encrypted scoped delivery');
    return envelope;
  }

  async readAcknowledgement(
    connection: ScopedWifiConnection,
  ): Promise<ScopedDeliveryAcknowledgement | undefined> {
    const result = await this._request(
      connection,
      this._outbound(connection) + '/ack',
      'GET',
    );
    if (result.value === null) return undefined;
    const acknowledgement = result.value as ScopedDeliveryAcknowledgement;
    assertIdentity(connection.scope, acknowledgement);
    return ackIdentity(acknowledgement);
  }

  async acknowledge(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
  ): Promise<void> {
    assertIdentity(connection.scope, envelope);
    await this._request(
      connection,
      this._inbound(connection) + '/ack',
      'POST',
      ackIdentity(envelope),
    );
  }

  private _outbound(connection: ScopedWifiConnection): string {
    return connection.role === 'pc' ? 'pc-to-phone' : 'phone-to-pc';
  }
  private _inbound(connection: ScopedWifiConnection): string {
    return connection.role === 'pc' ? 'phone-to-pc' : 'pc-to-phone';
  }

  private async _request(
    connection: ScopedWifiConnection,
    route: string,
    method: 'GET' | 'PUT' | 'POST',
    payload?: unknown,
  ): Promise<{ value?: unknown }> {
    assertScope(connection.scope);
    const { targetId, revision } = connection.scope;
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    let status: number;
    let data: string;
    if (connection.role === 'phone') {
      ({ status, data } = await wifi.scopedDeliveryRequest({
        hostId: connection.hostId,
        targetId,
        revision,
        route,
        ...(body === undefined ? {} : { body }),
      }));
    } else {
      const url = new URL(
        `metis-scoped/${targetId}/${revision}/${route}`,
        checkedUrl(connection.url),
      );
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Basic ${btoa(`metis:${connection.password}`)}`,
          ['Content-Type']: 'application/json',
        },
        body,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(20000),
      });
      status = response.status;
      data = await response.text();
    }
    if (status !== 200) throw new Error(`Scoped Wi-Fi delivery failed (${status})`);
    const result = JSON.parse(data) as { value?: unknown };
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      (method === 'GET' && !Object.hasOwn(result, 'value'))
    )
      throw new Error('Invalid scoped Wi-Fi delivery response');
    return result;
  }
}
