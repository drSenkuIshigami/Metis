import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { provideMockStore } from '@ngrx/store/testing';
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
  const keys = ['metis-wifi-default-target', 'metis-wifi-last-kind'];
  const saved = keys.map((key) => localStorage.getItem(key));

  afterEach(() => {
    window.ea = original;
    keys.forEach((key, index) => {
      const value = saved[index];
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    });
  });

  it('imports a phone pairing that arrives after the QR opens and stops checking on close', fakeAsync(() => {
    const list = jasmine.createSpy('list').and.resolveTo([]);
    window.ea = {
      startMetisWifiHost: async () => host,
      listMetisWifiTargets: list,
    } as unknown as typeof window.ea;
    const bootstrap = jasmine.createSpy('bootstrap').and.resolveTo(false);
    TestBed.configureTestingModule({
      imports: [MetisWifiDialogComponent],
      providers: [
        provideMockStore({ selectors: [{ selector: selectAllProjects, value: [] }] }),
        { provide: MatDialog, useValue: {} },
        { provide: PluginService, useValue: null },
        { provide: GlobalConfigService, useValue: {} },
        { provide: SyncProviderManager, useValue: {} },
        { provide: SyncWrapperService, useValue: {} },
        { provide: ScopedWifiSyncService, useValue: { bootstrap } },
        ScopedWifiTransportService,
      ],
    });
    const fixture = TestBed.createComponent(MetisWifiDialogComponent);
    const dialog = fixture.componentInstance;
    Object.defineProperty(dialog, 'desktop', { value: true });
    fixture.detectChanges();
    flushMicrotasks();
    expect(bootstrap).not.toHaveBeenCalled();
    list.and.resolveTo([target]);
    tick(2000);
    expect(bootstrap).toHaveBeenCalledWith(
      jasmine.objectContaining({
        role: 'pc',
        scope: target.scope,
        password: target.password,
      }),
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
});
