import {
  CaptureProtectionStatus,
  getCaptureProtection,
  setCaptureProtection,
} from '../../../core/local-security/local-capture-protection';
import {
  isNativeNetworkPolicySupported,
  localNetworkOnly,
  setLocalNetworkPolicy,
} from '../../../core/local-security/local-network-policy';
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButton } from '@angular/material/button';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatInput } from '@angular/material/input';
import { MatCheckbox, MatCheckboxChange } from '@angular/material/checkbox';
import { MatSelect } from '@angular/material/select';
import { MatOption } from '@angular/material/core';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { TaskService } from '../../../features/tasks/task.service';
import { IS_ANDROID_WEB_VIEW } from '../../../util/is-android-web-view';
import {
  notificationPrivacy,
  setNotificationPrivacy,
} from '../../../core/local-security/notification-privacy';
import { androidInterface } from '../../../features/android/android-interface';
import { HydrationStateService } from '../../../op-log/apply/hydration-state.service';
import {
  changeLocalCredential,
  configureLocalSecurity,
  disableLocalSecurity,
  LocalCredentialKind,
  localBiometricAvailable,
  localSecurityConfig,
  lockLocalApp,
  requestLocalEncryption,
  setLocalBiometric,
  updateLocalLockPreferences,
} from '../../../core/local-security/local-security';

@Component({
  selector: 'metis-local-security-settings',
  imports: [
    FormsModule,
    MatButton,
    MatFormField,
    MatLabel,
    MatInput,
    MatCheckbox,
    MatSelect,
    MatOption,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './local-security-settings.component.html',
  styleUrl: './local-security-settings.component.scss',
})
export class LocalSecuritySettingsComponent implements OnInit {
  private readonly flush = inject(OperationWriteFlushService);
  private readonly tasks = inject(TaskService);
  private readonly hydration = inject(HydrationStateService);
  readonly config = localSecurityConfig;
  readonly notificationPrivacy = notificationPrivacy;
  readonly setNotificationPrivacy = setNotificationPrivacy;
  readonly profiles = signal<{
    supported: boolean;
    active: string;
    profiles: string[];
  } | null>(null);
  profileName = '';
  readonly isAndroid = IS_ANDROID_WEB_VIEW;
  readonly localNetworkOnly = localNetworkOnly;
  readonly networkPolicySupported = isNativeNetworkPolicySupported();
  readonly networkBusy = signal(false);
  readonly networkStatus = signal('');
  readonly captureProtection = signal<CaptureProtectionStatus | null>(null);
  readonly captureBusy = signal(false);
  readonly captureStatus = signal('');
  readonly busy = signal(false);
  readonly status = signal('');
  readonly biometricAvailable = signal(false);
  readonly intervals = [0, 1, 5, 15, 30, 60];
  kind: LocalCredentialKind = 'password';
  password = '';
  confirmPassword = '';
  currentPassword = '';
  lockOnStartup = true;
  idleMinutes = 5;
  encrypt = false;
  showChange = false;

  async switchProfile(name: string): Promise<void> {
    if (!name.trim() || this.busy() || name === this.profiles()?.active) return;
    if (this.hydration.isInSyncWindow() || this.tasks.currentTaskId()) {
      this.status.set('Finish sync and pause time tracking before switching profiles.');
      return;
    }
    if (
      IS_ANDROID_WEB_VIEW &&
      !window.confirm('Metis will close. Reopen it to use the selected profile.')
    )
      return;
    await this.run(async () => {
      await this.persistPendingData();
      if (this.hydration.isInSyncWindow() || this.tasks.currentTaskId()) {
        throw new Error('Finish sync and pause time tracking before switching profiles.');
      }
      if (window.ea) {
        await window.ea.switchMetisProfile(name.trim());
      } else if (IS_ANDROID_WEB_VIEW && androidInterface.switchMetisProfile) {
        const error = androidInterface.switchMetisProfile(name.trim());
        if (error) throw new Error(error);
      }
    }, 'Switching profile…');
  }

  async removeProfile(name: string): Promise<void> {
    const profiles = this.profiles();
    if (
      !profiles?.profiles.includes(name) ||
      name === profiles.active ||
      name.toLowerCase() === 'default' ||
      this.busy()
    )
      return;
    if (this.hydration.isInSyncWindow()) {
      this.status.set('Finish sync before removing a profile.');
      return;
    }
    if (
      IS_ANDROID_WEB_VIEW &&
      !window.confirm(
        `Remove “${name}” from this device? This permanently deletes its local tasks, settings and Wi-Fi pairings. Other devices keep their copies.`,
      )
    )
      return;
    this.busy.set(true);
    try {
      if (window.ea) {
        if (!(await window.ea.removeMetisProfile(name))) return;
        this.profiles.set(await window.ea.getMetisProfiles());
      } else if (
        IS_ANDROID_WEB_VIEW &&
        androidInterface.removeMetisProfile &&
        androidInterface.getMetisProfiles
      ) {
        const error = androidInterface.removeMetisProfile(name);
        if (error) throw new Error(error);
        this.profiles.set(JSON.parse(androidInterface.getMetisProfiles()));
      } else {
        throw new Error('Profile removal is unavailable on this device.');
      }
      this.status.set(`Removed “${name}” from this device.`);
    } catch (error) {
      this.status.set(
        error instanceof Error ? error.message : 'Unable to remove the profile.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  ngOnInit(): void {
    if (IS_ANDROID_WEB_VIEW && androidInterface.getMetisProfiles) {
      try {
        this.profiles.set(JSON.parse(androidInterface.getMetisProfiles()));
      } catch {
        this.status.set('Unable to read local profiles.');
      }
    }
    void window.ea
      ?.getMetisProfiles?.()
      .then((profiles) => this.profiles.set(profiles))
      .catch(() => this.status.set('Unable to read local profiles.'));

    void getCaptureProtection()
      .then((state) => this.captureProtection.set(state))
      .catch(() => this.captureStatus.set('Unable to read screen capture protection.'));
    const config = this.config();
    if (config) {
      this.kind = config.kind;
      this.lockOnStartup = config.lockOnStartup;
      this.idleMinutes = config.idleMinutes;
    }
    void localBiometricAvailable().then((available) =>
      this.biometricAvailable.set(available),
    );
  }

  private async persistPendingData(): Promise<void> {
    this.tasks.flushAccumulatedTimeSpent();
    await this.flush.flushPendingWrites();
  }

  private async run(action: () => Promise<void>, message: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.status.set('');
    try {
      await action();
      this.status.set(message);
      this.password = this.confirmPassword = this.currentPassword = '';
    } catch (error) {
      this.status.set(
        error instanceof Error ? error.message : 'Unable to update local protection.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async changeNetworkPolicy(restricted: boolean): Promise<void> {
    if (this.networkBusy()) return;
    this.networkBusy.set(true);
    this.networkStatus.set('');
    try {
      await this.persistPendingData();
      const previous = this.localNetworkOnly();
      const active = await setLocalNetworkPolicy(restricted);
      this.networkStatus.set(
        active ? 'Local network only is enabled.' : 'Internet access is enabled.',
      );
      // Restart the renderer to close old plugin contexts and network requests.
      // Android recreates its activity inside the native policy plugin.
      if (window.ea && active !== previous) {
        window.ea.relaunch();
        window.ea.shutdownNow();
      }
    } catch (error) {
      this.networkStatus.set(
        error instanceof Error ? error.message : 'Unable to update network access.',
      );
    } finally {
      this.networkBusy.set(false);
    }
  }

  async changeCaptureProtection(event: MatCheckboxChange): Promise<void> {
    const previous = this.captureProtection();
    if (!previous?.supported || this.captureBusy()) return;
    const requested = event.checked;
    event.source.checked = previous.enabled;
    this.captureBusy.set(true);
    this.captureStatus.set('');
    try {
      const state = await setCaptureProtection(requested);
      this.captureProtection.set(state);
      event.source.checked = state.enabled;
    } catch (error) {
      this.captureStatus.set(
        error instanceof Error
          ? error.message
          : 'Unable to change screen capture protection.',
      );
    } finally {
      this.captureBusy.set(false);
    }
  }

  setCredentialKind(kind: LocalCredentialKind): void {
    this.kind = kind;
    if (kind === 'pin') this.encrypt = false;
  }

  setEncryptionPreference(encrypt: boolean): void {
    this.encrypt = encrypt;
    if (encrypt) this.lockOnStartup = true;
  }

  async enable(): Promise<void> {
    await this.run(async () => {
      if (this.password !== this.confirmPassword)
        throw new Error('Passwords or PINs do not match.');
      if (this.encrypt) await this.persistPendingData();
      await configureLocalSecurity(
        this.password,
        this.kind,
        this.lockOnStartup,
        this.idleMinutes,
        this.encrypt,
      );
      if (this.encrypt) window.location.reload();
    }, 'Local protection enabled.');
  }

  async savePreferences(): Promise<void> {
    await this.run(
      () =>
        updateLocalLockPreferences(
          this.currentPassword,
          this.lockOnStartup,
          this.idleMinutes,
        ),
      'Lock preferences saved.',
    );
  }

  async changeCredential(): Promise<void> {
    await this.run(async () => {
      if (this.password !== this.confirmPassword)
        throw new Error('Passwords or PINs do not match.');
      await changeLocalCredential(this.currentPassword, this.password, this.kind);
      this.showChange = false;
    }, 'Your local credential was changed.');
  }

  async toggleBiometric(): Promise<void> {
    await this.run(
      () => setLocalBiometric(this.currentPassword, !this.config()?.biometric),
      'Biometric preference updated.',
    );
  }

  async toggleEncryption(): Promise<void> {
    await this.run(async () => {
      await this.persistPendingData();
      await requestLocalEncryption(
        this.currentPassword,
        this.config()?.encryption === 'off',
      );
      window.location.reload();
    }, 'Restarting to update encryption.');
  }

  async disable(): Promise<void> {
    await this.run(async () => {
      await this.persistPendingData();
      if (await disableLocalSecurity(this.currentPassword)) window.location.reload();
      this.showChange = false;
    }, 'Local protection disabled.');
  }

  lockNow(): void {
    void lockLocalApp();
  }
}
