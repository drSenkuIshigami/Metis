import { signal } from '@angular/core';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { gcm } from '@noble/ciphers/aes.js';
import { deriveKeyFromPassword } from '@sp/sync-core';
import { IDBPDatabase, openDB } from 'idb';
import {
  hasEncryptedLocalDatabase,
  migrateLocalDatabase,
} from './local-database-migration';
import { setLocalDatabaseKey } from './local-record-encryption';
import { updateNotificationLock } from './notification-privacy';

export type LocalCredentialKind = 'password' | 'pin';
export type LocalEncryptionMode = 'off' | 'on' | 'encrypting' | 'decrypting' | 'remove';

export interface LocalSecurityConfig {
  version: 1;
  kind: LocalCredentialKind;
  salt: Uint8Array;
  wrappedKey: { iv: Uint8Array; ciphertext: Uint8Array };
  keyCheck: { iv: Uint8Array; ciphertext: Uint8Array };
  lockOnStartup: boolean;
  idleMinutes: number;
  biometric: boolean;
  encryption: LocalEncryptionMode;
}

const biometric = registerPlugin<{
  available(): Promise<{ available: boolean }>;
  enroll(options: { key: string }): Promise<void>;
  unlock(): Promise<{ key: string }>;
  clear(): Promise<void>;
}>('MetisLocalBiometric');
const android = Capacitor.getPlatform() === 'android';
const androidInterface = (
  window as unknown as {
    SUPAndroid?: {
      setWidgetPrivacyProtected?(enabled: boolean): boolean;
      getMetisProfiles?(): string;
      switchMetisProfile?(name: string): string | null;
    };
  }
).SUPAndroid;
const DB = 'METIS_LOCAL_SECURITY';
const STORE = 'settings';
const KEY = 'current';
const encoder = new TextEncoder();
const KEY_CHECK = encoder.encode('Metis local security key v1');
const WRAP_CONTEXT = encoder.encode('Metis local credential v1');
const CHECK_CONTEXT = encoder.encode('Metis local key check v1');
const configState = signal<LocalSecurityConfig | null>(null);
export const localSecurityConfig = configState.asReadonly();
const lockedState = signal(false);
export const isLocalAppLocked = lockedState.asReadonly();
let activeLock: Promise<void> | undefined;
let lastActivity = Date.now();
let monitoring = false;

const getSettingsDb = (): Promise<IDBPDatabase> =>
  openDB(DB, 1, {
    upgrade: (db) => db.createObjectStore(STORE),
  });

const readConfig = async (): Promise<LocalSecurityConfig | null> => {
  const db = await getSettingsDb();
  try {
    return (await db.get(STORE, KEY)) ?? null;
  } finally {
    db.close();
  }
};

const setWidgetPrivacy = (enabled: boolean): void => {
  if (android && androidInterface?.setWidgetPrivacyProtected?.(enabled) === false) {
    throw new Error('Unable to update Android widget privacy.');
  }
};

const writeConfig = async (config: LocalSecurityConfig | null): Promise<void> => {
  if (config) setWidgetPrivacy(true);
  const db = await getSettingsDb();
  try {
    if (config) await db.put(STORE, config, KEY);
    else await db.delete(STORE, KEY);
  } finally {
    db.close();
  }
  configState.set(config);
  if (!config) {
    setWidgetPrivacy(false);
    updateNotificationLock(false);
  }
};

const seal = (
  key: Uint8Array,
  bytes: Uint8Array,
  context: Uint8Array,
): LocalSecurityConfig['wrappedKey'] => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ciphertext: gcm(key, iv, context).encrypt(bytes) };
};

const open = (
  key: Uint8Array,
  box: LocalSecurityConfig['wrappedKey'],
  context: Uint8Array,
): Uint8Array => gcm(key, box.iv, context).decrypt(box.ciphertext);

const setSessionKey = (key: Uint8Array | undefined, encrypted: boolean): void => {
  setLocalDatabaseKey(encrypted ? key : undefined);
};

export const validateLocalCredential = (
  value: string,
  kind: LocalCredentialKind,
  encrypted: boolean,
): string | null => {
  if (value.length > 256) return 'Use 256 characters or fewer.';
  if (kind === 'pin') {
    if (encrypted)
      return 'Use a password of at least 12 characters to encrypt the database.';
    if (!/^\d{6,12}$/.test(value)) return 'Enter a PIN containing 6–12 digits.';
  } else if (value.length < (encrypted ? 12 : 8)) {
    return encrypted
      ? 'Use a password of at least 12 characters.'
      : 'Use a password of at least 8 characters.';
  }
  return null;
};

const verifyKey = (config: LocalSecurityConfig, key: Uint8Array): void => {
  const check = open(key, config.keyCheck, CHECK_CONTEXT);
  if (
    check.length !== KEY_CHECK.length ||
    check.some((byte, index) => byte !== KEY_CHECK[index])
  ) {
    throw new Error('The local security key is invalid.');
  }
};

const unlockPassword = async (
  config: LocalSecurityConfig,
  password: string,
): Promise<Uint8Array> => {
  const derived = await deriveKeyFromPassword(password, config.salt);
  try {
    const key = open(derived.keyBytes, config.wrappedKey, WRAP_CONTEXT);
    verifyKey(config, key);
    return key;
  } catch {
    throw new Error('Incorrect password or PIN.');
  } finally {
    derived.keyBytes.fill(0);
  }
};

const wrapCredential = async (
  password: string,
  key: Uint8Array,
): Promise<Pick<LocalSecurityConfig, 'salt' | 'wrappedKey'>> => {
  const derived = await deriveKeyFromPassword(password);
  try {
    return { salt: derived.salt, wrappedKey: seal(derived.keyBytes, key, WRAP_CONTEXT) };
  } finally {
    derived.keyBytes.fill(0);
  }
};

export const configureLocalSecurity = async (
  password: string,
  kind: LocalCredentialKind,
  lockOnStartup: boolean,
  idleMinutes: number,
  encrypt: boolean,
): Promise<void> => {
  if (configState()) throw new Error('Local protection is already enabled.');
  const error = validateLocalCredential(password, kind, encrypt);
  if (error) throw new Error(error);
  const key = crypto.getRandomValues(new Uint8Array(32));
  try {
    const wrapped = await wrapCredential(password, key);
    await writeConfig({
      version: 1,
      kind,
      ...wrapped,
      keyCheck: seal(key, KEY_CHECK, CHECK_CONTEXT),
      lockOnStartup: encrypt || lockOnStartup,
      idleMinutes,
      biometric: false,
      encryption: encrypt ? 'encrypting' : 'off',
    });
    setSessionKey(key, false);
  } finally {
    key.fill(0);
  }
};

export const changeLocalCredential = async (
  current: string,
  next: string,
  kind: LocalCredentialKind,
): Promise<void> => {
  const config = configState();
  if (!config) throw new Error('Local protection is disabled.');
  const key = await unlockPassword(config, current);
  try {
    const error = validateLocalCredential(next, kind, config.encryption !== 'off');
    if (error) throw new Error(error);
    const wrapped = await wrapCredential(next, key);
    await writeConfig({ ...config, ...wrapped, kind });
  } finally {
    key.fill(0);
  }
};

export const updateLocalLockPreferences = async (
  password: string,
  lockOnStartup: boolean,
  idleMinutes: number,
): Promise<void> => {
  const config = configState();
  if (!config) return;
  const key = await unlockPassword(config, password);
  key.fill(0);
  await writeConfig({
    ...config,
    lockOnStartup: config.encryption !== 'off' || lockOnStartup,
    idleMinutes,
  });
  lastActivity = Date.now();
};

export const requestLocalEncryption = async (
  password: string,
  enable: boolean,
): Promise<void> => {
  const config = configState();
  if (!config) throw new Error('Enable local protection first.');
  const key = await unlockPassword(config, password);
  try {
    if (enable) {
      const error = validateLocalCredential(password, config.kind, true);
      if (error) throw new Error(error);
    }
    await writeConfig({
      ...config,
      encryption: enable ? 'encrypting' : 'decrypting',
      lockOnStartup: true,
    });
  } finally {
    key.fill(0);
  }
};

export const disableLocalSecurity = async (password: string): Promise<boolean> => {
  const config = configState();
  if (!config) return false;
  const key = await unlockPassword(config, password);
  key.fill(0);
  if (config.encryption !== 'off') {
    await writeConfig({ ...config, encryption: 'remove' });
    return true;
  }
  if (android && config.biometric) await biometric.clear();
  await writeConfig(null);
  setSessionKey(undefined, false);
  return false;
};

export const localBiometricAvailable = async (): Promise<boolean> =>
  android && (await biometric.available().catch(() => ({ available: false }))).available;

export const setLocalBiometric = async (
  password: string,
  enabled: boolean,
): Promise<void> => {
  const config = configState();
  if (!config || !android)
    throw new Error('Biometric unlock is not available on this device.');
  const key = await unlockPassword(config, password);
  try {
    if (enabled) await biometric.enroll({ key: btoa(String.fromCharCode(...key)) });
    else await biometric.clear();
    await writeConfig({ ...config, biometric: enabled });
  } finally {
    key.fill(0);
  }
};

const finishUnlock = async (
  config: LocalSecurityConfig,
  key: Uint8Array,
  startup: boolean,
): Promise<void> => {
  verifyKey(config, key);
  if (startup && ['encrypting', 'decrypting', 'remove'].includes(config.encryption)) {
    setSessionKey(key, true);
    try {
      await migrateLocalDatabase(config.encryption === 'encrypting');
    } catch {
      // Roll back a failed migration before any app services open the database.
      // A pending configuration is retained if even rollback cannot complete.
      const previousEncryption = config.encryption !== 'encrypting';
      try {
        await migrateLocalDatabase(previousEncryption);
        await writeConfig({ ...config, encryption: previousEncryption ? 'on' : 'off' });
        setSessionKey(key, previousEncryption);
      } catch {
        throw new Error(
          'Local database migration was interrupted. Your data has been retained. Retry unlocking.',
        );
      }
      throw new Error(
        'Database protection could not be changed. Previous protection was restored. Unlock again to continue.',
      );
    }
    if (config.encryption === 'remove') {
      if (android && config.biometric) await biometric.clear().catch(() => undefined);
      await writeConfig(null);
      setSessionKey(undefined, false);
    } else {
      const encryption = config.encryption === 'encrypting' ? 'on' : 'off';
      await writeConfig({ ...config, encryption });
      setSessionKey(key, encryption === 'on');
    }
  } else {
    setSessionKey(key, config.encryption !== 'off');
  }
};

// This screen is available before Angular boots, so encrypted records cannot
// be read and protected task titles cannot render before authentication.
const showLockScreen = (config: LocalSecurityConfig, startup: boolean): Promise<void> =>
  new Promise((resolve) => {
    lockedState.set(true);
    updateNotificationLock(true);
    void window.ea?.setMetisLocalSecurityLocked?.(true).catch(() => undefined);
    const screen = document.createElement('div');
    screen.className = 'metis-lock-screen';
    screen.setAttribute('role', 'dialog');
    screen.setAttribute('aria-modal', 'true');
    screen.setAttribute('aria-label', 'Unlock Metis');
    screen.innerHTML = `<form class="metis-lock-card">
      <div class="metis-lock-mark" aria-hidden="true">●</div>
      <h1>Metis is locked</h1>
      <p>Your tasks and notes are protected on this device.</p>
      <label for="metis-unlock-input">Password or PIN</label>
      <input id="metis-unlock-input" type="password" autocomplete="current-password" required maxlength="256"/>
      <button type="submit">Unlock</button>
      <button type="button" class="metis-lock-biometric" hidden>Unlock with biometrics</button>
      <p role="status" class="metis-lock-status"></p>
    </form>`;
    const form = screen.querySelector('form')!;
    const input = screen.querySelector('input')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const bio = screen.querySelector<HTMLButtonElement>('.metis-lock-biometric')!;
    const status = screen.querySelector<HTMLElement>('.metis-lock-status')!;
    if (startup) {
      const loadProfiles = async (): Promise<void> => {
        const profiles = window.ea?.getMetisProfiles
          ? await window.ea.getMetisProfiles()
          : android && androidInterface?.getMetisProfiles
            ? (JSON.parse(androidInterface.getMetisProfiles()) as {
                supported: boolean;
                active: string;
                profiles: string[];
              })
            : null;
        if (!profiles?.supported || profiles.profiles.length < 2 || !screen.isConnected)
          return;
        const label = document.createElement('label');
        label.textContent = 'Profile';
        const select = document.createElement('select');
        for (const name of profiles.profiles) {
          const option = document.createElement('option');
          option.value = name;
          option.textContent = name;
          select.append(option);
        }
        select.value = profiles.active;
        label.append(select);
        const switchButton = document.createElement('button');
        switchButton.type = 'button';
        switchButton.textContent = 'Switch profile';
        switchButton.onclick = async () => {
          if (select.value === profiles.active || busy) return;
          if (
            android &&
            !window.confirm('Metis will close. Reopen it to use the selected profile.')
          )
            return;
          busy = true;
          try {
            if (window.ea) await window.ea.switchMetisProfile(select.value);
            else {
              const error = androidInterface?.switchMetisProfile?.(select.value);
              if (error) throw new Error(error);
            }
          } catch (error) {
            status.textContent =
              error instanceof Error ? error.message : 'Unable to switch profiles.';
            busy = false;
          }
        };
        form.append(label, switchButton);
      };
      // The screen is appended below, before the async request resolves.
      void Promise.resolve()
        .then(loadProfiles)
        .catch(() => undefined);
    }
    if (config.kind === 'pin') input.inputMode = 'numeric';
    const background = Array.from(
      document.querySelectorAll<HTMLElement>('app-root, .cdk-overlay-container'),
    );
    const previousInert = background.map((element) => element.inert);
    background.forEach((element) => {
      element.inert = true;
    });
    document.body.append(screen);
    bio.hidden = !android || !config.biometric;
    let busy = false;
    let automaticBiometricAttempted = false;
    const promptOnResume = (): void => {
      if (
        document.visibilityState === 'visible' &&
        !bio.hidden &&
        !automaticBiometricAttempted &&
        !busy
      ) {
        automaticBiometricAttempted = true;
        void unlock(true);
      }
    };
    const unlock = async (useBiometric: boolean): Promise<void> => {
      if (busy) return;
      busy = true;
      input.disabled = submit.disabled = bio.disabled = true;
      status.textContent = 'Unlocking…';
      let key: Uint8Array | undefined;
      try {
        if (useBiometric) {
          const result = await biometric.unlock();
          key = Uint8Array.from(atob(result.key), (character) => character.charCodeAt(0));
        } else {
          key = await unlockPassword(config, input.value);
        }
        input.value = '';
        if (
          startup &&
          ['encrypting', 'decrypting', 'remove'].includes(config.encryption)
        ) {
          status.textContent = 'Updating local database protection…';
        }
        await finishUnlock(config, key, startup);
        document.removeEventListener('visibilitychange', promptOnResume);
        screen.remove();
        background.forEach((element, index) => {
          element.inert = previousInert[index];
        });
        lockedState.set(false);
        updateNotificationLock(false);
        void window.ea?.setMetisLocalSecurityLocked?.(false).catch(() => undefined);
        lastActivity = Date.now();
        resolve();
      } catch (error) {
        config = configState() ?? config;
        status.textContent =
          error instanceof Error
            ? error.message
            : 'Unlock failed. Try your password or PIN.';
        input.value = '';
        busy = false;
        input.disabled = submit.disabled = bio.disabled = false;
        input.focus();
      } finally {
        key?.fill(0);
      }
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void unlock(false);
    });
    bio.addEventListener('click', () => {
      automaticBiometricAttempted = true;
      void unlock(true);
    });
    screen.addEventListener('keydown', (event) => event.stopPropagation());
    if (!bio.hidden) document.addEventListener('visibilitychange', promptOnResume);
    if (startup && !bio.hidden) {
      // Prompt once on cold launch; cancellation leaves the password and retry button available.
      promptOnResume();
    } else {
      input.focus();
    }
  });

export const lockLocalApp = (): Promise<void> => {
  const config = configState();
  if (!config) return Promise.resolve();
  if (!activeLock)
    activeLock = showLockScreen(config, false).finally(() => {
      activeLock = undefined;
    });
  return activeLock;
};

export const prepareLocalSecurity = async (): Promise<void> => {
  try {
    setWidgetPrivacy(true);
    const config = await readConfig();
    configState.set(config);
    updateNotificationLock(
      !!config && (config.lockOnStartup || config.encryption !== 'off'),
    );
    if (!config) {
      if (await hasEncryptedLocalDatabase())
        throw new Error(
          'Metis local security settings are missing. The encrypted database has been retained.',
        );
      setWidgetPrivacy(false);
      return;
    }
    if (config.version !== 1)
      throw new Error(
        'This local security configuration requires a newer version of Metis.',
      );
    if (config.lockOnStartup || config.encryption !== 'off')
      await showLockScreen(config, true);
  } catch (error) {
    // Fail closed without opening or modifying potentially encrypted task data.
    updateNotificationLock(true);
    const screen = document.createElement('div');
    screen.className = 'metis-lock-screen';
    const card = document.createElement('div');
    card.className = 'metis-lock-card';
    const title = document.createElement('h1');
    title.textContent = 'Metis local security';
    const message = document.createElement('p');
    message.textContent =
      error instanceof Error
        ? error.message
        : 'Unable to read local protection settings.';
    const retry = document.createElement('button');
    retry.textContent = 'Retry';
    retry.onclick = () => window.location.reload();
    card.append(title, message, retry);
    screen.append(card);
    document.body.append(screen);
    await new Promise<void>(() => undefined);
  }
};

export const startLocalLockMonitoring = (): void => {
  if (monitoring) return;
  monitoring = true;
  const check = (): void => {
    const config = configState();
    if (
      config &&
      !lockedState() &&
      config.idleMinutes > 0 &&
      Date.now() - lastActivity >= config.idleMinutes * 60000
    ) {
      void lockLocalApp();
    }
  };
  const activity = (): void => {
    check();
    if (!lockedState()) lastActivity = Date.now();
  };
  for (const event of ['pointerdown', 'keydown', 'touchstart', 'wheel']) {
    window.addEventListener(event, activity, { passive: true, capture: true });
  }
  window.setInterval(check, 1000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
};
