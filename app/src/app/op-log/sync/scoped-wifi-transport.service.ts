import { Injectable } from '@angular/core';
import { registerPlugin } from '@capacitor/core';
import type {
  MetisSyncTargetScope,
  MetisSyncTargetSummary,
  MetisScopedHostSummary,
  MetisWifiPairing,
  MetisScopeOffer,
} from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';
import {
  ScopedDeliveryAcknowledgement,
  ScopedDeliveryEnvelope,
} from './scoped-project-delivery-store.service';

interface ConnectionBase {
  scope: MetisSyncTargetScope;
  targetKey: string;
  bootstrapSource?: 'pc' | 'phone';
}
interface PhoneConnection extends ConnectionBase {
  hostId: string;
  bootstrapSource: 'pc' | 'phone';
  pendingScope?: MetisSyncTargetScope;
  previousScope?: MetisSyncTargetScope;
  revoked?: boolean;
}
export type ScopedWifiConnection = ConnectionBase &
  (
    | { role: 'pc'; url: string; password: string; relaySecret?: string }
    | {
        role: 'phone';
        hostId: string;
        pendingScope?: MetisSyncTargetScope;
        previousScope?: MetisSyncTargetScope;
        revoked?: boolean;
      }
  );

const wifi = registerPlugin<{
  connectScopedHost(options: {
    host: MetisWifiPairing;
    scope: MetisSyncTargetScope;
    bootstrapSource: 'pc' | 'phone';
  }): Promise<PhoneConnection>;
  listScopedHosts(): Promise<{ hosts: MetisScopedHostSummary[] }>;
  reviseScopedHost(options: {
    id: string;
    scope: MetisSyncTargetScope;
  }): Promise<{ scope: MetisSyncTargetScope; previousScope?: MetisSyncTargetScope }>;
  reconnectScopedHost(options: { id: string }): Promise<PhoneConnection>;
  acceptScopedRevision(options: {
    id: string;
    scope: MetisSyncTargetScope;
  }): Promise<PhoneConnection>;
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
  if (
    scope.pluginIds.length > 1000 ||
    new Set(scope.pluginIds).size !== scope.pluginIds.length ||
    scope.pluginIds.some((id) => typeof id !== 'string' || !id.length || id.length > 128)
  )
    throw new Error('Invalid scoped plugin selection');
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
    bootstrapSource: 'pc' | 'phone' = 'phone',
  ): Promise<ScopedWifiConnection> {
    assertScope(scope);
    const connection = await wifi.connectScopedHost({ host, scope, bootstrapSource });
    if (
      connection.scope.targetId !== scope.targetId ||
      connection.scope.revision !== scope.revision ||
      connection.bootstrapSource !== bootstrapSource ||
      !connection.targetKey
    )
      throw new Error('Unexpected scoped registration');
    return { role: 'phone', ...connection };
  }

  async listScopedHosts(): Promise<MetisScopedHostSummary[]> {
    return (await wifi.listScopedHosts()).hosts;
  }

  async revisePhoneTargetOnHost(
    id: string,
    nextScope: MetisSyncTargetScope,
  ): Promise<{ scope: MetisSyncTargetScope; previousScope?: MetisSyncTargetScope }> {
    assertScope(nextScope);
    const result = await wifi.reviseScopedHost({ id, scope: nextScope });
    assertScope(result.scope);
    return result;
  }

  async reconnectPhone(id: string): Promise<ScopedWifiConnection> {
    const connection = await wifi.reconnectScopedHost({ id });
    assertScope(connection.scope);
    if (connection.pendingScope) assertScope(connection.pendingScope);
    return { role: 'phone', ...connection };
  }

  async acceptPhoneRevision(
    id: string,
    nextScope: MetisSyncTargetScope,
  ): Promise<ScopedWifiConnection> {
    assertScope(nextScope);
    const connection = await wifi.acceptScopedRevision({ id, scope: nextScope });
    assertScope(connection.scope);
    return { role: 'phone', ...connection };
  }

  async prepareDesktopOffer(
    host: MetisWifiPairing,
    offer?: MetisScopeOffer,
  ): Promise<void> {
    if (!host.scopeTransportSupported || (host.workspaceId && !host.scope))
      throw new Error('This Wi-Fi host already has a full-profile workspace');
    if (offer) assertScope(offer.scope);
    const response = await fetch(new URL('metis-scoped-setup', checkedUrl(host.url)), {
      method: offer ? 'POST' : 'DELETE',
      headers: {
        Authorization: `Basic ${btoa(`metis:${host.password}`)}`,
        ['Content-Type']: 'application/json',
      },
      body: offer ? JSON.stringify(offer) : undefined,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    });
    if (response.status !== 200)
      throw new Error('Unable to update selected projects for this host');
  }

  async reviseDesktopScope(
    host: MetisWifiPairing,
    masterPassword: string,
    nextScope: MetisSyncTargetScope,
  ): Promise<MetisWifiPairing> {
    if (!host.scope || !host.scopeTransportSupported)
      throw new Error('Scoped Wi-Fi transport is unavailable');
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(masterPassword))
      throw new Error('Valid host authorization is required to revise target scope');
    assertScope(nextScope);
    if (
      nextScope.targetId !== host.scope.targetId ||
      nextScope.revision !== host.scope.revision + 1
    )
      throw new Error('Invalid scope revision transition');
    const response = await fetch(new URL('metis-relay/revise', checkedUrl(host.url)), {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`metis:${masterPassword}`)}`,
        ['Content-Type']: 'application/json',
      },
      body: JSON.stringify({ scope: nextScope }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
    });
    if (response.status !== 200)
      throw new Error(`Unable to revise target scope (${response.status})`);
    const updated = (await response.json()) as {
      scope?: MetisSyncTargetScope;
      scopeReady?: boolean;
    };
    if (!updated.scope || updated.scope.revision !== nextScope.revision)
      throw new Error('Unexpected scope revision response');
    return { ...host, scope: updated.scope, scopeReady: !!updated.scopeReady };
  }

  desktopTargetConnection(
    host: MetisWifiPairing,
    target: MetisSyncTargetSummary,
  ): ScopedWifiConnection {
    if (
      target.revoked ||
      !host.scopeTransportSupported ||
      target.workspaceId !== target.scope.targetId ||
      !target.password ||
      !/^[A-Za-z0-9_-]{40,128}$/.test(target.password) ||
      !/^[A-Za-z0-9_-]{40,128}$/.test(target.encryptKey)
    )
      throw new Error('Scoped Wi-Fi target is unavailable or revoked');
    assertScope(target.scope);
    checkedUrl(host.url);
    return {
      role: 'pc',
      scope: target.scope,
      url: host.url,
      password: target.password,
      relaySecret: target.relaySecret,
      targetKey: target.encryptKey,
      bootstrapSource: target.bootstrapSource ?? 'phone',
    };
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
      bootstrapSource: host.bootstrapSource ?? 'phone',
    };
  }

  async publish(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
    bootstrap = false,
  ): Promise<void> {
    assertIdentity(connection.scope, envelope);
    await this._request(
      connection,
      (bootstrap ? 'bootstrap' : this._outbound(connection)) + '/message',
      'PUT',
      envelope,
    );
  }

  async receive(
    connection: ScopedWifiConnection,
    bootstrap = false,
  ): Promise<ScopedDeliveryEnvelope | undefined> {
    const result = await this._request(
      connection,
      (bootstrap ? 'bootstrap' : this._inbound(connection)) + '/message',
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
    bootstrap = false,
  ): Promise<ScopedDeliveryAcknowledgement | undefined> {
    const result = await this._request(
      connection,
      (bootstrap ? 'bootstrap' : this._outbound(connection)) + '/ack',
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
    bootstrap = false,
  ): Promise<void> {
    assertIdentity(connection.scope, envelope);
    await this._request(
      connection,
      (bootstrap ? 'bootstrap' : this._inbound(connection)) + '/ack',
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

  private _pcAuth(
    connection: ScopedWifiConnection,
    method: 'GET' | 'PUT' | 'POST',
    route: string,
  ): string {
    if (connection.role !== 'pc') throw new Error('PC auth is only valid for PC role');
    const pcSends =
      (route === 'pc-to-phone/message' && method === 'PUT') ||
      (route === 'pc-to-phone/ack' && method === 'POST') ||
      (route === 'bootstrap/message' &&
        method === 'PUT' &&
        connection.bootstrapSource === 'pc');
    if (pcSends) {
      return `Basic ${btoa(`metis:${connection.password}`)}`;
    }
    return `Bearer ${connection.relaySecret ?? ''}`;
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
          Authorization: this._pcAuth(connection, method, route),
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
