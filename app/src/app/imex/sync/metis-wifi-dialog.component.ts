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
}>('MetisWifi');

const PAIR_ID = 'metis-wifi-paired-id';
const PAIR_URL = 'metis-wifi-paired-url';

@Component({
  selector: 'metis-wifi-dialog',
  imports: [MatDialogModule, MatButtonModule],
  template: `
    <h2 mat-dialog-title>Wi-Fi Sync</h2>
    <mat-dialog-content>
      @if (host(); as pairing) {
        <p>Active profile: {{ pairing.profile || 'Default' }}</p>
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

  ngOnInit(): void {
    if (this.desktop) {
      void this.openHost();
    } else if (localStorage.getItem(PAIR_ID)) {
      void this.reconnect();
    } else {
      this.status.set('Scan the QR code displayed on Windows.');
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
    const host = this.host();
    if (!host) return;
    this.busy.set(true);
    try {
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
      await wifi.pair({ url: pairing.url, ca: pairing.ca, id: pairing.id });
      await this.configureAndSync(pairing, true);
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

  private async configureAndSync(
    pairing: Pick<
      MetisWifiPairing,
      'id' | 'url' | 'userName' | 'password' | 'encryptKey'
    >,
    confirmed = false,
  ): Promise<void> {
    const current = this.config.sync();
    if (!confirmed && !(await this.confirmPairing(pairing.id))) return;
    await this.manager.setProviderConfig(SyncProviderId.WebDAV, {
      baseUrl: pairing.url,
      userName: pairing.userName,
      password: pairing.password,
      syncFolderPath: '/super-productivity',
      encryptKey: pairing.encryptKey,
      isEncryptionEnabled: true,
    });
    clearSessionKeyCache();
    this.config.updateSection('sync', {
      isEnabled: true,
      syncProvider: SyncProviderId.WebDAV,
      isEncryptionEnabled: true,
      isManualSyncOnly: true,
      syncInterval: current?.syncInterval ?? 300000,
    });
    localStorage.setItem(PAIR_ID, pairing.id);
    localStorage.setItem(PAIR_URL, pairing.url);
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
