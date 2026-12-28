import {
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injectable,
  OnInit,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { NoopScrollStrategy } from '@angular/cdk/overlay';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { registerPlugin } from '@capacitor/core';
import { exhaustMap, filter, firstValueFrom, timeout, timer } from 'rxjs';
import { clearSessionKeyCache } from '@sp/sync-core';
import type {
  MetisWifiHost,
  MetisWifiPairing,
  MetisSyncTargetScope,
  MetisSyncTargetSummary,
  MetisScopedHostSummary,
} from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId, SyncStatus } from '../../op-log/sync-exports';
import { SyncWrapperService } from './sync-wrapper.service';
import { IS_ELECTRON } from '../../app.constants';
import { IS_ANDROID_NATIVE } from '../../util/is-native-platform';
import { androidInterface } from '../../features/android/android-interface';
import { selectAllProjects } from '../../features/project/store/project.selectors';
import { selectPluginMetadataFeatureState } from '../../plugins/store/plugin-metadata.reducer';
import { selectPluginUserDataFeatureState } from '../../plugins/store/plugin-user-data.reducer';
import { PluginService } from '../../plugins/plugin.service';
import {
  ScopedWifiConnection,
  ScopedWifiTransportService,
} from '../../op-log/sync/scoped-wifi-transport.service';
import { ScopedWifiSyncService } from '../../op-log/sync/scoped-wifi-sync.service';
import { computeScopeRevisionDiff } from '../../op-log/sync/scoped-scope-revision';
import { ScopedConflictItem } from '../../op-log/sync/scoped-project-reconciliation';
import { ConflictReason } from '../../op-log/sync-providers/provider.const';
import { DialogSyncConflictComponent } from './dialog-sync-conflict/dialog-sync-conflict.component';
import { DialogConflictResolutionResult } from './sync.model';
import {
  classifyWifiSyncStatus,
  SYNC_FEEDBACK_HOLD_MS,
  SyncFeedbackState,
} from './metis-wifi-dialog-state.util';

const wifi = registerPlugin<{
  scan(): Promise<{ text?: string }>;
  redeem(options: {
    code: string;
  }): Promise<
    | MetisWifiPairing
    | { id: string; url: string; requiresScopeOffer: true; offerExpired?: boolean }
  >;
  pair(options: { url: string; ca: string; id: string }): Promise<void>;
  discover(): Promise<{ url?: string }>;
  listWorkspaceHosts(): Promise<{
    supported: boolean;
    hosts: { id: string; label: string; deviceId?: string; url?: string }[];
  }>;
  connectWorkspaceHost(options: { host: MetisWifiPairing }): Promise<MetisWifiPairing>;
  reconnectWorkspaceHost(options: {
    id: string;
    scannedUrl?: string;
  }): Promise<MetisWifiPairing>;
  renameWorkspaceHost(options: { id: string; label: string }): Promise<void>;
  disconnectWorkspaceHost(options: { id: string }): Promise<void>;
  probeWifiHost(options: { id: string; discover: boolean }): Promise<{ url?: string }>;
  openReliabilityCheck(): Promise<void>;
}>('MetisWifi');

const PAIR_ID = 'metis-wifi-paired-id';
const PAIR_URL = 'metis-wifi-paired-url';
const PAIR_WORKSPACE = 'metis-wifi-workspace-id';
const DEFAULT_SCOPED_TARGET = 'metis-wifi-default-target';
const REMOVED_REVOKED_TARGETS = 'metis-wifi-removed-revoked-targets';
const DEFAULT_FULL_HOST = 'metis-wifi-default-host';
const LAST_SYNC_KIND = 'metis-wifi-last-kind';
const DEVICE_NAMES_KEY = 'metis-wifi-device-names';
const SYNC_PROFILES_KEY = 'metis-wifi-sync-profiles';
const RELAY_FAILURES: Partial<
  Record<NonNullable<MetisWifiHost['phoneRelayStatus']>, string>
> = {
  offline:
    'Phone relay offline (503). Open Wi-Fi Sync on Android and reconnect to this PC.',
  busy: 'Phone relay busy (503). Wait for the current transfer to finish and retry.',
  timeout:
    'Android did not answer the relay within 35 seconds (503). Keep Metis open and retry.',
  ['invalid-response']:
    'The phone returned an invalid relay response (503). Reconnect and retry.',
};

const readJsonMap = (key: string): Record<string, string> => {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
};

const readStringArray = (key: string): string[] => {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
      : [];
  } catch {
    return [];
  }
};

// Built-in plugins verified to persist synced local data via persistDataSynced/loadSyncedData.
// External API/calendar/import-only plugins are omitted unless they already have stored data.
const LOCAL_SYNC_PLUGIN_IDS = new Set([
  'ai-productivity-prompts',
  'api-test-plugin',
  'automations',
  'brain-dump',
  'doc-mode',
  'invoicing',
  'task-dependencies',
  'voice-reminder',
]);

const isMaterialIcon = (icon: string | null | undefined): boolean =>
  !!icon && /^[a-z0-9_]+$/i.test(icon);

const basePluginId = (rawId: string): string => {
  const sep = rawId.indexOf(':');
  return sep > 0 ? rawId.slice(0, sep) : rawId;
};

@Injectable({ providedIn: 'root' })
export class MetisWifiSession {
  protected readonly destroyRef = inject(DestroyRef);
  async openReliabilityCheck(): Promise<void> {
    try {
      await wifi.openReliabilityCheck();
    } catch {
      this.status.set('Could not open Reliability Check.');
    }
  }
  private failedPairingRevision?: string;
  private readonly manager = inject(SyncProviderManager);
  private readonly config = inject(GlobalConfigService);
  private readonly syncWrapper = inject(SyncWrapperService);
  private readonly scopedTransport = inject(ScopedWifiTransportService);
  private readonly scopedSync = inject(ScopedWifiSyncService);
  private readonly store = inject(Store);
  private readonly dialog = inject(MatDialog);
  private readonly manualOnly = inject<{ manualOnly: boolean }>(MAT_DIALOG_DATA, {
    optional: true,
  })?.manualOnly;
  private readonly pluginService = inject(PluginService, { optional: true });
  readonly projects = this.store.selectSignal(selectAllProjects);
  private readonly pluginMetadata = this.store.selectSignal(
    selectPluginMetadataFeatureState,
  );
  private readonly pluginUserData = this.store.selectSignal(
    selectPluginUserDataFeatureState,
  );
  readonly targets = signal<MetisSyncTargetSummary[]>([]);
  private readonly removedRevokedIds = signal(
    new Set(readStringArray(REMOVED_REVOKED_TARGETS)),
  );
  readonly visibleTargets = computed(() => {
    const removed = this.removedRevokedIds();
    return this.targets().filter(
      (target) => !target.revoked || !removed.has(target.scope.targetId),
    );
  });
  readonly revokedTargets = computed(() =>
    this.visibleTargets().filter((target) => target.revoked),
  );
  readonly editingTargetId = signal<string | null>(null);
  readonly editingTarget = computed(
    () => this.targets().find((t) => t.scope.targetId === this.editingTargetId()) ?? null,
  );
  readonly editName = signal('');
  readonly editProjectIds = signal<string[]>([]);
  readonly editPluginIds = signal<string[]>([]);
  readonly editDiff = computed(() => {
    const target = this.editingTarget();
    if (!target) return null;
    const next: MetisSyncTargetScope = {
      targetId: target.scope.targetId,
      revision: target.scope.revision + 1,
      name: this.editName().trim() || target.scope.name,
      projectIds: [...this.editProjectIds()].sort(),
      pluginIds: [...this.editPluginIds()].sort(),
    };
    return computeScopeRevisionDiff(target.scope, next);
  });
  readonly isMaterialIcon = isMaterialIcon;
  readonly defaultTargetId = signal(localStorage.getItem(DEFAULT_SCOPED_TARGET) || '');
  readonly defaultFullHostId = signal(localStorage.getItem(DEFAULT_FULL_HOST) || '');
  readonly lastSyncKind = signal<'full' | 'scoped'>(
    localStorage.getItem(LAST_SYNC_KIND) === 'scoped' ? 'scoped' : 'full',
  );
  readonly pairMode = signal<'full' | 'scoped'>('full');
  readonly deviceNames = signal<Record<string, string>>(readJsonMap(DEVICE_NAMES_KEY));
  readonly desktopDeviceNameDraft = signal('');
  readonly activeProfile = signal('Default');
  readonly availableProfiles = signal<string[]>([]);
  private readonly profileChoices = signal<Record<string, string[]>>({});
  private readonly selectedProfileDevice = signal('');
  readonly savingProfiles = signal(false);
  readonly profileDevices = computed(() => {
    const devices = new Map<string, string>();
    const host = this.host();
    if (host?.workspaceId && !host.scope) {
      devices.set(
        host.phoneDeviceId ?? host.workspaceId,
        this.deviceNameFor(host.workspaceId) || 'Phone',
      );
    }
    for (const target of this.targets()) {
      if (!target.revoked)
        devices.set(target.phoneDeviceId ?? target.scope.targetId, target.scope.name);
    }
    for (const pc of [...this.workspaceHosts(), ...this.scopedHosts()]) {
      devices.set(pc.deviceId ?? pc.id, pc.label);
    }
    const pairing = this.phonePairing();
    if (pairing)
      devices.set(pairing.deviceId ?? pairing.id, this.targetName() || 'Windows PC');
    return Array.from(devices, ([id, label]) => ({ id, label }));
  });
  readonly profileDeviceId = computed(() => {
    const devices = this.profileDevices();
    const selected = this.selectedProfileDevice();
    if (selected) return selected;
    if (!this.desktop) {
      const remembered =
        this.lastSyncKind() === 'scoped'
          ? this.scopedHosts().find((pc) => pc.scope?.targetId === this.defaultTargetId())
          : this.workspaceHosts().find((pc) => pc.id === this.defaultFullHostId());
      if (remembered) return remembered.deviceId ?? remembered.id;
    }
    return devices[0]?.id ?? '';
  });
  readonly selectedPcLabel = computed(
    () =>
      this.profileDevices().find((device) => device.id === this.profileDeviceId())?.label,
  );
  readonly syncEnabledProfiles = computed(() => this.profilesFor(this.profileDeviceId()));
  readonly editingPhoneHostId = signal<string | null>(null);
  readonly editingPhoneHost = computed(
    () =>
      this.scopedHosts().find((item) => item.id === this.editingPhoneHostId()) ?? null,
  );
  readonly editPhoneDiff = computed(() => {
    const host = this.editingPhoneHost();
    if (!host?.scope) return null;
    const next: MetisSyncTargetScope = {
      targetId: host.scope.targetId,
      revision: host.scope.revision + 1,
      name: host.scope.name,
      projectIds: [...this.editProjectIds()].sort(),
      pluginIds: [...this.editPluginIds()].sort(),
    };
    return computeScopeRevisionDiff(host.scope, next);
  });
  readonly pluginScopeNotice =
    'Selected plugins share their stored data across this profile, including references to unselected projects.';
  readonly pluginChoices = computed(() => {
    const installedMap = this.pluginService
      ? this.pluginService.getAllPluginStates()
      : null;
    const supportedInstalled = installedMap
      ? Array.from(installedMap.keys()).filter((id) => LOCAL_SYNC_PLUGIN_IDS.has(id))
      : [];
    const fromUserData = (this.pluginUserData() ?? []).map((item) =>
      basePluginId(item.id),
    );
    const fromMetadata = (this.pluginMetadata() ?? []).map((item) =>
      basePluginId(item.id),
    );
    const fromTargets = [
      ...this.targets().flatMap((target) => target.scope.pluginIds),
      ...this.scopedHosts().flatMap((item) => item.scope?.pluginIds ?? []),
    ];
    return Array.from(
      new Set([
        ...supportedInstalled,
        ...fromMetadata,
        ...fromUserData,
        ...fromTargets,
        ...(this.host()?.scope?.pluginIds ?? []),
        ...(this.phonePairing()?.scopeOffer?.scope.pluginIds ?? []),
      ]),
    )
      .filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 128)
      .sort((a, b) => this.pluginDisplayName(a).localeCompare(this.pluginDisplayName(b)));
  });
  readonly selectedPluginIds = signal<string[]>([]);
  readonly desktop = IS_ELECTRON;
  readonly host = signal<MetisWifiHost | null>(null);
  readonly busy = signal(false);
  readonly status = signal('');
  readonly pairingNotice = signal('');
  readonly workspaceHosts = signal<
    { id: string; label: string; deviceId?: string; url?: string }[]
  >([]);
  readonly workspaceSupported = signal(false);
  readonly scopedHosts = signal<MetisScopedHostSummary[]>([]);
  readonly phonePairing = signal<MetisWifiPairing | null>(null);
  readonly targetName = signal('');
  readonly selectedIds = signal<string[]>([]);
  private readonly selectionTargetId = signal('');
  readonly choices = computed(
    () =>
      this.phonePairing()?.scopeOffer?.projects ??
      this.projects().map(({ id, title }) => ({ id, title })),
  );

  private rememberDefaultTarget(targetId: string): void {
    localStorage.setItem(DEFAULT_SCOPED_TARGET, targetId);
    localStorage.setItem(LAST_SYNC_KIND, 'scoped');
    this.defaultTargetId.set(targetId);
    this.lastSyncKind.set('scoped');
  }

  private rememberDefaultFullHost(hostId: string): void {
    localStorage.setItem(DEFAULT_FULL_HOST, hostId);
    localStorage.setItem(LAST_SYNC_KIND, 'full');
    this.defaultFullHostId.set(hostId);
    this.lastSyncKind.set('full');
  }

  hasSavedDeviceName(id: string): boolean {
    return !!this.deviceNames()[id]?.trim();
  }

  deviceNameFor(id: string): string {
    return this.deviceNames()[id]?.trim() || '';
  }

  private saveDeviceName(id: string, name: string): void {
    const clean = name.trim().slice(0, 80);
    if (!id || !clean) return;
    const next = { ...this.deviceNames(), [id]: clean };
    localStorage.setItem(DEVICE_NAMES_KEY, JSON.stringify(next));
    this.deviceNames.set(next);
  }

  updateDesktopDeviceNameDraft(event: Event): void {
    this.desktopDeviceNameDraft.set((event.target as HTMLInputElement).value);
  }

  saveDesktopDeviceName(id: string): void {
    const clean = this.desktopDeviceNameDraft().trim();
    if (!clean) return;
    this.saveDeviceName(id, clean);
    this.status.set(`Saved local device name "${clean}".`);
  }

  setPairMode(mode: 'full' | 'scoped'): void {
    this.pairMode.set(mode);
  }

  cancelPhonePairing(): void {
    this.phonePairing.set(null);
    this.pairMode.set('full');
    this.status.set('Pairing cancelled.');
  }

  protected async loadProfiles(): Promise<void> {
    try {
      const info =
        this.desktop && window.ea
          ? await window.ea.getMetisProfiles()
          : !this.desktop && androidInterface.getMetisProfiles
            ? (JSON.parse(androidInterface.getMetisProfiles()) as {
                supported: boolean;
                active: string;
                profiles: string[];
                wifiProfiles?: Record<string, string[]>;
              })
            : null;
      if (!info || !Array.isArray(info.profiles)) return;
      this.activeProfile.set(info.active || 'Default');
      this.availableProfiles.set(info.profiles);
      this.profileChoices.set(info.wifiProfiles ?? {});
    } catch {
      // Ignore profile lookup failures on older hosts.
    }
  }

  selectProfileDevice(event: Event): void {
    if (this.busy()) return;
    this.selectedProfileDevice.set((event.target as HTMLSelectElement).value);
    this.status.set('');
  }

  private profilesFor(deviceId: string): string[] {
    const saved = this.profileChoices()[deviceId];
    if (saved) return saved;
    if (localStorage.getItem(SYNC_PROFILES_KEY) !== null)
      return readStringArray(SYNC_PROFILES_KEY);
    return [this.activeProfile()];
  }

  private profileAllowed(deviceId: string): boolean {
    return this.profilesFor(deviceId).includes(this.activeProfile());
  }

  private checkProfile(deviceId: string): boolean {
    if (this.profileAllowed(deviceId)) return true;
    this.status.set(
      'Enable this profile for the selected device under Profiles to sync.',
    );
    return false;
  }

  private pcDeviceId(hostId: string): string {
    return (
      [...this.workspaceHosts(), ...this.scopedHosts()].find((host) => host.id === hostId)
        ?.deviceId ?? hostId
    );
  }

  async toggleSyncProfile(name: string, event: Event): Promise<void> {
    const deviceId = this.profileDeviceId();
    if (!deviceId || this.savingProfiles()) return;
    const checked = (event.target as HTMLInputElement).checked;
    const next = checked
      ? Array.from(new Set([...this.syncEnabledProfiles(), name]))
      : this.syncEnabledProfiles().filter((item) => item !== name);
    const before = this.profileChoices();
    this.profileChoices.set({ ...before, [deviceId]: next });
    this.savingProfiles.set(true);
    try {
      if (this.desktop) await window.ea.setMetisWifiProfiles(deviceId, next);
      else if (!androidInterface.setMetisWifiProfiles?.(deviceId, JSON.stringify(next)))
        throw new Error('Could not save Wi-Fi profiles.');
      const host = this.host();
      const fullDevice = this.desktop
        ? (host?.phoneDeviceId ?? host?.workspaceId)
        : this.pcDeviceId(localStorage.getItem(PAIR_ID) ?? '');
      if (
        !next.includes(this.activeProfile()) &&
        deviceId === fullDevice &&
        this.config.sync()?.syncProvider === SyncProviderId.WebDAV
      ) {
        this.config.updateSection('sync', { isEnabled: false });
      }
    } catch {
      this.profileChoices.set(before);
      this.status.set('Could not save Wi-Fi profiles.');
    } finally {
      this.savingProfiles.set(false);
    }
  }

  async switchToProfile(name: string): Promise<void> {
    if (!name.trim() || name.toLowerCase() === this.activeProfile().toLowerCase()) return;
    if (
      !this.desktop &&
      !window.confirm('Metis will close. Reopen it to switch to the selected profile.')
    ) {
      return;
    }
    try {
      if (this.desktop && window.ea) {
        await window.ea.switchMetisProfile(name.trim());
      } else if (!this.desktop && androidInterface.switchMetisProfile) {
        const error = androidInterface.switchMetisProfile(name.trim());
        if (error) throw new Error(error);
      }
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Finish sync and pause time tracking before switching profiles.',
      );
    }
  }

  projectIcon(id: string): string | null | undefined {
    return this.projects().find((project) => project.id === id)?.icon;
  }

  projectColor(id: string): string | null {
    return this.projects().find((project) => project.id === id)?.theme?.primary ?? null;
  }

  pluginDisplayName(id: string): string {
    const manifestName = this.pluginService?.getAllPluginStates().get(id)?.manifest?.name;
    return manifestName || id;
  }

  formatPluginList(ids: readonly string[]): string {
    return ids.map((id) => this.pluginDisplayName(id)).join(', ');
  }

  formatProjectList(ids: readonly string[]): string {
    return ids
      .map((id) => this.projects().find((project) => project.id === id)?.title ?? id)
      .join(', ');
  }

  updateTargetName(event: Event): void {
    this.targetName.set((event.target as HTMLInputElement).value);
  }

  updateEditName(event: Event): void {
    this.editName.set((event.target as HTMLInputElement).value);
  }

  toggleProject(id: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.selectedIds.update((ids) =>
      checked
        ? [...ids.filter((value) => value !== id), id]
        : ids.filter((value) => value !== id),
    );
  }

  togglePlugin(id: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.selectedPluginIds.update((ids) =>
      checked
        ? [...ids.filter((value) => value !== id), id]
        : ids.filter((value) => value !== id),
    );
  }

  toggleEditProject(id: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.editProjectIds.update((ids) =>
      checked
        ? [...ids.filter((value) => value !== id), id]
        : ids.filter((value) => value !== id),
    );
  }

  toggleEditPlugin(id: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.editPluginIds.update((ids) =>
      checked
        ? [...ids.filter((value) => value !== id), id]
        : ids.filter((value) => value !== id),
    );
  }

  startEditTarget(target: MetisSyncTargetSummary): void {
    this.editingTargetId.set(target.scope.targetId);
    this.editName.set(target.scope.name);
    this.editProjectIds.set([...target.scope.projectIds]);
    this.editPluginIds.set([...target.scope.pluginIds]);
  }

  cancelEditTarget(): void {
    this.editingTargetId.set(null);
  }

  startEditPhoneTarget(connection: MetisScopedHostSummary): void {
    if (!connection.scope) return;
    this.editingPhoneHostId.set(connection.id);
    this.editProjectIds.set([...connection.scope.projectIds]);
    this.editPluginIds.set([...connection.scope.pluginIds]);
  }

  cancelEditPhoneTarget(): void {
    this.editingPhoneHostId.set(null);
  }

  async savePhoneTargetScope(): Promise<void> {
    const phoneHost = this.editingPhoneHost();
    if (!phoneHost?.scope) return;
    this.busy.set(true);
    try {
      const nextScope: MetisSyncTargetScope = {
        targetId: phoneHost.scope.targetId,
        revision: phoneHost.scope.revision + 1,
        name: phoneHost.scope.name,
        projectIds: [...this.editProjectIds()].sort(),
        pluginIds: [...this.editPluginIds()].sort(),
      };
      const connection = await this.scopedTransport.reconnectPhone(phoneHost.id);
      await this.scopedSync.assertCanReviseScope(connection);
      await this.scopedTransport.revisePhoneTargetOnHost(phoneHost.id, nextScope);
      await this.scopedSync.reviseScope(
        connection,
        nextScope,
        connection.bootstrapSource === 'pc',
      );
      const updated = await this.scopedTransport.acceptPhoneRevision(
        phoneHost.id,
        nextScope,
      );
      this.rememberDefaultTarget(nextScope.targetId);
      this.editingPhoneHostId.set(null);
      await this.refreshConnections();
      await this.runScoped(updated);
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Could not update the scope on the paired PC. Ensure both devices are connected with no pending deliveries.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async switchToSelectiveSync(): Promise<void> {
    if (
      !window.confirm(
        'Switch this profile from full-profile Wi-Fi sync to selective project and plugin sync? Local tasks, projects, and plugins will not be deleted, and the previous workspace registration will be backed up.',
      )
    )
      return;
    this.busy.set(true);
    try {
      const updated = await window.ea.detachMetisWifiWorkspace();
      this.host.set(updated);
      localStorage.removeItem(PAIR_WORKSPACE);
      localStorage.removeItem(PAIR_ID);
      localStorage.removeItem(PAIR_URL);
      if (this.config.sync()?.syncProvider === SyncProviderId.WebDAV) {
        this.config.updateSection('sync', { isEnabled: false });
      }
      await this.refreshDesktopTargets();
      this.status.set(
        'Switched to selective sync. Select projects and plugins below to offer a target.',
      );
    } catch {
      this.status.set(
        'Could not switch to selective sync. Retry after closing active sync.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async refreshDesktopTargets(): Promise<void> {
    const host = this.host();
    if (!this.desktop || !host) return;
    const { targets, notice } = await this.readDesktopTargets(host);
    if (this.host() !== host) return;
    this.targets.set(targets);
    this.pairingNotice.set(notice);
  }

  private async readDesktopTargets(
    host: MetisWifiHost,
  ): Promise<{ targets: MetisSyncTargetSummary[]; notice: string }> {
    if (host.workspaceId && !host.scope) return { targets: [], notice: '' };
    try {
      return { targets: await window.ea.listMetisWifiTargets(), notice: '' };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Could not read paired devices.';
      const notice = `Wi-Fi target list: ${message} Retrying…`;
      // The authenticated status response also identifies the current target.
      // The mailbox checks its credentials and revision before accepting any data.
      const cached = this.targets();
      if (!host.scope || host.workspaceId !== host.scope.targetId) {
        return { targets: cached, notice };
      }
      const current: MetisSyncTargetSummary = {
        workspaceId: host.workspaceId,
        scope: host.scope,
        previousScope: host.previousScope,
        phoneDeviceId: host.phoneDeviceId,
        password: host.password,
        encryptKey: host.encryptKey,
        bootstrapSource: host.bootstrapSource ?? 'phone',
        scopeReady: !!host.scopeReady,
        revoked: !!host.revoked,
      };
      return {
        targets: [
          current,
          ...cached.filter((target) => target.scope.targetId !== current.scope.targetId),
        ],
        notice,
      };
    }
  }

  private async readDesktopPairing(
    host: MetisWifiHost,
    refresh: boolean,
  ): Promise<{
    host: MetisWifiHost;
    targets: MetisSyncTargetSummary[];
    notice: string;
  }> {
    let updated = host;
    let statusError = '';
    if (refresh) {
      try {
        updated = await window.ea.startMetisWifiHost();
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Could not read host status.';
        statusError = `Wi-Fi host status: ${message} Retrying…`;
      }
    }
    const { targets, notice } = await this.readDesktopTargets(updated);
    return {
      host: updated,
      targets,
      notice: [statusError, notice].filter(Boolean).join(' '),
    };
  }

  async saveTargetScope(): Promise<void> {
    const host = this.host();
    const target = this.editingTarget();
    if (!host || !target) return;
    this.busy.set(true);
    try {
      const nextScope: MetisSyncTargetScope = {
        targetId: target.scope.targetId,
        revision: target.scope.revision + 1,
        name: this.editName().trim() || target.scope.name,
        projectIds: [...this.editProjectIds()].sort(),
        pluginIds: [...this.editPluginIds()].sort(),
      };
      const previousConnection = this.scopedTransport.desktopTargetConnection(
        host,
        target,
      );
      await this.scopedSync.assertCanReviseScope(previousConnection);
      const updated = await window.ea.reviseMetisWifiScope(nextScope);
      if (host.scope?.targetId === nextScope.targetId) this.host.set(updated);
      await this.scopedSync.reviseScope(previousConnection, nextScope, false);
      this.rememberDefaultTarget(nextScope.targetId);
      await this.refreshDesktopTargets();
      this.editingTargetId.set(null);
      this.status.set(
        `Target "${nextScope.name}" updated to revision ${nextScope.revision}. Synchronize both devices to establish the new baseline.`,
      );
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Could not update the scope. Finish pending deliveries first.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  removeRevokedTargets(targets: readonly MetisSyncTargetSummary[]): void {
    const ids = new Set(
      targets.filter((target) => target.revoked).map((target) => target.scope.targetId),
    );
    if (!ids.size) return;
    const removed = new Set([...this.removedRevokedIds(), ...ids]);
    try {
      localStorage.setItem(REMOVED_REVOKED_TARGETS, JSON.stringify([...removed]));
      if (ids.has(this.defaultTargetId())) {
        localStorage.removeItem(DEFAULT_SCOPED_TARGET);
        this.defaultTargetId.set('');
      }
      this.removedRevokedIds.set(removed);
      this.status.set('Revoked targets removed from this list.');
    } catch {
      this.status.set('Could not save the updated target list.');
    }
  }

  async revokeDesktopTarget(target: MetisSyncTargetSummary): Promise<void> {
    if (
      !window.confirm(
        `Revoke "${target.scope.name}"? That device will no longer be able to sync this profile. Source projects and plugins are not deleted.`,
      )
    )
      return;
    this.busy.set(true);
    try {
      await window.ea.revokeMetisWifiTarget(target.scope.targetId);
      if (this.editingTargetId() === target.scope.targetId)
        this.editingTargetId.set(null);
      await this.refreshDesktopTargets();
      this.host.set(await window.ea.startMetisWifiHost());
      this.selectionTargetId.set('');
      this.status.set(
        `Target "${target.scope.name}" revoked. Scan this QR code to select projects on Android, or offer projects here.`,
      );
    } catch {
      this.status.set('Could not revoke the selected target.');
    } finally {
      this.busy.set(false);
    }
  }

  async syncDesktopTarget(target: MetisSyncTargetSummary): Promise<void> {
    const host = this.host();
    if (
      !host ||
      this.busy() ||
      !this.checkProfile(target.phoneDeviceId ?? target.scope.targetId)
    )
      return;
    this.busy.set(true);
    this.selectedProfileDevice.set(target.phoneDeviceId ?? target.scope.targetId);
    this.status.set(`Connecting to ${target.scope.name}…`);
    try {
      this.rememberDefaultTarget(target.scope.targetId);
      await this.runScoped(this.scopedTransport.desktopTargetConnection(host, target));
      await this.refreshDesktopTargets();
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Sync could not start for the selected target.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  private buildScope(): MetisSyncTargetScope {
    const offered =
      this.phonePairing()?.scopeOffer?.scope ?? this.host()?.scopeOffer?.scope;
    if (!this.selectionTargetId())
      this.selectionTargetId.set(
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join(''),
      );
    return {
      targetId: offered?.targetId ?? this.selectionTargetId(),
      revision: offered?.revision ?? 1,
      name: this.targetName().trim(),
      projectIds: [...this.selectedIds()].sort(),
      pluginIds: [...this.selectedPluginIds()].sort(),
    };
  }

  async offerProjects(): Promise<void> {
    const host = this.host();
    if (!host) return;
    this.busy.set(true);
    try {
      const scope = this.buildScope();
      const offer = {
        scope,
        projects: this.choices()
          .filter(({ id }) => scope.projectIds.includes(id))
          .map(({ id, title }) => ({ id, title: title.slice(0, 256) })),
      };
      await this.scopedTransport.prepareDesktopOffer(host, offer);
      this.host.set({ ...host, scopeOffer: offer });
      this.status.set(
        'Selected projects are ready to pair. Scan the QR code on Android.',
      );
    } catch {
      this.status.set('Could not prepare the project selection.');
    } finally {
      this.busy.set(false);
    }
  }

  async clearOffer(): Promise<void> {
    const host = this.host();
    if (!host) return;
    this.busy.set(true);
    try {
      await this.scopedTransport.prepareDesktopOffer(host);
      this.selectionTargetId.set('');
      this.host.set({ ...host, scopeOffer: undefined });
    } catch {
      this.status.set('Could not cancel the project offer.');
    } finally {
      this.busy.set(false);
    }
  }

  /** Probe every eligible pairing before touching either sync provider. */
  async quickSync(): Promise<'standard' | 'manage' | 'synced'> {
    this.status.set('');
    await this.loadProfiles();
    if (this.desktop) {
      const paired = await window.ea.hasMetisWifiPairing();
      if (!paired && !(await this.isCurrentPairing())) return 'standard';
      const host = await window.ea.startMetisWifiHost();
      this.host.set(host);
      if (host.workspaceId && !host.scope) {
        if (
          host.phoneRelayStatus !== 'ready' ||
          !this.profileAllowed(host.phoneDeviceId ?? host.workspaceId)
        )
          return 'manage';
        await this.configureAndSync(host);
        if (this.status() !== 'Full profile synchronized.') return 'manage';
        this.status.set(
          `${this.deviceNameFor(host.workspaceId) || 'Phone'}: ${this.status()}`,
        );
        return 'synced';
      }
      const targets = await window.ea.listMetisWifiTargets();
      this.targets.set(targets);
      const reachable = targets.filter(
        (target) =>
          !target.revoked &&
          target.phoneOnline &&
          this.profileAllowed(target.phoneDeviceId ?? target.scope.targetId),
      );
      if (reachable.length !== 1) return 'manage';
      const target = reachable[0];
      await this.runScoped(this.scopedTransport.desktopTargetConnection(host, target));
      this.status.set(`${target.scope.name}: ${this.status()}`);
      return 'synced';
    }
    const loaded = await this.refreshConnections();
    if (!loaded) return 'manage';
    const saved = [...this.scopedHosts(), ...this.workspaceHosts()];
    if (!saved.length) return (await this.isCurrentPairing()) ? 'manage' : 'standard';
    const eligible = saved.filter((pc) => this.profileAllowed(pc.deviceId ?? pc.id));
    const probes = await Promise.all(
      eligible.map(async (pc) => {
        const { url } = await this.probeHost(pc.id, true);
        return { pc, url };
      }),
    );
    const reachable = probes.filter((item) => item.url);
    if (reachable.length !== 1) return 'manage';
    const { pc, url } = reachable[0];
    const scoped = this.scopedHosts().some((item) => item.id === pc.id);
    const completed = await this.syncPhoneTarget(pc.id, scoped, url);
    return completed ? 'synced' : 'manage';
  }

  private probeHost(id: string, discover: boolean): Promise<{ url?: string }> {
    return wifi.probeWifiHost({ id, discover });
  }

  // Scoped targets have no persistent full-profile relay. Advertise only
  // while Metis is visible and use the saved, pinned address without scanning.
  async advertisePresence(): Promise<void> {
    if (document.hidden || this.desktop) return;
    await this.loadProfiles();
    const hosts = await this.scopedTransport.listScopedHosts();
    await Promise.allSettled(
      hosts
        .filter((pc) => this.profileAllowed(pc.deviceId ?? pc.id))
        .map((pc) => this.probeHost(pc.id, false)),
    );
  }

  protected async checkDesktopPairing(): Promise<void> {
    const host = this.host();
    if (!host?.scopeTransportSupported || this.busy() || this.editingTargetId()) return;
    if (host.workspaceId && !host.scope) return;
    const {
      host: updated,
      targets,
      notice,
    } = await this.readDesktopPairing(host, !host.workspaceId && !host.scopeOffer);
    if (this.destroyRef.destroyed || this.busy() || this.host() !== host) return;
    if (updated.id !== host.id) return;
    if (updated.workspaceId && !updated.scope) {
      this.host.set(updated);
      this.desktopDeviceNameDraft.set(this.deviceNameFor(updated.workspaceId));
      this.pairingNotice.set('');
      if (this.manualOnly) return;
      this.busy.set(true);
      try {
        await this.configureAndSync(updated);
      } catch {
        this.status.set(
          'Full sync could not start. Keep Android open and retry Sync now.',
        );
      } finally {
        this.busy.set(false);
      }
      return;
    }
    const offeredId = updated.scopeOffer?.scope.targetId;
    if (offeredId && targets.some((target) => target.scope.targetId === offeredId)) {
      this.host.set({ ...updated, scopeOffer: undefined });
      this.selectionTargetId.set('');
    } else if (updated.scope) this.host.set(updated);
    this.targets.set(targets);
    this.pairingNotice.set(notice);
    const pending = targets.filter(
      (target) =>
        !target.revoked &&
        this.profileAllowed(target.phoneDeviceId ?? target.scope.targetId) &&
        !target.scopeReady,
    );
    if (pending.length > 1) {
      this.pairingNotice.set(
        'Multiple devices are waiting. Choose Sync now beside the device to continue.',
      );
    }
    if (pending.length !== 1) return;
    const target = pending[0];
    if (this.manualOnly && target.scope.targetId !== offeredId) return;
    const revision = `${target.scope.targetId}:${target.scope.revision}`;
    if (revision === this.failedPairingRevision) return;
    this.busy.set(true);
    try {
      const connection = this.scopedTransport.desktopTargetConnection(updated, target);
      const resolve = (
        conflicts: ScopedConflictItem[],
      ): Promise<DialogConflictResolutionResult | false> =>
        this.resolveScopedConflict(connection.scope.name, conflicts);
      if (await this.scopedSync.bootstrap(connection, resolve)) {
        this.rememberDefaultTarget(target.scope.targetId);
        const result = await this.scopedSync.sync(connection, resolve);
        this.status.set(
          result.awaitingAcknowledgement
            ? 'Selected projects synchronized locally. Sync the other device to acknowledge changes.'
            : 'Selected projects synchronized.',
        );
        await this.refreshDesktopTargets();
      } else if (connection.bootstrapSource === 'pc') {
        this.status.set(
          'Selection sent. Sync on Android to import the projects and add-ons.',
        );
      }
    } catch (error) {
      this.failedPairingRevision = revision;
      this.status.set(
        error instanceof Error ? error.message : 'Unable to check pairing.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  protected async initializePhone(): Promise<void> {
    await this.refreshConnections();
    if (this.destroyRef.destroyed || this.busy()) return;
    if (this.scopedHosts().length || this.workspaceHosts().length)
      this.status.set('Choose a PC to sync, or use Sync beside its name.');
    else if (localStorage.getItem(PAIR_ID))
      this.status.set('Tap Find and sync to reconnect your saved PC.');
    else this.status.set('Scan the QR code displayed on Windows.');
  }

  private async refreshConnections(): Promise<boolean> {
    let loaded = true;
    try {
      const result = await wifi.listWorkspaceHosts();
      this.workspaceSupported.set(result.supported);
      this.workspaceHosts.set(result.hosts);
    } catch {
      this.workspaceHosts.set([]);
      loaded = false;
    }
    try {
      this.scopedHosts.set(await this.scopedTransport.listScopedHosts());
    } catch {
      this.scopedHosts.set([]);
      loaded = false;
    }
    return loaded;
  }

  async renameConnection(connection: { id: string; label: string }): Promise<void> {
    const label = window.prompt('Name this PC', connection.label)?.trim();
    if (!label) return;
    try {
      await wifi.renameWorkspaceHost({ id: connection.id, label });
      this.saveDeviceName(connection.id, label);
      await this.refreshConnections();
    } catch {
      this.status.set('Unable to rename the connection.');
    }
  }

  async disconnectConnection(id: string): Promise<void> {
    if (
      !window.confirm(
        'Disconnect this PC from the phone workspace? Scan its QR code again to reconnect.',
      )
    )
      return;
    try {
      await wifi.disconnectWorkspaceHost({ id });
      await this.refreshConnections();
      if (localStorage.getItem(PAIR_ID) === id) {
        this.config.updateSection('sync', { isEnabled: false });
        localStorage.removeItem(PAIR_ID);
        localStorage.removeItem(PAIR_URL);
      }
      this.status.set('PC disconnected.');
    } catch {
      this.status.set('Unable to disconnect the PC.');
    }
  }

  async disconnectScopedConnection(id: string): Promise<void> {
    if (
      !window.confirm(
        'Remove this selected-project connection from this device? Local projects will not be deleted. Scan its QR code again to reconnect.',
      )
    )
      return;
    try {
      await wifi.disconnectWorkspaceHost({ id });
      localStorage.removeItem(`metis-scoped-pending-${id}`);
      await this.refreshConnections();
      this.status.set('Selected-project connection removed.');
    } catch {
      this.status.set('Unable to remove the selected-project connection.');
    }
  }

  async changeAdapter(event: Event): Promise<void> {
    const url = (event.target as HTMLSelectElement).value;
    const adapter = this.host()?.adapters?.find(
      (item) => url === `https://${item.address}:2347/`,
    );
    if (!adapter || this.busy()) return;
    this.busy.set(true);
    try {
      this.host.set(await window.ea.startMetisWifiHost(adapter.address));
      this.status.set('Network changed. Reconnect on Android or scan the new QR code.');
    } catch {
      this.status.set('Could not start the host on the selected network.');
    } finally {
      this.busy.set(false);
    }
  }

  async openHost(): Promise<void> {
    this.busy.set(true);
    this.status.set('Starting the Wi-Fi host…');
    try {
      const host = await window.ea.startMetisWifiHost();
      this.host.set(host);
      if (host.workspaceId) {
        this.desktopDeviceNameDraft.set(this.deviceNameFor(host.workspaceId));
      }
      this.targetName.set(host.scopeOffer?.scope.name ?? 'New target');
      this.selectedIds.set(host.scopeOffer?.scope.projectIds ?? []);
      this.selectedPluginIds.set(host.scopeOffer?.scope.pluginIds ?? []);
      await this.refreshDesktopTargets();
      this.status.set('');
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : this.host()
            ? 'The Wi-Fi host is running, but sync could not start. Check the sync status and retry.'
            : 'Could not start the bundled Wi-Fi host. Check your network connection and Windows Firewall, then retry.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async syncDesktop(): Promise<void> {
    const previous = this.host();
    if (!previous || this.busy()) return;
    this.busy.set(true);
    try {
      const { host, targets, notice } = await this.readDesktopPairing(previous, true);
      if (host.id !== previous.id)
        throw new Error('Wi-Fi host changed. Reopen Wi-Fi Sync.');
      this.host.set(host);
      this.targets.set(targets);
      this.pairingNotice.set(notice);
      const activeTargets = targets.filter((target) => !target.revoked);
      const selected = this.selectedProfileDevice();
      const matching = selected
        ? activeTargets.filter(
            (target) => (target.phoneDeviceId ?? target.scope.targetId) === selected,
          )
        : activeTargets;
      if (
        selected &&
        !matching.length &&
        (activeTargets.length ||
          !host.workspaceId ||
          (host.phoneDeviceId ?? host.workspaceId) !== selected)
      ) {
        this.status.set('The selected device is unavailable. Choose a paired target.');
        return;
      }
      const remembered = matching.find(
        (target) => target.scope.targetId === this.defaultTargetId(),
      );
      const chosen = remembered ?? (matching.length === 1 ? matching[0] : null);
      if (chosen) {
        if (!this.checkProfile(chosen.phoneDeviceId ?? chosen.scope.targetId)) return;
        this.rememberDefaultTarget(chosen.scope.targetId);
        await this.runScoped(this.scopedTransport.desktopTargetConnection(host, chosen));
      } else if (activeTargets.length > 1) {
        this.status.set(
          'Choose Sync now on a target above to set your default and synchronize it.',
        );
      } else if (host.scope && !host.revoked) {
        await this.runScoped(this.scopedTransport.desktopConnection(host));
      } else if (host.scopeOffer) {
        this.status.set('Scan the QR code on Android to confirm the selected projects.');
      } else if (host.revoked) {
        this.status.set(
          'The previous target was revoked. Offer a new project selection to pair again.',
        );
      } else if (!notice) {
        await this.configureAndSync(host);
      }
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Sync could not start. Check the existing sync status and retry.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async scan(): Promise<void> {
    this.busy.set(true);
    try {
      const { text } = await wifi.scan();
      if (!text) return;
      const pairing = text.startsWith('M2:')
        ? await wifi.redeem({ code: text })
        : (JSON.parse(text) as MetisWifiPairing);
      if ('requiresScopeOffer' in pairing) {
        if (pairing.offerExpired) {
          this.status.set(
            'The project offer expired. Create a new offer on Windows and scan its QR code again.',
          );
        } else if (this.scopedHosts().some((host) => host.id === pairing.id)) {
          await this.syncPhoneTarget(pairing.id, true, pairing.url);
        } else {
          this.status.set(
            'Create a new project offer on Windows, then scan its QR code again.',
          );
        }
        return;
      }
      if (
        pairing.v !== 1 ||
        pairing.userName !== 'metis' ||
        typeof pairing.password !== 'string' ||
        pairing.password.length < 32 ||
        typeof pairing.encryptKey !== 'string' ||
        pairing.encryptKey.length < 32 ||
        !/^[0-9a-f]{64}$/.test(pairing.id) ||
        typeof pairing.ca !== 'string' ||
        typeof pairing.url !== 'string'
      )
        throw new Error('Invalid pairing');
      const localProfile = androidInterface.getMetisProfiles
        ? (JSON.parse(androidInterface.getMetisProfiles()).active as string)
        : 'Default';
      if ((pairing.profile || 'Default').toLowerCase() !== localProfile.toLowerCase()) {
        this.status.set(
          'Select the matching profile on Windows and Android before pairing.',
        );
        return;
      }
      const knownFull = this.workspaceHosts().find((item) => item.id === pairing.id);
      const knownScoped = this.scopedHosts().find((item) => item.id === pairing.id);
      if (
        (pairing.scopeOffer || pairing.phoneSelectionOnly) &&
        !this.canPairSelected(pairing)
      ) {
        this.phonePairing.set(null);
        return;
      }
      const existingName =
        knownFull?.label || knownScoped?.label || this.deviceNameFor(pairing.id);
      const supportsChoice =
        pairing.scopeTransportSupported &&
        this.workspaceSupported() &&
        (!pairing.workspaceId || !!pairing.scopeOffer);
      if (!this.profileAllowed(pairing.deviceId ?? pairing.id)) {
        this.phonePairing.set(pairing);
        this.selectedProfileDevice.set(pairing.deviceId ?? pairing.id);
        this.checkProfile(pairing.deviceId ?? pairing.id);
        return;
      }
      if (pairing.scope && !pairing.scopeOffer) {
        this.phonePairing.set(pairing);
        this.pairMode.set('scoped');
        this.targetName.set(
          existingName || pairing.scope.name || `PC ${pairing.id.slice(0, 8)}`,
        );
        this.selectedIds.set([...pairing.scope.projectIds]);
        this.selectedPluginIds.set([...pairing.scope.pluginIds]);
        this.status.set('Name this PC and confirm the selected-project connection.');
        return;
      }
      if (supportsChoice || (!existingName && !pairing.workspaceId)) {
        this.phonePairing.set(pairing);
        this.pairMode.set(
          pairing.scopeOffer || pairing.phoneSelectionOnly ? 'scoped' : 'full',
        );
        this.selectionTargetId.set(
          pairing.phoneSelectionOnly
            ? ''
            : (localStorage.getItem(`metis-scoped-pending-${pairing.id}`) ?? ''),
        );
        this.targetName.set(
          existingName ||
            pairing.scopeOffer?.scope.name ||
            `PC ${pairing.id.slice(0, 8)}`,
        );
        this.selectedIds.set(pairing.scopeOffer?.scope.projectIds ?? []);
        this.selectedPluginIds.set(pairing.scopeOffer?.scope.pluginIds ?? []);
        this.status.set(
          pairing.scopeOffer
            ? 'Name this PC and confirm the offered projects and plugins.'
            : pairing.phoneSelectionOnly
              ? 'Choose the projects to send from this phone to Windows.'
              : 'Name this PC and choose Full sync (default) or Selected projects.',
        );
        return;
      }
      await this.pairFull({ ...pairing, label: existingName || undefined });
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Pairing failed. Scan the current Windows QR code.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async confirmUnifiedPairing(): Promise<void> {
    const pairing = this.phonePairing();
    if (!pairing) return;
    if (!this.checkProfile(pairing.deviceId ?? pairing.id)) return;
    const label = this.targetName().trim().slice(0, 80);
    if (!label) {
      this.status.set('Enter a local name for this PC first.');
      return;
    }
    this.saveDeviceName(pairing.id, label);
    const labeledPairing: MetisWifiPairing = { ...pairing, label };
    if (pairing.scope && !pairing.scopeOffer) {
      this.busy.set(true);
      try {
        const connection = await this.scopedTransport.provisionPhone(
          labeledPairing,
          pairing.scope,
          pairing.bootstrapSource ?? 'phone',
        );
        this.phonePairing.set(null);
        await this.refreshConnections();
        await this.runScoped(connection);
      } catch (error) {
        this.status.set(
          error instanceof Error
            ? error.message
            : 'Could not synchronize the selected projects.',
        );
      } finally {
        this.busy.set(false);
      }
      return;
    }
    if (
      this.pairMode() === 'full' &&
      !pairing.scopeOffer &&
      !pairing.phoneSelectionOnly
    ) {
      await this.pairFullProfile(labeledPairing);
      return;
    }
    await this.pairSelected(labeledPairing);
  }

  private canPairSelected(pairing: MetisWifiPairing): boolean {
    if (this.workspaceHosts().some((pc) => pc.id === pairing.id)) {
      this.status.set(
        'This PC is still under Full-sync PCs. Remove it on Android, then scan the selected-project offer again.',
      );
      return false;
    }
    const existing = this.scopedHosts().find((pc) => pc.id === pairing.id);
    // Android verifies that the previous target was revoked before replacing it.
    if (existing && !pairing.phoneSelectionOnly && !pairing.scopeOffer) {
      this.status.set(
        'This PC already has a selected-project connection. Edit or remove it before pairing a new offer.',
      );
      return false;
    }
    return true;
  }

  async pairSelected(overridePairing?: MetisWifiPairing): Promise<void> {
    const pairing = overridePairing ?? this.phonePairing();
    if (
      !pairing ||
      !this.checkProfile(pairing.deviceId ?? pairing.id) ||
      !this.canPairSelected(pairing)
    )
      return;
    this.busy.set(true);
    try {
      const scope = this.buildScope();
      if (
        scope.pluginIds.length &&
        !window.confirm(
          `${this.pluginScopeNotice}\n\nShare ${this.formatPluginList(scope.pluginIds)}?`,
        )
      ) {
        this.status.set('Pairing cancelled.');
        return;
      }
      localStorage.setItem(`metis-scoped-pending-${pairing.id}`, scope.targetId);
      const connection = await this.scopedTransport.provisionPhone(
        pairing,
        scope,
        pairing.scopeOffer ? 'pc' : 'phone',
      );
      localStorage.removeItem(`metis-scoped-pending-${pairing.id}`);
      this.phonePairing.set(null);
      await this.refreshConnections();
      await this.runScoped(connection);
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Could not synchronize the selected projects.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async pairFullProfile(overridePairing?: MetisWifiPairing): Promise<void> {
    const pairing = overridePairing ?? this.phonePairing();
    if (!pairing || pairing.scopeOffer || pairing.phoneSelectionOnly) return;
    this.busy.set(true);
    try {
      await this.pairFull(pairing);
      this.phonePairing.set(null);
    } catch (error) {
      this.status.set(
        error instanceof Error ? error.message : 'Could not connect the full profile.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  private async pairFull(pairing: MetisWifiPairing): Promise<void> {
    if (!this.checkProfile(pairing.deviceId ?? pairing.id)) return;
    if (!(await this.confirmPairing(pairing.id))) return;
    if (pairing.hubSupported && this.workspaceSupported()) {
      if (
        !pairing.workspaceId &&
        !localStorage.getItem(PAIR_WORKSPACE) &&
        !window.confirm(
          'Use your phone as the shared sync workspace for this profile? Your existing Windows sync files will be retained.',
        )
      )
        return;
      const shared = await wifi.connectWorkspaceHost({ host: pairing });
      this.rememberDefaultFullHost(pairing.id);
      if (pairing.label) this.saveDeviceName(pairing.id, pairing.label);
      await this.refreshConnections();
      await this.configureAndSync(shared, true);
    } else {
      if (pairing.workspaceId) {
        this.status.set('Phone workspace sync requires Android 9 or newer.');
        return;
      }
      if (localStorage.getItem(PAIR_WORKSPACE)) {
        this.status.set(
          'Update Metis on this PC before connecting it to the phone workspace.',
        );
        return;
      }
      await wifi.pair({ url: pairing.url, ca: pairing.ca, id: pairing.id });
      await this.configureAndSync(pairing, true);
    }
  }

  async connectScopedSaved(id: string, scannedUrl?: string): Promise<void> {
    if (!this.busy()) await this.syncPhoneTarget(id, true, scannedUrl);
  }

  private async syncPhoneTarget(
    id: string,
    scoped: boolean,
    scannedUrl?: string,
  ): Promise<boolean> {
    const deviceId = this.pcDeviceId(id);
    if (!this.checkProfile(deviceId)) return false;
    const pc = scoped
      ? this.scopedHosts().find((item) => item.id === id)
      : this.workspaceHosts().find((item) => item.id === id);
    const label = pc?.label || 'Selected PC';
    this.busy.set(true);
    this.selectedProfileDevice.set(deviceId);
    this.status.set(`Connecting to ${label}…`);
    try {
      if (scoped) {
        await this.syncSavedSelection(id, scannedUrl);
      } else {
        await this.syncSavedWorkspace(id, scannedUrl);
      }
      return scoped || this.status() === 'Full profile synchronized.';
    } catch (error) {
      this.status.set(
        error instanceof Error
          ? error.message
          : 'Unable to connect. Open Wi-Fi Sync on this PC and retry.',
      );
      return false;
    } finally {
      this.status.set(`${label}: ${this.status()}`);
      this.busy.set(false);
    }
  }

  private async syncSavedSelection(id: string, scannedUrl?: string): Promise<void> {
    const saved = this.scopedHosts().find((item) => item.id === id);
    const connection = await this.scopedTransport.reconnectPhone(id, scannedUrl);
    if (
      connection.role !== 'phone' ||
      connection.hostId !== id ||
      (saved?.scope && connection.scope.targetId !== saved.scope.targetId)
    ) {
      throw new Error('The paired target changed. Refresh the connection list.');
    }
    await this.runScoped(connection);
  }

  private async runScoped(connection: ScopedWifiConnection): Promise<void> {
    const deviceId =
      connection.role === 'phone'
        ? this.pcDeviceId(connection.hostId)
        : (this.targets().find(
            (target) => target.scope.targetId === connection.scope.targetId,
          )?.phoneDeviceId ??
          this.host()?.phoneDeviceId ??
          connection.scope.targetId);
    if (!this.checkProfile(deviceId)) return;
    if (connection.role === 'phone' && connection.revoked) {
      this.status.set(
        'This target was revoked on the PC. Remove it here or pair again with a new QR code.',
      );
      return;
    }
    if (connection.role === 'phone' && connection.pendingScope) {
      const diff = computeScopeRevisionDiff(connection.scope, connection.pendingScope);
      const lines = [
        `Update "${connection.pendingScope.name}" from rev ${diff.fromRevision} to rev ${diff.toRevision}?`,
      ];
      if (diff.addedProjectIds.length) {
        lines.push(`Added projects: ${this.formatProjectList(diff.addedProjectIds)}`);
      }
      if (diff.removedProjectIds.length) {
        lines.push(
          `Removed projects (this target only; source profile keeps them): ${this.formatProjectList(diff.removedProjectIds)}`,
        );
      }
      if (diff.addedPluginIds.length) {
        lines.push(this.pluginScopeNotice);
        lines.push(`Added plugins: ${this.formatPluginList(diff.addedPluginIds)}`);
      }
      if (diff.removedPluginIds.length) {
        lines.push(
          `Removed plugins (this target only): ${this.formatPluginList(diff.removedPluginIds)}`,
        );
      }
      if (!window.confirm(lines.join('\n'))) {
        this.status.set('Scope update postponed. Sync is paused until you confirm it.');
        return;
      }
      await this.scopedSync.assertCanReviseScope(connection);
      await this.scopedSync.reviseScope(
        connection,
        connection.pendingScope,
        connection.bootstrapSource === 'pc',
      );
      connection = await this.scopedTransport.acceptPhoneRevision(
        connection.hostId,
        connection.pendingScope,
      );
    }
    this.rememberDefaultTarget(connection.scope.targetId);
    this.status.set('Synchronizing selected projects…');
    const resolve = (
      conflicts: ScopedConflictItem[],
    ): Promise<DialogConflictResolutionResult | false> =>
      this.resolveScopedConflict(connection.scope.name, conflicts);
    if (!(await this.scopedSync.bootstrap(connection, resolve))) {
      this.status.set(
        connection.role === 'phone'
          ? 'Initial sync is waiting for Windows. Open Wi-Fi Sync on that PC, resolve any conflict, then sync this PC again.'
          : 'Initial sync is waiting for Android. Open Wi-Fi Sync on the phone and sync this PC.',
      );
      return;
    }
    const result = await this.scopedSync.sync(connection, resolve);
    this.status.set(
      result.conflictKeptLocal
        ? `Kept local changes for ${result.conflictKeptLocal} conflicting field(s) and sent updates back.`
        : result.awaitingAcknowledgement
          ? 'Changes sent. Synchronize the other device to acknowledge them.'
          : result.received
            ? 'Selected project changes received.'
            : result.sent
              ? 'Selected project changes sent.'
              : 'No changes exchanged for the selected projects.',
    );
  }

  private async resolveScopedConflict(
    targetName: string,
    conflicts: ScopedConflictItem[],
  ): Promise<DialogConflictResolutionResult | false> {
    const remoteTimes = conflicts
      .map((item) => item.remoteModified ?? 0)
      .filter((time) => time > 0);
    const localTimes = conflicts
      .map((item) => item.localModified ?? 0)
      .filter((time) => time > 0);
    const remoteLastUpdate = remoteTimes.length ? Math.max(...remoteTimes) : null;
    const localLastUpdate = localTimes.length ? Math.max(...localTimes) : 0;
    const summaryMap = new Map<string, string[]>();
    for (const item of conflicts) {
      const label = item.title?.trim() || item.id;
      const fields = summaryMap.get(label) ?? [];
      if (!fields.includes(item.field)) fields.push(item.field);
      summaryMap.set(label, fields);
    }
    const entries = [...summaryMap.entries()].map(
      ([label, fields]) => `${label} (${fields.join(', ')})`,
    );
    const shown = entries.slice(0, 3).join('; ');
    const more = entries.length > 3 ? ` +${entries.length - 3} more` : '';
    const detail = `${shown}${more}`;
    const res = await firstValueFrom(
      this.dialog
        .open<DialogSyncConflictComponent, unknown, DialogConflictResolutionResult>(
          DialogSyncConflictComponent,
          {
            data: {
              reason: ConflictReason.BothNewerLastSync,
              remote: {
                lastUpdate: remoteLastUpdate,
                lastUpdateAction: `${targetName} — ${detail}`,
                revMap: {},
                crossModelVersion: 4,
                mainModelData: {},
              },
              local: {
                lastUpdate: localLastUpdate,
                lastSyncedUpdate: null,
                lastUpdateAction: `Local — ${detail}`,
                metaRev: null,
                revMap: {},
                crossModelVersion: 4,
              },
              localUnsyncedOpsCount: conflicts.length,
            },
          },
        )
        .afterClosed(),
    );
    return res ?? false;
  }

  async reconnect(all = false): Promise<void> {
    if (this.busy()) return;
    const hosts = [...this.scopedHosts(), ...this.workspaceHosts()];
    if (!all && hosts.length) {
      const selected = hosts.filter(
        (pc) => (pc.deviceId ?? pc.id) === this.profileDeviceId(),
      );
      if (selected.length !== 1) {
        this.status.set('Use Sync beside the PC you want to connect to.');
        return;
      }
      const pc = selected[0];
      await this.syncPhoneTarget(
        pc.id,
        this.scopedHosts().some((item) => item.id === pc.id),
      );
      return;
    }
    this.busy.set(true);
    this.status.set('Finding your Windows device…');
    try {
      const saved = this.workspaceHosts().filter((pc) =>
        this.profileAllowed(pc.deviceId ?? pc.id),
      );
      const scopedList = this.scopedHosts().filter((pc) =>
        this.profileAllowed(pc.deviceId ?? pc.id),
      );
      if (
        !saved.length &&
        !scopedList.length &&
        (this.workspaceHosts().length || this.scopedHosts().length)
      ) {
        this.status.set('Enable this profile for a paired PC under Profiles to sync.');
        return;
      }
      if (saved.length || scopedList.length) {
        const reports: string[] = [];
        const syncOne = async (
          label: string,
          sync: () => Promise<void>,
        ): Promise<void> => {
          this.status.set(`Connecting to ${label}…`);
          try {
            await sync();
            reports.push(`${label}: ${this.status()}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Unable to connect.';
            reports.push(`${label}: ${message}`);
          }
        };
        // Apply selected changes first so the full workspace can upload them on this pass.
        for (const pc of scopedList) {
          await syncOne(pc.label, () => this.syncSavedSelection(pc.id));
        }
        for (const pc of saved) {
          await syncOne(pc.label, () => this.syncSavedWorkspace(pc.id));
        }
        this.status.set(reports.join('\n'));
        return;
      }
      const pairingId = localStorage.getItem(PAIR_ID);
      if (pairingId && !this.checkProfile(this.pcDeviceId(pairingId))) return;
      const current = await this.manager.getProviderConfig(SyncProviderId.WebDAV);
      if (
        !pairingId ||
        !(await this.isCurrentPairing()) ||
        !current?.password ||
        !current.encryptKey ||
        current.userName !== 'metis'
      ) {
        this.status.set('Scan a Windows pairing code first.');
        return;
      }
      const { url } = await wifi.discover();
      if (!url) {
        this.status.set(
          'Windows was not found. Open Wi-Fi Sync on Windows or scan its QR code.',
        );
        return;
      }
      await this.configureAndSync({
        id: pairingId,
        url,
        password: current.password,
        encryptKey: current.encryptKey,
        userName: current.userName,
      });
    } catch {
      this.status.set('Could not reconnect. Scan the current Windows QR code.');
    } finally {
      this.busy.set(false);
    }
  }

  async connectAtAddress(id: string, value: string, scoped: boolean): Promise<void> {
    const address = value.trim();
    if (!/^(?:https:\/\/)?(?:\d{1,3}\.){3}\d{1,3}(?::2347)?\/?$/.test(address)) {
      this.status.set('Enter the IPv4 address shown in Wi-Fi Sync on Windows.');
      return;
    }
    const ip = address.replace(/^https:\/\//, '').replace(/(?::2347)?\/?$/, '');
    const url = `https://${ip}:2347/`;
    if (scoped) await this.connectScopedSaved(id, url);
    else await this.connectSaved(id, url);
  }

  async connectSaved(id: string, scannedUrl?: string): Promise<void> {
    if (!this.busy()) await this.syncPhoneTarget(id, false, scannedUrl);
  }

  private async syncSavedWorkspace(id: string, scannedUrl?: string): Promise<void> {
    const pairing = await wifi.reconnectWorkspaceHost({ id, scannedUrl });
    if (pairing.id !== id) throw new Error('Windows returned a different paired PC.');
    this.rememberDefaultFullHost(id);
    await this.configureAndSync(pairing, true);
  }

  private async configureAndSync(
    pairing: Pick<
      MetisWifiPairing,
      | 'id'
      | 'deviceId'
      | 'phoneDeviceId'
      | 'phoneRelayStatus'
      | 'url'
      | 'userName'
      | 'password'
      | 'encryptKey'
      | 'workspaceId'
      | 'scope'
      | 'scopeReady'
    >,
    confirmed = false,
  ): Promise<void> {
    if (pairing.scope) {
      this.status.set('This selective sync target is not ready.');
      return;
    }
    const deviceId = this.desktop
      ? (pairing.phoneDeviceId ?? pairing.workspaceId ?? pairing.id)
      : (pairing.deviceId ?? this.pcDeviceId(pairing.id));
    if (!this.checkProfile(deviceId)) return;
    if (this.desktop && pairing.phoneRelayStatus === 'offline') {
      this.status.set(RELAY_FAILURES.offline!);
      return;
    }
    const current = this.config.sync();
    if (
      !confirmed &&
      pairing.workspaceId &&
      localStorage.getItem(PAIR_WORKSPACE) !== pairing.workspaceId
    ) {
      if (
        !window.confirm(
          'Connect this profile to the phone workspace? Keep a backup before merging existing data.',
        )
      )
        return;
    } else if (!confirmed && !(await this.confirmPairing(pairing.id))) return;
    const next = {
      baseUrl: pairing.url,
      userName: pairing.userName,
      password: pairing.password,
      syncFolderPath: pairing.workspaceId
        ? `/metis-hub/${pairing.workspaceId}/super-productivity`
        : '/super-productivity',
      encryptKey: pairing.encryptKey,
      isEncryptionEnabled: true,
    };
    const previous = await this.manager.getProviderConfig(SyncProviderId.WebDAV);
    if (
      !previous ||
      Object.entries(next).some(
        ([key, value]) => previous[key as keyof typeof next] !== value,
      )
    ) {
      await this.manager.setProviderConfig(SyncProviderId.WebDAV, next);
      if (previous?.encryptKey !== next.encryptKey) clearSessionKeyCache();
    }
    if (
      !current?.isEnabled ||
      current.syncProvider !== SyncProviderId.WebDAV ||
      !current.isEncryptionEnabled ||
      !current.isManualSyncOnly
    )
      this.config.updateSection('sync', {
        isEnabled: true,
        syncProvider: SyncProviderId.WebDAV,
        isEncryptionEnabled: true,
        isManualSyncOnly: true,
        syncInterval: current?.syncInterval ?? 300000,
      });
    localStorage.setItem(PAIR_ID, pairing.id);
    localStorage.setItem(PAIR_URL, pairing.url);
    if (pairing.workspaceId) localStorage.setItem(PAIR_WORKSPACE, pairing.workspaceId);
    else localStorage.removeItem(PAIR_WORKSPACE);
    this.status.set('Synchronizing…');
    await firstValueFrom(
      this.manager.isProviderReady$.pipe(
        filter(
          (ready) =>
            ready && this.manager.getActiveProvider()?.id === SyncProviderId.WebDAV,
        ),
        timeout(10000),
      ),
    );
    const result = await this.syncWrapper.sync(true);
    if (
      result === SyncStatus.InSync ||
      result === SyncStatus.UpdateRemote ||
      result === SyncStatus.UpdateRemoteAll ||
      result === SyncStatus.UpdateLocal ||
      result === SyncStatus.UpdateLocalAll
    ) {
      this.status.set('Full profile synchronized.');
      return;
    }
    this.status.set('Full sync did not complete. Check the sync status in the main app.');
    if (this.desktop && pairing.workspaceId && result === 'HANDLED_ERROR') {
      const currentHost = await window.ea.startMetisWifiHost().catch(() => undefined);
      if (currentHost?.workspaceId !== pairing.workspaceId) return;
      const status = currentHost.phoneRelayStatus;
      const message = status && RELAY_FAILURES[status];
      if (message) this.status.set(message);
    }
  }

  private async isCurrentPairing(): Promise<boolean> {
    if (this.config.sync()?.syncProvider !== SyncProviderId.WebDAV) return false;
    const current = await this.manager.getProviderConfig(SyncProviderId.WebDAV);
    return (
      !!current &&
      current.baseUrl === localStorage.getItem(PAIR_URL) &&
      current.userName === 'metis'
    );
  }

  private async confirmPairing(id: string): Promise<boolean> {
    if (!this.config.sync()?.isEnabled) return true;
    if (localStorage.getItem(PAIR_ID) === id && (await this.isCurrentPairing()))
      return true;
    return window.confirm(
      'Use this Wi-Fi host for sync? Your existing sync connection will be replaced.',
    );
  }
}

@Component({
  selector: 'metis-wifi-dialog',
  imports: [MatDialogModule, MatButtonModule, MatIconModule],
  template: `
    <h2 mat-dialog-title>Wi-Fi Sync</h2>
    <mat-dialog-content>
      @if (host(); as pairing) {
        <p>Active profile: {{ pairing.profile || 'Default' }}</p>
        @if (pairing.workspaceId && !pairing.scope) {
          <section
            style="border: 1px solid currentColor; border-radius: 6px; padding: 10px; margin-bottom: 12px;"
          >
            <p style="margin: 0 0 6px 0;">
              <strong>Full-profile workspace is active</strong>
              @if (deviceNameFor(pairing.workspaceId)) {
                · {{ deviceNameFor(pairing.workspaceId) }}
              }
            </p>
            <div
              style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px;"
            >
              <label
                >Paired device name
                <input
                  [value]="desktopDeviceNameDraft()"
                  (input)="updateDesktopDeviceNameDraft($event)"
                  placeholder="e.g. My Phone"
                  maxlength="80"
              /></label>
              <button
                mat-stroked-button
                [disabled]="busy() || !desktopDeviceNameDraft().trim()"
                (click)="saveDesktopDeviceName(pairing.workspaceId)"
              >
                {{ hasSavedDeviceName(pairing.workspaceId) ? 'Rename' : 'Save name' }}
              </button>
            </div>
            @if (!hasSavedDeviceName(pairing.workspaceId)) {
              <p style="margin: 0 0 8px 0; font-size: 0.9em; opacity: 0.9;">
                First time syncing with this phone — assign a local name so you can
                recognize it in Settings.
              </p>
            }
            <p style="margin: 0 0 8px 0; opacity: 0.85;">
              Full sync is the default for this workspace. You can also switch this
              profile to selective project and plugin sync — switching keeps all local
              tasks, projects, and plugins and backs up the previous workspace file.
            </p>
            <button
              mat-stroked-button
              [disabled]="busy()"
              (click)="switchToSelectiveSync()"
            >
              Switch to selective sync
            </button>
          </section>
        }
        @if (visibleTargets().length) {
          <section>
            <h3>Sync targets in this profile</h3>
            @if (revokedTargets().length > 1) {
              <button
                mat-button
                [disabled]="busy()"
                (click)="removeRevokedTargets(revokedTargets())"
              >
                Remove all revoked from list
              </button>
            }
            @for (target of visibleTargets(); track target.scope.targetId) {
              <div
                style="border: 1px solid currentColor; border-radius: 6px; padding: 8px; margin-bottom: 8px;"
              >
                <p style="margin: 0 0 4px 0;">
                  <strong>{{ target.scope.name }}</strong>
                  @if (defaultTargetId() === target.scope.targetId) {
                    <span style="margin-left: 6px; font-size: 0.85em; opacity: 0.8;"
                      >(Default)</span
                    >
                  }
                  · rev {{ target.scope.revision }} ·
                  @if (target.revoked) {
                    Revoked
                  } @else if (target.scopeReady) {
                    Ready
                  } @else {
                    Pending baseline
                  }
                  · {{ target.scope.projectIds.length }} projects ·
                  {{ target.scope.pluginIds.length }} plugins
                </p>
                <p style="margin: 0 0 6px 0; opacity: 0.8;">
                  {{ formatProjectList(target.scope.projectIds) }}
                </p>
                @if (!target.revoked) {
                  <button
                    mat-button
                    [disabled]="busy()"
                    (click)="syncDesktopTarget(target)"
                  >
                    Sync now
                  </button>
                  <button
                    mat-button
                    [disabled]="busy()"
                    (click)="startEditTarget(target)"
                  >
                    Edit scope
                  </button>
                  <button
                    mat-button
                    [disabled]="busy()"
                    (click)="revokeDesktopTarget(target)"
                  >
                    Revoke
                  </button>
                } @else {
                  <button
                    mat-button
                    [disabled]="busy()"
                    (click)="removeRevokedTargets([target])"
                  >
                    Remove from list
                  </button>
                }
              </div>
            }
          </section>
        }
        @if (editingTarget(); as target) {
          <fieldset style="margin-bottom: 12px;">
            <legend>
              Edit "{{ target.scope.name }}" (creates rev {{ target.scope.revision + 1 }})
            </legend>
            <label
              >Target name
              <input
                [value]="editName()"
                (input)="updateEditName($event)"
                maxlength="80"
            /></label>
            <p style="margin: 8px 0 4px 0;">Projects to sync</p>
            @for (project of projects(); track project.id) {
              <div>
                <label
                  ><input
                    type="checkbox"
                    [checked]="editProjectIds().includes(project.id)"
                    (change)="toggleEditProject(project.id, $event)"
                  />
                  @if (project.icon && isMaterialIcon(project.icon)) {
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      [style.color]="project.theme?.primary || null"
                      >{{ project.icon }}</mat-icon
                    >
                  } @else if (project.icon) {
                    <span style="margin: 0 4px;">{{ project.icon }}</span>
                  } @else {
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      [style.color]="project.theme?.primary || null"
                      >folder</mat-icon
                    >
                  }
                  {{ project.title }}</label
                >
              </div>
            }
            @if (pluginChoices().length) {
              <p>{{ pluginScopeNotice }}</p>
              <p style="margin: 8px 0 4px 0;">Plugins to sync</p>
              @for (pluginId of pluginChoices(); track pluginId) {
                <div>
                  <label
                    ><input
                      type="checkbox"
                      [checked]="editPluginIds().includes(pluginId)"
                      (change)="toggleEditPlugin(pluginId, $event)"
                    />
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      >extension</mat-icon
                    >
                    {{ pluginDisplayName(pluginId) }}</label
                  >
                </div>
              }
            }
            @if (editDiff(); as diff) {
              <div style="margin: 8px 0; font-size: 0.9em;">
                @if (diff.addedProjectIds.length) {
                  <p style="margin: 2px 0;">
                    + Added projects: {{ formatProjectList(diff.addedProjectIds) }}
                  </p>
                }
                @if (diff.removedProjectIds.length) {
                  <p style="margin: 2px 0;">
                    − Removed projects (target only):
                    {{ formatProjectList(diff.removedProjectIds) }}
                  </p>
                }
                @if (diff.addedPluginIds.length) {
                  <p style="margin: 2px 0;">
                    + Added plugins: {{ diff.addedPluginIds.join(', ') }}
                  </p>
                }
                @if (diff.removedPluginIds.length) {
                  <p style="margin: 2px 0;">
                    − Removed plugins (target only):
                    {{ diff.removedPluginIds.join(', ') }}
                  </p>
                }
                @if (
                  !diff.addedProjectIds.length &&
                  !diff.removedProjectIds.length &&
                  !diff.addedPluginIds.length &&
                  !diff.removedPluginIds.length
                ) {
                  <p style="margin: 2px 0;">No project or plugin changes selected.</p>
                }
              </div>
            }
            <button
              mat-flat-button
              [disabled]="busy() || !editProjectIds().length"
              (click)="saveTargetScope()"
            >
              Save scope (rev {{ target.scope.revision + 1 }})
            </button>
            <button
              mat-button
              [disabled]="busy()"
              (click)="cancelEditTarget()"
            >
              Cancel
            </button>
          </fieldset>
        }
        @if (pairing.scopeTransportSupported && (!pairing.workspaceId || pairing.scope)) {
          <fieldset>
            <legend>Offer new scoped target (QR)</legend>
            <label
              >Connection name
              <input
                [value]="targetName()"
                (input)="updateTargetName($event)"
                maxlength="80"
            /></label>
            @for (project of choices(); track project.id) {
              <div>
                <label
                  ><input
                    type="checkbox"
                    [checked]="selectedIds().includes(project.id)"
                    (change)="toggleProject(project.id, $event)"
                  />
                  @if (projectIcon(project.id); as icon) {
                    @if (isMaterialIcon(icon)) {
                      <mat-icon
                        style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                        [style.color]="projectColor(project.id)"
                        >{{ icon }}</mat-icon
                      >
                    } @else {
                      <span style="margin: 0 4px;">{{ icon }}</span>
                    }
                  } @else {
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      [style.color]="projectColor(project.id)"
                      >folder</mat-icon
                    >
                  }
                  {{ project.title }}</label
                >
              </div>
            }
            @if (pluginChoices().length) {
              <p>{{ pluginScopeNotice }}</p>
              <p>Plugins to share</p>
              @for (pluginId of pluginChoices(); track pluginId) {
                <div>
                  <label
                    ><input
                      type="checkbox"
                      [checked]="selectedPluginIds().includes(pluginId)"
                      (change)="togglePlugin(pluginId, $event)"
                    />
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      >extension</mat-icon
                    >
                    {{ pluginDisplayName(pluginId) }}</label
                  >
                </div>
              }
            }
            <button
              mat-button
              [disabled]="busy() || !selectedIds().length || !targetName().trim()"
              (click)="offerProjects()"
            >
              Offer selected projects
            </button>
            @if (pairing.scopeOffer) {
              <button
                mat-button
                [disabled]="busy()"
                (click)="clearOffer()"
              >
                Cancel project offer
              </button>
              <p>Scan the QR code and confirm the project selection on Android.</p>
            }
          </fieldset>
        }
        <label>
          Windows network
          <select
            [disabled]="busy()"
            [value]="pairing.url"
            (change)="changeAdapter($event)"
          >
            @for (adapter of pairing.adapters ?? []; track adapter.address) {
              <option [value]="'https://' + adapter.address + ':2347/'">
                {{ adapter.name }} · {{ adapter.address }}
              </option>
            }
          </select>
        </label>
        <p>Open Wi-Fi Sync on Android and scan this code.</p>
        <p>
          On Windows, allow Metis Wi-Fi Host through Windows Firewall for your current
          trusted network if prompted.
        </p>
        <img
          [src]="pairing.qr"
          alt="Metis pairing QR code"
          style="display:block; width:min(420px, 100%); margin:auto; background:white"
        />
      }
      @if (phonePairing(); as pairing) {
        <fieldset style="margin-bottom: 12px;">
          <legend>
            {{
              pairing.scopeOffer
                ? 'Name PC & confirm offered projects'
                : pairing.scope
                  ? 'Name PC & confirm selective sync'
                  : 'Pair new PC'
            }}
          </legend>
          <p style="margin: 0 0 8px 0; font-size: 0.9em; opacity: 0.85;">
            Give this PC a local name (for example <strong>Home PC</strong> or
            <strong>Work PC</strong>). It is saved with this PC's stable ID.
          </p>
          <label
            >PC name
            <input
              [value]="targetName()"
              (input)="updateTargetName($event)"
              placeholder="e.g. Home PC or Work PC"
              maxlength="80"
          /></label>
          @if (!pairing.scopeOffer && !pairing.scope && !pairing.phoneSelectionOnly) {
            <div style="margin: 10px 0;">
              <div style="margin-bottom: 4px;">
                <label
                  ><input
                    type="radio"
                    name="metis-pair-mode"
                    value="full"
                    [checked]="pairMode() === 'full'"
                    (change)="setPairMode('full')"
                  />
                  <strong>Full sync</strong> (default — all projects &amp; supported
                  plugins)</label
                >
              </div>
              <div>
                <label
                  ><input
                    type="radio"
                    name="metis-pair-mode"
                    value="scoped"
                    [checked]="pairMode() === 'scoped'"
                    (change)="setPairMode('scoped')"
                  />
                  <strong>Selected projects &amp; plugins only</strong> (for a Work or
                  shared PC)</label
                >
              </div>
            </div>
          }
          @if (pairMode() === 'scoped' || pairing.scopeOffer || pairing.scope) {
            <p style="margin: 8px 0 4px 0;">Projects to sync</p>
            @for (project of choices(); track project.id) {
              <div>
                <label
                  ><input
                    type="checkbox"
                    [disabled]="!!pairing.scope && !pairing.scopeOffer"
                    [checked]="
                      pairing.scope && !pairing.scopeOffer
                        ? pairing.scope.projectIds.includes(project.id)
                        : selectedIds().includes(project.id)
                    "
                    (change)="toggleProject(project.id, $event)"
                  />
                  @if (projectIcon(project.id); as icon) {
                    @if (isMaterialIcon(icon)) {
                      <mat-icon
                        style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                        [style.color]="projectColor(project.id)"
                        >{{ icon }}</mat-icon
                      >
                    } @else {
                      <span style="margin: 0 4px;">{{ icon }}</span>
                    }
                  } @else {
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      [style.color]="projectColor(project.id)"
                      >folder</mat-icon
                    >
                  }
                  {{ project.title }}</label
                >
              </div>
            }
            @if (pluginChoices().length) {
              <p>{{ pluginScopeNotice }}</p>
              <p style="margin: 8px 0 4px 0;">Supported plugins to sync</p>
              @for (pluginId of pluginChoices(); track pluginId) {
                <div>
                  <label
                    ><input
                      type="checkbox"
                      [disabled]="!!pairing.scope && !pairing.scopeOffer"
                      [checked]="
                        pairing.scope && !pairing.scopeOffer
                          ? pairing.scope.pluginIds.includes(pluginId)
                          : selectedPluginIds().includes(pluginId)
                      "
                      (change)="togglePlugin(pluginId, $event)"
                    />
                    <mat-icon
                      style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                      >extension</mat-icon
                    >
                    {{ pluginDisplayName(pluginId) }}</label
                  >
                </div>
              }
            }
          }
          <div style="margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap;">
            <button
              mat-flat-button
              [disabled]="
                busy() ||
                !targetName().trim() ||
                ((pairMode() === 'scoped' || !!pairing.scopeOffer) &&
                  !pairing.scope &&
                  !selectedIds().length)
              "
              (click)="confirmUnifiedPairing()"
            >
              @if (
                pairMode() === 'full' &&
                !pairing.scopeOffer &&
                !pairing.scope &&
                !pairing.phoneSelectionOnly
              ) {
                Pair &amp; full sync
              } @else {
                Pair &amp; sync selected
              }
            </button>
            <button
              mat-button
              [disabled]="busy()"
              (click)="cancelPhonePairing()"
            >
              Cancel
            </button>
          </div>
        </fieldset>
      }
      @if (!desktop && scopedHosts().length) {
        <h3>Selected-project connections</h3>
        @for (connection of scopedHosts(); track connection.id) {
          <div
            style="border: 1px solid currentColor; border-radius: 6px; padding: 8px; margin-bottom: 8px;"
          >
            <p style="margin: 0 0 4px 0;">
              <strong>{{ connection.label }}</strong>
              @if (connection.scope; as cScope) {
                @if (defaultTargetId() === cScope.targetId) {
                  <span style="margin-left: 6px; font-size: 0.85em; opacity: 0.8;"
                    >(Default)</span
                  >
                }
                · rev {{ cScope.revision }} · {{ cScope.projectIds.length }} projects ·
                {{ cScope.pluginIds.length }} plugins
              }
            </p>
            @if (connection.scope; as cScope) {
              <p style="margin: 0 0 6px 0; opacity: 0.8;">
                {{ formatProjectList(cScope.projectIds) }}
              </p>
            }
            <button
              mat-button
              [disabled]="busy()"
              (click)="connectScopedSaved(connection.id)"
            >
              Sync
            </button>
            @if (connection.scope) {
              <button
                mat-button
                [disabled]="busy()"
                (click)="startEditPhoneTarget(connection)"
              >
                Edit scope
              </button>
            }
            <button
              mat-button
              [disabled]="busy()"
              (click)="renameConnection(connection)"
            >
              Rename
            </button>
            <button
              mat-button
              [disabled]="busy()"
              (click)="disconnectScopedConnection(connection.id)"
            >
              Remove
            </button>
          </div>
        }
        @if (editingPhoneHost(); as phoneHost) {
          @if (phoneHost.scope; as pScope) {
            <fieldset style="margin-bottom: 12px;">
              <legend>
                Edit "{{ phoneHost.label }}" (creates rev {{ pScope.revision + 1 }})
              </legend>
              <p style="margin: 4px 0;">Projects to sync</p>
              @for (project of projects(); track project.id) {
                <div>
                  <label
                    ><input
                      type="checkbox"
                      [checked]="editProjectIds().includes(project.id)"
                      (change)="toggleEditProject(project.id, $event)"
                    />
                    @if (project.icon && isMaterialIcon(project.icon)) {
                      <mat-icon
                        style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                        [style.color]="project.theme?.primary || null"
                        >{{ project.icon }}</mat-icon
                      >
                    } @else if (project.icon) {
                      <span style="margin: 0 4px;">{{ project.icon }}</span>
                    } @else {
                      <mat-icon
                        style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                        [style.color]="project.theme?.primary || null"
                        >folder</mat-icon
                      >
                    }
                    {{ project.title }}</label
                  >
                </div>
              }
              @if (pluginChoices().length) {
                <p>{{ pluginScopeNotice }}</p>
                <p style="margin: 8px 0 4px 0;">Plugins to sync</p>
                @for (pluginId of pluginChoices(); track pluginId) {
                  <div>
                    <label
                      ><input
                        type="checkbox"
                        [checked]="editPluginIds().includes(pluginId)"
                        (change)="toggleEditPlugin(pluginId, $event)"
                      />
                      <mat-icon
                        style="font-size: 18px; width: 18px; height: 18px; vertical-align: middle; margin: 0 4px;"
                        >extension</mat-icon
                      >
                      {{ pluginDisplayName(pluginId) }}</label
                    >
                  </div>
                }
              }
              @if (editPhoneDiff(); as diff) {
                <div style="margin: 8px 0; font-size: 0.9em;">
                  @if (diff.addedProjectIds.length) {
                    <p style="margin: 2px 0;">
                      + Added projects: {{ formatProjectList(diff.addedProjectIds) }}
                    </p>
                  }
                  @if (diff.removedProjectIds.length) {
                    <p style="margin: 2px 0;">
                      − Removed projects (target only):
                      {{ formatProjectList(diff.removedProjectIds) }}
                    </p>
                  }
                  @if (diff.addedPluginIds.length) {
                    <p style="margin: 2px 0;">
                      + Added plugins: {{ formatPluginList(diff.addedPluginIds) }}
                    </p>
                  }
                  @if (diff.removedPluginIds.length) {
                    <p style="margin: 2px 0;">
                      − Removed plugins (target only):
                      {{ formatPluginList(diff.removedPluginIds) }}
                    </p>
                  }
                </div>
              }
              <button
                mat-flat-button
                [disabled]="busy() || !editProjectIds().length"
                (click)="savePhoneTargetScope()"
              >
                Save scope (rev {{ pScope.revision + 1 }})
              </button>
              <button
                mat-button
                [disabled]="busy()"
                (click)="cancelEditPhoneTarget()"
              >
                Cancel
              </button>
            </fieldset>
          }
        }
      }
      @if (!desktop && workspaceHosts().length) {
        <h3>Full-sync PCs</h3>
        <p style="opacity: 0.8; margin-top: 0;">
          These PCs sync your complete profile (including changes from selective-sync
          PCs). To switch one to selective sync, tap Remove below, switch Windows to
          selective sync, then scan its new QR code.
        </p>
        @for (connection of workspaceHosts(); track connection.id) {
          <div
            style="border: 1px solid currentColor; border-radius: 6px; padding: 8px; margin-bottom: 8px;"
          >
            <p style="margin: 0 0 4px 0;">
              <strong>{{ connection.label }}</strong>
              @if (lastSyncKind() === 'full' && defaultFullHostId() === connection.id) {
                <span style="margin-left: 6px; font-size: 0.85em; opacity: 0.8;"
                  >(Default)</span
                >
              }
              · Full sync
            </p>
            <button
              mat-button
              [disabled]="busy()"
              (click)="connectSaved(connection.id)"
            >
              Sync
            </button>
            <button
              mat-button
              [disabled]="busy()"
              (click)="renameConnection(connection)"
            >
              Rename
            </button>
            <button
              mat-button
              [disabled]="busy()"
              (click)="disconnectConnection(connection.id)"
            >
              Remove
            </button>
          </div>
        }
      }
      @if (!desktop && (workspaceHosts().length || scopedHosts().length)) {
        <details>
          <summary>Connect using a Windows address</summary>
          @for (pc of workspaceHosts(); track pc.id) {
            <label
              >{{ pc.label }}
              <input
                #fullAddress
                [value]="pc.url ?? ''"
                placeholder="192.168.251.42"
              />
            </label>
            <button
              mat-button
              [disabled]="busy()"
              (click)="connectAtAddress(pc.id, fullAddress.value, false)"
            >
              Sync at this address
            </button>
          }
          @for (pc of scopedHosts(); track pc.id) {
            <label
              >{{ pc.label }}
              <input
                #scopedAddress
                [value]="pc.url ?? ''"
                placeholder="192.168.251.42"
              />
            </label>
            <button
              mat-button
              [disabled]="busy()"
              (click)="connectAtAddress(pc.id, scopedAddress.value, true)"
            >
              Sync at this address
            </button>
          }
        </details>
      }
      @if (availableProfiles().length && profileDevices().length) {
        <section
          style="border-top: 1px solid currentColor; padding-top: 10px; margin-top: 12px;"
        >
          <h3 style="margin: 0 0 4px 0;">Profiles to sync</h3>
          <p style="margin: 0 0 8px 0; font-size: 0.9em; opacity: 0.85;">
            Choose profiles for this device. Pair each profile separately.
          </p>
          <label>
            Device
            <select
              [value]="profileDeviceId()"
              [disabled]="busy() || savingProfiles()"
              (change)="selectProfileDevice($event)"
            >
              @for (device of profileDevices(); track device.id) {
                <option [value]="device.id">{{ device.label }}</option>
              }
            </select>
          </label>
          @for (profileName of availableProfiles(); track profileName) {
            <div
              style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px;"
            >
              <label
                ><input
                  type="checkbox"
                  [disabled]="busy() || savingProfiles()"
                  [checked]="syncEnabledProfiles().includes(profileName)"
                  (change)="toggleSyncProfile(profileName, $event)"
                />
                <strong>{{ profileName }}</strong>
                @if (profileName.toLowerCase() === activeProfile().toLowerCase()) {
                  <span style="margin-left: 6px; font-size: 0.85em; opacity: 0.8;"
                    >(Active)</span
                  >
                }
              </label>
              @if (profileName.toLowerCase() !== activeProfile().toLowerCase()) {
                <button
                  mat-button
                  [disabled]="busy() || !syncEnabledProfiles().includes(profileName)"
                  (click)="switchToProfile(profileName)"
                >
                  Switch to sync
                </button>
              }
            </div>
          }
        </section>
      }
      @if (status()) {
        <p
          role="status"
          class="metis-wifi-status-banner"
          style="white-space: pre-line"
          [attr.data-sync-state]="syncFeedbackState()"
        >
          {{ status() }}
        </p>
      }
      @if (pairingNotice()) {
        <p role="status">{{ pairingNotice() }}</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      @if (desktop) {
        @if (!host()) {
          <button
            mat-button
            [disabled]="busy()"
            (click)="openHost()"
          >
            Retry
          </button>
        }
        <button
          mat-flat-button
          [disabled]="busy() || !host()"
          (click)="syncDesktop()"
        >
          Sync now
        </button>
      } @else {
        <button
          mat-button
          [disabled]="busy()"
          (click)="openReliabilityCheck()"
        >
          Reliability
        </button>
        <button
          mat-button
          [disabled]="busy()"
          (click)="scan()"
        >
          Scan QR code
        </button>
        <button
          mat-flat-button
          [disabled]="busy()"
          (click)="reconnect()"
        >
          {{ selectedPcLabel() ? 'Sync ' + selectedPcLabel() : 'Find and sync' }}
        </button>
        @if (workspaceHosts().length + scopedHosts().length > 1) {
          <button
            mat-button
            [disabled]="busy()"
            (click)="reconnect(true)"
          >
            Sync all enabled PCs
          </button>
        }
      }
      <button
        mat-button
        mat-dialog-close
        [disabled]="busy()"
      >
        Close
      </button>
    </mat-dialog-actions>
  `,
})
export class MetisWifiDialogComponent extends MetisWifiSession implements OnInit {
  async ngOnInit(): Promise<void> {
    await this.loadProfiles();
    if (this.destroyRef.destroyed) return;
    if (this.desktop) {
      void this.openHost();
      timer(2000, 2000)
        .pipe(
          exhaustMap(() => this.checkDesktopPairing()),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe();
    } else {
      void this.initializePhone();
    }
  }

  private readonly hostElRef = inject(ElementRef<HTMLElement>);
  private syncFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  readonly syncFeedbackState = signal<SyncFeedbackState>('idle');

  private readonly _syncFeedbackEffect = effect(() => {
    const nextState = classifyWifiSyncStatus(this.busy(), this.status());
    this.syncFeedbackState.set(nextState);
    if (this.syncFeedbackTimer !== null) {
      clearTimeout(this.syncFeedbackTimer);
      this.syncFeedbackTimer = null;
    }
    if (nextState === 'success' || nextState === 'warning' || nextState === 'error') {
      const holdMs = SYNC_FEEDBACK_HOLD_MS[nextState];
      this.syncFeedbackTimer = setTimeout(() => {
        this.syncFeedbackState.set('idle');
        this.syncFeedbackTimer = null;
      }, holdMs);
    }
  });

  private readonly _applyPanelStateEffect = effect(() => {
    const state = this.syncFeedbackState();
    const hostEl = this.hostElRef.nativeElement;
    hostEl.setAttribute('data-sync-state', state);
    const panelEl = hostEl.closest('.cdk-overlay-pane.metis-wifi-dialog-panel');
    if (panelEl) {
      panelEl.setAttribute('data-sync-state', state);
    }
  });

  constructor() {
    super();
    document.body.classList.add('metis-wifi-dialog-open');
    this.destroyRef.onDestroy(() => {
      if (this.syncFeedbackTimer !== null) {
        clearTimeout(this.syncFeedbackTimer);
        this.syncFeedbackTimer = null;
      }
      document.body.classList.remove('metis-wifi-dialog-open');
    });
  }
}

export const openMetisWifiDialog = (dialog: MatDialog, manualOnly = false): void => {
  dialog.open(MetisWifiDialogComponent, {
    data: { manualOnly },
    panelClass: 'metis-wifi-dialog-panel',
    ...(IS_ANDROID_NATIVE && {
      autoFocus: false,
      restoreFocus: false,
      scrollStrategy: new NoopScrollStrategy(),
    }),
  });
};
