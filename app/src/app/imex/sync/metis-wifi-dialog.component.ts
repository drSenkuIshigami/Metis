import { Component, inject, OnInit, signal } from '@angular/core';
import { MatDialogModule } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { registerPlugin } from '@capacitor/core';
import { filter, firstValueFrom, timeout } from 'rxjs';
import { clearSessionKeyCache } from '@sp/sync-core';
import type {
  MetisWifiHost,
  MetisWifiPairing,
} from '../../../../electron/shared-with-frontend/metis-wifi-sync.model';
import { GlobalConfigService } from '../../features/config/global-config.service';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId } from '../../op-log/sync-exports';
import { SyncWrapperService } from './sync-wrapper.service';
import { IS_ELECTRON } from '../../app.constants';
import { androidInterface } from '../../features/android/android-interface';

const wifi = registerPlugin<{
  scan(): Promise<{ text?: string }>;
  redeem(options: { code: string }): Promise<MetisWifiPairing>;
  pair(options: { url: string; ca: string; id: string }): Promise<void>;
  discover(): Promise<{ url?: string }>;
  listWorkspaceHosts(): Promise<{
    supported: boolean;
    hosts: { id: string; label: string }[];
  }>;
  connectWorkspaceHost(options: { host: MetisWifiPairing }): Promise<MetisWifiPairing>;
  reconnectWorkspaceHost(options: { id: string }): Promise<MetisWifiPairing>;
  renameWorkspaceHost(options: { id: string; label: string }): Promise<void>;
  disconnectWorkspaceHost(options: { id: string }): Promise<void>;
}>('MetisWifi');

const PAIR_ID = 'metis-wifi-paired-id';
const PAIR_URL = 'metis-wifi-paired-url';
const PAIR_WORKSPACE = 'metis-wifi-workspace-id';

@Component({
  selector: 'metis-wifi-dialog',
  imports: [MatDialogModule, MatButtonModule],
  template: `
    <h2 mat-dialog-title>Wi-Fi Sync</h2>
    <mat-dialog-content>
      @if (host(); as pairing) {
        <p>Active profile: {{ pairing.profile || 'Default' }}</p>
        @if (pairing.workspaceId) {
          <p>Keep the phone connected to access this profile's shared workspace.</p>
        }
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
      @if (!desktop && workspaceHosts().length) {
        <h3>Paired PCs</h3>
        @for (connection of workspaceHosts(); track connection.id) {
          <div>
            <button
              mat-button
              [disabled]="busy()"
              (click)="connectSaved(connection.id)"
            >
              {{ connection.label }}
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
      @if (status()) {
        <p role="status">{{ status() }}</p>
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
          (click)="scan()"
        >
          Scan QR code
        </button>
        <button
          mat-flat-button
          [disabled]="busy()"
          (click)="reconnect()"
        >
          Find and sync
        </button>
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
export class MetisWifiDialogComponent implements OnInit {
  private readonly manager = inject(SyncProviderManager);
  private readonly config = inject(GlobalConfigService);
  private readonly syncWrapper = inject(SyncWrapperService);
  readonly desktop = IS_ELECTRON;
  readonly host = signal<MetisWifiHost | null>(null);
  readonly busy = signal(false);
  readonly status = signal('');
  readonly workspaceHosts = signal<{ id: string; label: string }[]>([]);
  readonly workspaceSupported = signal(false);

  ngOnInit(): void {
    if (this.desktop) {
      void this.openHost();
    } else {
      void this.initializePhone();
    }
  }

  private async initializePhone(): Promise<void> {
    await this.refreshConnections();
    if (localStorage.getItem(PAIR_ID) || this.workspaceHosts().length)
      await this.reconnect();
    else this.status.set('Scan the QR code displayed on Windows.');
  }

  private async refreshConnections(): Promise<void> {
    try {
      const result = await wifi.listWorkspaceHosts();
      this.workspaceSupported.set(result.supported);
      this.workspaceHosts.set(result.hosts);
    } catch {
      this.workspaceHosts.set([]);
    }
  }

  async renameConnection(connection: { id: string; label: string }): Promise<void> {
    const label = window.prompt('Name this PC', connection.label)?.trim();
    if (!label) return;
    try {
      await wifi.renameWorkspaceHost({ id: connection.id, label });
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

  async openHost(): Promise<void> {
    this.busy.set(true);
    this.status.set('Starting the Wi-Fi host…');
    try {
      const host = await window.ea.startMetisWifiHost();
      this.host.set(host);
      this.status.set('');
      if (localStorage.getItem(PAIR_ID) === host.id && (await this.isCurrentPairing())) {
        await this.configureAndSync(host);
      }
    } catch {
      this.status.set(
        'Could not start the bundled Wi-Fi host. Check your network connection and Windows Firewall, then retry.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async syncDesktop(): Promise<void> {
    if (!this.host()) return;
    this.busy.set(true);
    try {
      const host = await window.ea.startMetisWifiHost();
      this.host.set(host);
      await this.configureAndSync(host);
    } catch {
      this.status.set('Sync could not start. Check the existing sync status and retry.');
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
      if (!(await this.confirmPairing(pairing.id))) return;
      if (pairing.scope && pairing.scopeReady !== true) {
        this.status.set('This selective sync target is not ready.');
        return;
      }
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
    } catch {
      this.status.set(
        'Pairing failed. Open Wi-Fi Sync on Windows, allow the host through Windows Firewall on your trusted network, and scan its current code.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async reconnect(): Promise<void> {
    this.busy.set(true);
    this.status.set('Finding your Windows device…');
    try {
      const saved = this.workspaceHosts();
      if (saved.length) {
        const previous = localStorage.getItem(PAIR_ID);
        const ordered = [...saved].sort(
          (a, b) => Number(b.id === previous) - Number(a.id === previous),
        );
        for (const connection of ordered) {
          let pairing: MetisWifiPairing;
          try {
            pairing = await wifi.reconnectWorkspaceHost({ id: connection.id });
          } catch {
            continue;
          }
          await this.configureAndSync(pairing, true);
          return;
        }
        this.status.set(
          'No paired PC was found. Open Wi-Fi Sync on a PC connected to this network.',
        );
        return;
      }
      const pairingId = localStorage.getItem(PAIR_ID);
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

  async connectSaved(id: string): Promise<void> {
    this.busy.set(true);
    this.status.set('Connecting to the selected PC…');
    try {
      const pairing = await wifi.reconnectWorkspaceHost({ id });
      await this.configureAndSync(pairing, true);
    } catch {
      this.status.set('Unable to connect. Open Wi-Fi Sync on the selected PC and retry.');
    } finally {
      this.busy.set(false);
    }
  }

  private async configureAndSync(
    pairing: Pick<
      MetisWifiPairing,
      'id' | 'url' | 'userName' | 'password' | 'encryptKey' | 'workspaceId' | 'scope' | 'scopeReady'
    >,
    confirmed = false,
  ): Promise<void> {
    if (pairing.scope && pairing.scopeReady !== true) {
      this.status.set('This selective sync target is not ready.');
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
    await this.syncWrapper.sync(true);
    this.status.set('Sync requested. Check the sync status in the main app.');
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
