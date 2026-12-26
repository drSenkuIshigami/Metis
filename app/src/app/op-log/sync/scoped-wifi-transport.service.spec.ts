import { ScopedWifiTransportService } from './scoped-wifi-transport.service';
import { MetisWifiPairing } from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';

describe('ScopedWifiTransportService', () => {
  const service = new ScopedWifiTransportService();
  const pairing: MetisWifiPairing = {
    v: 1,
    id: 'a'.repeat(64),
    workspaceId: 'b'.repeat(32),
    scopeTransportSupported: true,
    scopeReady: false,
    url: 'https://192.168.1.10:2347/',
    userName: 'metis',
    password: 'p'.repeat(43),
    encryptKey: 'k'.repeat(43),
    ca: 'paired',
    scope: {
      targetId: 'b'.repeat(32),
      revision: 1,
      name: 'Work',
      projectIds: ['work'],
      pluginIds: [],
    },
  };
  const message = {
    targetId: pairing.workspaceId!,
    revision: 1,
    sequence: 1,
    messageId: 'd'.repeat(64),
    ciphertext: 'encrypted',
  };

  it('uses the scoped direction and authentication for each PC mailbox request', async () => {
    const request = spyOn(window, 'fetch').and.callFake(
      async (_url, options) =>
        new Response(
          JSON.stringify(options?.method === 'GET' ? { value: message } : {}),
          { status: 200 },
        ),
    );
    const session = service.desktopConnection(pairing);
    await service.publish(session, message);
    expect(String(request.calls.mostRecent().args[0])).toBe(
      `${pairing.url}metis-scoped/${message.targetId}/1/pc-to-phone/message`,
    );
    expect(request.calls.mostRecent().args[1]?.headers).toEqual({
      Authorization: `Basic ${btoa(`metis:${pairing.password}`)}`,
      ['Content-Type']: 'application/json',
    });
    expect(request.calls.mostRecent().args[1]?.redirect).toBe('error');
    expect(await service.receive(session)).toEqual(message);
    expect(String(request.calls.mostRecent().args[0])).toContain('/phone-to-pc/message');
    await service.acknowledge(session, message);
    expect(String(request.calls.mostRecent().args[0])).toContain('/phone-to-pc/ack');
    expect(JSON.parse(String(request.calls.mostRecent().args[1]?.body))).toEqual({
      targetId: message.targetId,
      revision: 1,
      sequence: 1,
      messageId: message.messageId,
    });
    expect(await service.readAcknowledgement(session)).toEqual({
      targetId: message.targetId,
      revision: 1,
      sequence: 1,
      messageId: message.messageId,
    });
    expect(String(request.calls.mostRecent().args[0])).toContain('/pc-to-phone/ack');
    const pcSource = service.desktopConnection({ ...pairing, bootstrapSource: 'pc' });
    await service.publish(pcSource, message, true);
    await service.readAcknowledgement(pcSource, true);
    await service.receive(session, true);
    await service.acknowledge(session, message, true);
    for (const [, options] of request.calls.allArgs()) {
      expect(new Headers(options?.headers).get('Authorization')).toBe(
        `Basic ${btoa(`metis:${pairing.password}`)}`,
      );
    }
  });

  it('rejects non-LAN origins, unavailable scoped sessions, and mismatched message identities', async () => {
    expect(() =>
      service.desktopConnection({ ...pairing, url: 'https://example.com:2347/' }),
    ).toThrowError(/URL/);
    expect(() =>
      service.desktopConnection({ ...pairing, scopeTransportSupported: false }),
    ).toThrowError(/unavailable/);
    const request = spyOn(window, 'fetch').and.resolveTo(
      new Response(JSON.stringify({ value: { ...message, revision: 2 } }), {
        status: 200,
      }),
    );
    const session = service.desktopConnection(pairing);
    await expectAsync(
      service.publish(session, { ...message, sequence: 0 }),
    ).toBeRejectedWithError(/identity|response/);
    expect(request).not.toHaveBeenCalled();
    await expectAsync(service.receive(session)).toBeRejectedWithError(/response/);
  });
});
