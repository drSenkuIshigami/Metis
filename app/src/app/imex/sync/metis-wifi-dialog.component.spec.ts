import {
  ComponentFixture,
  fakeAsync,
  flushMicrotasks,
  TestBed,
  tick,
} from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialog } from '@angular/material/dialog';
import { provideMockStore } from '@ngrx/store/testing';
import { of } from 'rxjs';
import { SyncProviderId, SyncStatus } from '../../op-log/sync-exports';
import type {
  MetisSyncTargetSummary,
  MetisWifiHost,
} from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { selectAllProjects } from '../../features/project/store/project.selectors';
import { PluginService } from '../../plugins/plugin.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { ScopedWifiSyncService } from '../../op-log/sync/scoped-wifi-sync.service';
import { ScopedWifiTransportService } from '../../op-log/sync/scoped-wifi-transport.service';
import { MetisWifiDialogComponent } from './metis-wifi-dialog.component';
import { SyncWrapperService } from './sync-wrapper.service';

describe('Windows Wi-Fi pairing', () => {
  const host: MetisWifiHost = {
    v: 1,
    id: 'a'.repeat(64),
    url: 'https://192.168.1.10:2347/',
    userName: 'metis',
    password: 'p'.repeat(43),
    encryptKey: 'k'.repeat(43),
    ca: 'paired',
    qr: 'pair',
    leafFingerprint: 'fingerprint',
    scopeTransportSupported: true,
  };
  const target: MetisSyncTargetSummary = {
    workspaceId: 'b'.repeat(32),
    scope: {
      targetId: 'b'.repeat(32),
      name: 'Work',
      revision: 1,
      projectIds: ['work'],
      pluginIds: [],
    },
    scopeReady: false,
    revoked: false,
    bootstrapSource: 'phone',
    password: 't'.repeat(43),
    encryptKey: 'e'.repeat(43),
  };
  const original = window.ea;
  const keys = [
    'metis-wifi-default-target',
    'metis-wifi-default-host',
    'metis-wifi-removed-revoked-targets',
    'metis-wifi-last-kind',
    'metis-wifi-paired-id',
    'metis-wifi-paired-url',
    'metis-wifi-workspace-id',
  ];
  const saved = keys.map((key) => localStorage.getItem(key));

  afterEach(() => {
    window.ea = original;
    keys.forEach((key, index) => {
      const value = saved[index];
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    });
  });

  const setup = (
    wifiProfiles: Record<string, string[]> = {},
    manualOnly = false,
  ): {
    fixture: ComponentFixture<MetisWifiDialogComponent>;
    dialog: MetisWifiDialogComponent;
    list: jasmine.Spy;
    bootstrap: jasmine.Spy;
    save: jasmine.Spy;
  } => {
    const list = jasmine.createSpy('list').and.resolveTo([]);
    const save = jasmine.createSpy('save').and.resolveTo();
    window.ea = {
      startMetisWifiHost: async () => host,
      listMetisWifiTargets: list,
      getMetisProfiles: async () => ({
        active: 'Default',
        profiles: ['Default', 'Work'],
        wifiProfiles,
      }),
      setMetisWifiProfiles: save,
    } as unknown as typeof window.ea;
    const bootstrap = jasmine.createSpy('bootstrap').and.resolveTo(false);
    TestBed.configureTestingModule({
      imports: [MetisWifiDialogComponent],
      providers: [
        provideMockStore({ selectors: [{ selector: selectAllProjects, value: [] }] }),
        { provide: MatDialog, useValue: {} },
        { provide: MAT_DIALOG_DATA, useValue: { manualOnly } },
        { provide: PluginService, useValue: null },
        {
          provide: GlobalConfigService,
          useValue: {
            sync: () => undefined,
            updateSection: jasmine.createSpy('updateSection'),
          },
        },
        {
          provide: SyncProviderManager,
          useValue: {
            getProviderConfig: async () => undefined,
            setProviderConfig: jasmine.createSpy('setProviderConfig').and.resolveTo(),
            isProviderReady$: of(true),
            getActiveProvider: () => ({ id: SyncProviderId.WebDAV }),
          },
        },
        {
          provide: SyncWrapperService,
          useValue: { sync: jasmine.createSpy('sync').and.resolveTo(SyncStatus.InSync) },
        },
        {
          provide: ScopedWifiSyncService,
          useValue: {
            bootstrap,
            sync: jasmine.createSpy('sync').and.resolveTo({
              received: false,
              sent: false,
              awaitingAcknowledgement: false,
            }),
          },
        },
        ScopedWifiTransportService,
      ],
    });
    const fixture = TestBed.createComponent(MetisWifiDialogComponent);
    const dialog = fixture.componentInstance;
    Object.defineProperty(dialog, 'desktop', { value: true });
    fixture.detectChanges();
    flushMicrotasks();
    return { fixture, dialog, list, bootstrap, save };
  };

  it('removes revoked rows across refreshes and reopening while keeping active targets visible', fakeAsync(() => {
    const storageKey = 'metis-wifi-removed-revoked-targets';
    localStorage.removeItem(storageKey);
    localStorage.setItem('metis-wifi-default-target', target.scope.targetId);
    const { fixture, dialog, list } = setup();
    const revoked = { ...target, revoked: true };
    const other = { ...revoked, scope: { ...target.scope, targetId: 'c'.repeat(32) } };
    const active = {
      ...target,
      scopeReady: true,
      scope: { ...target.scope, targetId: 'd'.repeat(32) },
    };
    list.and.resolveTo([revoked, other, active]);
    void dialog.refreshDesktopTargets();
    flushMicrotasks();
    fixture.detectChanges();
    const remove = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((button) => button.textContent?.trim() === 'Remove from list');
    remove!.click();
    expect(dialog.defaultTargetId()).toBe('');
    expect(dialog.visibleTargets()).toEqual([other, active]);
    tick(2000);
    expect(dialog.visibleTargets()).toEqual([other, active]);
    fixture.destroy();
    const reopened = TestBed.createComponent(MetisWifiDialogComponent);
    const component = reopened.componentInstance;
    Object.defineProperty(component, 'desktop', { value: true });
    reopened.detectChanges();
    flushMicrotasks();
    expect(component.visibleTargets()).toEqual([other, active]);
    component.removeRevokedTargets([other, active]);
    expect(component.visibleTargets()).toEqual([active]);
    list.and.resolveTo([target, active]);
    void component.refreshDesktopTargets();
    flushMicrotasks();
    expect(component.visibleTargets()).toEqual([target, active]);
    reopened.destroy();
  }));

  it('recognizes full pairing after QR display and synchronizes the confirmed phone workspace once', fakeAsync(() => {
    const { fixture, dialog } = setup();
    const full = { ...host, workspaceId: 'c'.repeat(32) };
    spyOn(window.ea, 'startMetisWifiHost').and.resolveTo(full);
    (window.confirm as jasmine.Spy).and.returnValue(true);
    tick(4000);
    expect(dialog.host()?.workspaceId).toBe(full.workspaceId);
    expect(TestBed.inject(SyncProviderManager).setProviderConfig).toHaveBeenCalledWith(
      SyncProviderId.WebDAV,
      jasmine.objectContaining({
        syncFolderPath: `/metis-hub/${full.workspaceId}/super-productivity`,
      }),
    );
    expect(TestBed.inject(SyncWrapperService).sync).toHaveBeenCalledOnceWith(true);
    fixture.destroy();
  }));

  it('reports an empty scoped exchange and shows the actual delivery error', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    list.and.resolveTo([{ ...target, scopeReady: true }]);
    bootstrap.and.resolveTo(true);
    const sync = jasmine.createSpy('sync').and.resolveTo({
      received: false,
      sent: false,
      awaitingAcknowledgement: false,
    });
    TestBed.inject(ScopedWifiSyncService).sync = sync;
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.status()).toContain('No changes exchanged');
    sync.and.rejectWith(new Error('Unsupported scoped state change'));
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.status()).toBe('Unsupported scoped state change');
    fixture.destroy();
  }));

  it('reports successful downloads and uploads as full sync successes', fakeAsync(() => {
    const { fixture, dialog } = setup();
    spyOn(window.ea, 'startMetisWifiHost').and.resolveTo({
      ...host,
      workspaceId: 'c'.repeat(32),
    });
    (window.confirm as jasmine.Spy).and.returnValue(true);
    for (const result of [
      SyncStatus.UpdateLocal,
      SyncStatus.UpdateLocalAll,
      SyncStatus.UpdateRemoteAll,
    ]) {
      (TestBed.inject(SyncWrapperService).sync as jasmine.Spy).and.resolveTo(result);
      void dialog.syncDesktop();
      flushMicrotasks();
      expect(dialog.status()).toBe('Full profile synchronized.');
    }
    fixture.destroy();
  }));

  it('explains a disconnected relay and waits for Android to reconnect before syncing', fakeAsync(() => {
    const { fixture, dialog } = setup();
    const full = { ...host, workspaceId: 'c'.repeat(32) };
    const refresh = spyOn(window.ea, 'startMetisWifiHost').and.resolveTo({
      ...full,
      phoneRelayStatus: 'offline',
    });
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.status()).toContain('Phone relay offline (503)');
    expect(TestBed.inject(SyncWrapperService).sync).not.toHaveBeenCalled();
    refresh.and.resolveTo({ ...full, phoneRelayStatus: 'ready' });
    (window.confirm as jasmine.Spy).and.returnValue(true);
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.status()).toBe('Full profile synchronized.');
    fixture.destroy();
  }));

  it('reports an unsuccessful full sync instead of a generic request message', fakeAsync(() => {
    const { fixture, dialog } = setup();
    spyOn(window.ea, 'startMetisWifiHost').and.resolveTo({
      ...host,
      workspaceId: 'c'.repeat(32),
    });
    (window.confirm as jasmine.Spy).and.returnValue(true);
    (TestBed.inject(SyncWrapperService).sync as jasmine.Spy).and.resolveTo(
      'HANDLED_ERROR',
    );
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.status()).toContain('did not complete');
    fixture.destroy();
  }));

  it('imports a phone pairing that arrives after the QR opens and stops checking on close', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    expect(bootstrap).not.toHaveBeenCalled();
    list.and.resolveTo([target]);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledWith(
      jasmine.objectContaining({
        role: 'pc',
        scope: target.scope,
        password: target.password,
      }),
      jasmine.any(Function),
    );
    bootstrap.and.resolveTo(true);
    tick(2000);
    expect(dialog.status()).toBe('Selected projects synchronized.');
    list.and.resolveTo([{ ...target, scopeReady: true }]);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledTimes(2);
    fixture.destroy();
    const calls = list.calls.count();
    tick(4000);
    expect(list.calls.count()).toBe(calls);
  }));

  it('starts a Windows offer after Android accepts it and clears the used offer', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    dialog.host.set({
      ...host,
      scopeOffer: { scope: target.scope, projects: [{ id: 'work', title: 'Work' }] },
    });
    list.and.resolveTo([{ ...target, bootstrapSource: 'pc' }]);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        role: 'pc',
        bootstrapSource: 'pc',
        scope: target.scope,
      }),
      jasmine.any(Function),
    );
    expect(dialog.host()?.scopeOffer).toBeUndefined();
    expect(dialog.status()).toContain('Sync on Android');
    fixture.destroy();
  }));

  it('imports a phone selection when the host status request fails but the target list works', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    spyOn(window.ea, 'startMetisWifiHost').and.rejectWith(new Error('Status timed out'));
    list.and.resolveTo([target]);
    tick(2000);
    expect(dialog.visibleTargets()).toEqual([target]);
    expect(dialog.pairingNotice()).toContain('Status timed out');
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ scope: target.scope, password: target.password }),
      jasmine.any(Function),
    );
    fixture.destroy();
  }));

  it('lets Sync now resume a selected import after a host status timeout', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    spyOn(window.ea, 'startMetisWifiHost').and.rejectWith(new Error('Status timed out'));
    list.and.resolveTo([target]);
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ scope: target.scope }),
      jasmine.any(Function),
    );
    expect(dialog.pairingNotice()).toContain('Status timed out');
    expect(TestBed.inject(SyncWrapperService).sync).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('resumes the existing phone pairing when listing targets fails', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    const scope = { ...target.scope, projectIds: ['work', 'home'] };
    spyOn(window.ea, 'startMetisWifiHost').and.resolveTo({
      ...host,
      ...target,
      scope,
      password: target.password!,
    });
    list.and.rejectWith(new Error('Target list unavailable'));
    bootstrap.and.resolveTo(true);
    tick(2000);
    expect(dialog.visibleTargets()[0].scope).toEqual(scope);
    expect(dialog.pairingNotice()).toContain('Target list unavailable');
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        role: 'pc',
        scope,
        password: target.password,
        targetKey: target.encryptKey,
      }),
      jasmine.any(Function),
    );
    expect(dialog.status()).toBe('Selected projects synchronized.');
    expect(TestBed.inject(SyncWrapperService).sync).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('keeps verified targets during refresh errors and never falls back to full sync on an unknown list', fakeAsync(() => {
    const { fixture, dialog, list } = setup();
    list.and.resolveTo([target]);
    void dialog.refreshDesktopTargets();
    flushMicrotasks();
    list.and.rejectWith(new Error('List timed out'));
    void dialog.refreshDesktopTargets();
    flushMicrotasks();
    expect(dialog.visibleTargets()).toEqual([target]);
    dialog.targets.set([]);
    void dialog.syncDesktop();
    flushMicrotasks();
    expect(dialog.pairingNotice()).toContain('List timed out');
    expect(TestBed.inject(SyncWrapperService).sync).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('leaves a pending target untouched while the device chooser is open', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup({}, true);
    list.and.resolveTo([target]);
    tick(4000);
    expect(dialog.visibleTargets()).toEqual([target]);
    expect(bootstrap).not.toHaveBeenCalled();
    void dialog.syncDesktopTarget(target);
    flushMicrotasks();
    expect(bootstrap).toHaveBeenCalledTimes(1);
    fixture.destroy();
  }));

  it('checks a revised phone selection even after an earlier revision failed', fakeAsync(() => {
    const { fixture, list, bootstrap } = setup();
    list.and.resolveTo([target]);
    bootstrap.and.rejectWith(new Error('Conflicting data'));
    tick(4000);
    expect(bootstrap).toHaveBeenCalledTimes(1);
    const revised = { ...target, scope: { ...target.scope, revision: 2 } };
    list.and.resolveTo([revised]);
    bootstrap.and.resolveTo(true);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(bootstrap).toHaveBeenCalledWith(
      jasmine.objectContaining({ scope: revised.scope }),
      jasmine.any(Function),
    );
    fixture.destroy();
  }));

  it('keeps sync status during polling failures and prompts for a choice between pending pairings', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    dialog.status.set('Previous sync completed');
    list.and.rejectWith(new Error('Temporary failure'));
    tick(4000);
    expect(dialog.status()).toBe('Previous sync completed');
    expect(dialog.pairingNotice()).toContain('Retrying');
    const otherId = 'c'.repeat(32);
    list.and.resolveTo([
      target,
      {
        ...target,
        workspaceId: otherId,
        scope: { ...target.scope, targetId: otherId },
      },
    ]);
    tick(2000);
    expect(dialog.pairingNotice()).toContain('Sync now');
    expect(bootstrap).not.toHaveBeenCalled();
    list.and.resolveTo([target]);
    tick(2000);
    expect(dialog.pairingNotice()).toBe('');
    expect(bootstrap).toHaveBeenCalledTimes(1);
    fixture.destroy();
  }));

  it('honors an empty device selection for automatic and manual sync and saves choices per device', fakeAsync(() => {
    const phone = 'c'.repeat(32);
    const { fixture, dialog, list, bootstrap, save } = setup({ [phone]: [] });
    const blocked = { ...target, phoneDeviceId: phone };
    list.and.resolveTo([blocked]);
    tick(2000);
    expect(dialog.syncEnabledProfiles()).toEqual([]);
    void dialog.syncDesktop();
    flushMicrotasks();
    void dialog.syncDesktopTarget(blocked);
    flushMicrotasks();
    expect(bootstrap).not.toHaveBeenCalled();
    const input = document.createElement('input');
    input.checked = true;
    void dialog.toggleSyncProfile('Default', { target: input } as unknown as Event);
    flushMicrotasks();
    expect(save).toHaveBeenCalledWith(phone, ['Default']);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledTimes(1);
    fixture.destroy();
  }));

  it('uses an entered IPv4 address for the chosen PC and rejects unrelated URLs', fakeAsync(() => {
    const { fixture, dialog } = setup();
    const full = spyOn(dialog, 'connectSaved').and.resolveTo();
    const scoped = spyOn(dialog, 'connectScopedSaved').and.resolveTo();
    void dialog.connectAtAddress(host.id, '172.31.254.42', false);
    void dialog.connectAtAddress(host.id, 'https://172.31.254.42:2347/', true);
    void dialog.connectAtAddress(host.id, 'https://example.com/', false);
    flushMicrotasks();
    expect(full).toHaveBeenCalledOnceWith(host.id, 'https://172.31.254.42:2347/');
    expect(scoped).toHaveBeenCalledOnceWith(host.id, 'https://172.31.254.42:2347/');
    expect(dialog.status()).toContain('IPv4');
    fixture.destroy();
  }));

  it('keeps the full PC and sends a new phone selection to the revoked PC', fakeAsync(() => {
    const { fixture, dialog } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    const home = { id: 'f'.repeat(64), label: 'Home' };
    dialog.workspaceHosts.set([home]);
    dialog.scopedHosts.set([{ id: host.id, label: 'Work', scope: target.scope }]);
    dialog.phonePairing.set({ ...host, phoneSelectionOnly: true });
    dialog.targetName.set('Work');
    dialog.selectedIds.set(['one', 'two']);
    const provision = spyOn(
      TestBed.inject(ScopedWifiTransportService),
      'provisionPhone',
    ).and.rejectWith(new Error('Stop before transfer'));
    void dialog.confirmUnifiedPairing();
    flushMicrotasks();
    expect(provision).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ id: host.id, phoneSelectionOnly: true }),
      jasmine.objectContaining({ projectIds: ['one', 'two'] }),
      'phone',
    );
    expect(provision.calls.first().args[1].targetId).not.toBe(target.scope.targetId);
    expect(dialog.workspaceHosts()).toEqual([home]);
    expect(TestBed.inject(SyncWrapperService).sync).not.toHaveBeenCalled();
    localStorage.removeItem(`metis-scoped-pending-${host.id}`);
    fixture.destroy();
  }));

  it('prevents replacing an active full pairing but allows an offer from a different PC', fakeAsync(() => {
    const { fixture, dialog } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.workspaceHosts.set([{ id: host.id, label: 'Home' }]);
    const offer = {
      ...host,
      scopeOffer: { scope: target.scope, projects: [{ id: 'work', title: 'Work' }] },
    };
    const provision = spyOn(
      TestBed.inject(ScopedWifiTransportService),
      'provisionPhone',
    ).and.resolveTo({
      role: 'phone',
      hostId: 'd'.repeat(64),
      targetKey: target.encryptKey,
      scope: target.scope,
    });
    dialog.phonePairing.set(offer);
    dialog.selectedIds.set(['work']);
    dialog.targetName.set('Work');
    void dialog.pairSelected(offer);
    flushMicrotasks();
    expect(dialog.status()).toContain('Full-sync PCs');
    expect(provision).not.toHaveBeenCalled();
    void dialog.pairSelected({ ...offer, id: 'd'.repeat(64) });
    flushMicrotasks();
    expect(provision).toHaveBeenCalledTimes(1);
    localStorage.removeItem('metis-scoped-pending-' + 'd'.repeat(64));
    fixture.destroy();
  }));

  it('passes a newly scanned address to the saved scoped connection', fakeAsync(() => {
    const { fixture, dialog } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.scopedHosts.set([{ id: host.id, label: 'Work', scope: target.scope }]);
    const reconnect = spyOn(
      TestBed.inject(ScopedWifiTransportService),
      'reconnectPhone',
    ).and.resolveTo({
      role: 'phone',
      hostId: host.id,
      scope: target.scope,
      targetKey: target.encryptKey,
    });
    const newUrl = 'https://192.168.1.55:2347/';
    void dialog.connectScopedSaved(host.id, newUrl);
    flushMicrotasks();
    expect(reconnect).toHaveBeenCalledOnceWith(host.id, newUrl);
    fixture.destroy();
  }));

  it('uses standard sync without starting a Windows host when no Wi-Fi pairing exists', fakeAsync(() => {
    const { fixture, dialog } = setup();
    const start = spyOn(window.ea, 'startMetisWifiHost');
    window.ea.hasMetisWifiPairing = async () => false;
    const result = jasmine.createSpy('result');
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result).toHaveBeenCalledOnceWith('standard');
    expect(start).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('only syncs a single online Windows target and asks for a choice if two phones are present', fakeAsync(() => {
    const { fixture, dialog, list, bootstrap } = setup();
    window.ea.hasMetisWifiPairing = async () => true;
    const otherId = 'c'.repeat(32);
    const other = {
      ...target,
      workspaceId: otherId,
      scope: { ...target.scope, targetId: otherId },
    };
    const result = jasmine.createSpy('result');
    list.and.resolveTo([target, { ...other, phoneOnline: true }]);
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result).toHaveBeenCalledOnceWith('synced');
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ scope: other.scope }),
      jasmine.any(Function),
    );
    list.and.resolveTo([
      { ...target, phoneOnline: true },
      { ...other, phoneOnline: true },
    ]);
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result.calls.mostRecent().args[0]).toBe('manage');
    expect(bootstrap).toHaveBeenCalledTimes(1);
    fixture.destroy();
  }));

  it('probes all enabled Android pairings before choosing one without starting an unrelated sync', fakeAsync(() => {
    const { fixture, dialog, bootstrap } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    const home = { id: host.id, label: 'Home' };
    const work = { id: 'd'.repeat(64), label: 'Work', scope: target.scope };
    dialog.scopedHosts.set([work]);
    dialog.workspaceHosts.set([home]);
    const session = dialog as unknown as {
      refreshConnections: () => Promise<boolean>;
      probeHost: (id: string, discover: boolean) => Promise<{ url?: string }>;
      syncSavedWorkspace: (id: string, url?: string) => Promise<void>;
    };
    spyOn(session, 'refreshConnections').and.resolveTo(true);
    const probe = spyOn(session, 'probeHost').and.resolveTo({});
    const full = spyOn(session, 'syncSavedWorkspace').and.resolveTo();
    const connect = spyOn(
      TestBed.inject(ScopedWifiTransportService),
      'reconnectPhone',
    ).and.resolveTo({
      role: 'phone',
      hostId: work.id,
      scope: target.scope,
      targetKey: target.encryptKey,
    });
    const result = jasmine.createSpy('result');
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result).toHaveBeenCalledOnceWith('manage');
    probe.and.resolveTo({ url: host.url });
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result.calls.mostRecent().args[0]).toBe('manage');
    expect(connect).not.toHaveBeenCalled();
    expect(full).not.toHaveBeenCalled();
    probe.and.callFake(async (id) => (id === work.id ? { url: host.url } : {}));
    void dialog.quickSync().then(result);
    flushMicrotasks();
    expect(result.calls.mostRecent().args[0]).toBe('synced');
    expect(connect).toHaveBeenCalledOnceWith(work.id, host.url);
    expect(bootstrap).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ scope: target.scope }),
      jasmine.any(Function),
    );
    expect(dialog.status()).toContain('Work:');
    expect(full).not.toHaveBeenCalled();
    fixture.destroy();
  }));

  it('only loads paired PCs when Android opens Wi-Fi Sync', fakeAsync(() => {
    const { fixture, dialog } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.workspaceHosts.set([{ id: host.id, label: 'Home' }]);
    const phone = dialog as unknown as {
      initializePhone: () => Promise<void>;
      refreshConnections: () => Promise<void>;
    };
    spyOn(phone, 'refreshConnections').and.resolveTo();
    const reconnect = spyOn(dialog, 'reconnect').and.resolveTo();
    void phone.initializePhone();
    flushMicrotasks();
    expect(reconnect).not.toHaveBeenCalled();
    expect(dialog.status()).toContain('Choose a PC');
    fixture.destroy();
  }));

  it('syncs only the chosen PC and isolates its result even during a second tap', fakeAsync(() => {
    const { fixture, dialog, bootstrap } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    const work = {
      id: 'd'.repeat(64),
      deviceId: 'c'.repeat(32),
      label: 'Work',
      scope: target.scope,
    };
    const away = {
      id: 'e'.repeat(64),
      label: 'Away',
      scope: { ...target.scope, targetId: 'f'.repeat(32) },
    };
    dialog.workspaceHosts.set([{ id: host.id, label: 'Home' }]);
    dialog.scopedHosts.set([away, work]);
    const reconnect = spyOn(
      TestBed.inject(ScopedWifiTransportService),
      'reconnectPhone',
    ).and.resolveTo({
      role: 'phone',
      hostId: work.id,
      scope: work.scope,
      targetKey: target.encryptKey,
    });
    const full = spyOn(
      dialog as unknown as {
        syncSavedWorkspace: (id: string, scannedUrl?: string) => Promise<void>;
      },
      'syncSavedWorkspace',
    ).and.callFake(async () => {
      dialog.status.set('Full profile synchronized.');
    });
    const select = document.createElement('select');
    select.add(new Option(work.label, work.deviceId));
    dialog.selectProfileDevice({ target: select } as unknown as Event);
    dialog.status.set('Home: previous result');
    void dialog.reconnect();
    void dialog.connectScopedSaved(away.id);
    void dialog.reconnect(true);
    flushMicrotasks();
    expect(reconnect).toHaveBeenCalledOnceWith(work.id, undefined);
    expect(full).not.toHaveBeenCalled();
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(dialog.status()).toContain('Work: Initial sync is waiting for Windows');
    expect(dialog.status()).not.toContain('Home');
    expect(dialog.status()).not.toContain('Away');
    expect(dialog.selectedPcLabel()).toBe('Work');
    void dialog.connectSaved(host.id);
    flushMicrotasks();
    expect(full).toHaveBeenCalledOnceWith(host.id, undefined);
    expect(dialog.status()).toContain('Home:');
    expect(dialog.status()).not.toContain('Work');
    expect(dialog.selectedPcLabel()).toBe('Home');
    fixture.destroy();
  }));

  it('does not silently select another PC if the chosen one disappears', fakeAsync(() => {
    const { fixture, dialog } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.scopedHosts.set([{ id: host.id, label: 'Desk', scope: target.scope }]);
    const select = document.createElement('select');
    select.add(new Option('Desk', host.id));
    dialog.selectProfileDevice({ target: select } as unknown as Event);
    dialog.scopedHosts.set([{ id: 'f'.repeat(64), label: 'Other', scope: target.scope }]);
    const reconnect = spyOn(TestBed.inject(ScopedWifiTransportService), 'reconnectPhone');
    void dialog.reconnect();
    flushMicrotasks();
    expect(reconnect).not.toHaveBeenCalled();
    expect(dialog.status()).toContain('Use Sync beside');
    fixture.destroy();
  }));

  it('reports each PC and continues to full sync after a selected PC fails', fakeAsync(() => {
    const { fixture, dialog, bootstrap } = setup();
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.workspaceHosts.set([{ id: host.id, label: 'Home' }]);
    const workId = 'd'.repeat(64);
    dialog.scopedHosts.set([
      { id: 'e'.repeat(64), label: 'Away', scope: target.scope },
      { id: workId, label: 'Work', scope: target.scope },
    ]);
    spyOn(TestBed.inject(ScopedWifiTransportService), 'reconnectPhone').and.callFake(
      async (id) => {
        if (id !== workId) throw new Error('Offline');
        return {
          role: 'phone',
          hostId: id,
          scope: target.scope,
          targetKey: target.encryptKey,
        };
      },
    );
    const full = spyOn(
      dialog as unknown as {
        syncSavedWorkspace: (id: string, scannedUrl?: string) => Promise<void>;
      },
      'syncSavedWorkspace',
    ).and.callFake(async () => {
      dialog.status.set('Full profile synchronized.');
    });
    void dialog.reconnect(true);
    flushMicrotasks();
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(full).toHaveBeenCalledOnceWith(host.id);
    expect(dialog.status()).toContain('Away: Offline');
    expect(dialog.status()).toContain('Work: Initial sync is waiting for Windows');
    expect(dialog.status()).toContain('Home: Full profile synchronized.');
    expect(dialog.busy()).toBeFalse();
    fixture.destroy();
  }));

  it('skips disabled PCs when Android reconnects and blocks explicit selection', fakeAsync(() => {
    const phone = 'c'.repeat(32);
    const { fixture, dialog, bootstrap } = setup({ [phone]: ['Work'] });
    Object.defineProperty(dialog, 'desktop', { value: false });
    dialog.workspaceHosts.set([{ id: host.id, label: 'Home', deviceId: phone }]);
    dialog.scopedHosts.set([
      { id: 'd'.repeat(64), label: 'Work', deviceId: phone, scope: target.scope },
    ]);
    void dialog.reconnect(true);
    flushMicrotasks();
    expect(dialog.status()).toContain('Profiles to sync');
    void dialog.connectSaved(host.id);
    void dialog.connectScopedSaved('d'.repeat(64));
    flushMicrotasks();
    expect(dialog.status()).toContain('Profiles to sync');
    expect(bootstrap).not.toHaveBeenCalled();
    fixture.destroy();
  }));
});
