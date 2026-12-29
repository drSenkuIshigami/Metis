# Privacy and security in Metis

Metis stores tasks, notes and projects on your device. You can work offline without a cloud account. Wi-Fi sync, online integrations and add-ons are optional. Each device has its own privacy settings.

## Protecting local data

Open **Settings → General → Local Security** on each device.

| Control | How it works |
| --- | --- |
| App lock | A password or PIN restricts access to the app. You can lock Metis at startup or after inactivity. On supported Android devices, biometric unlock uses Android BiometricPrompt and the Android Keystore. |
| Database encryption | Metis uses Argon2id to derive a key from your password. AES-GCM encrypts supported records and checks their integrity when you open them. |
| Screen capture protection | Windows uses Electron content protection. Android uses the secure-window flag. These controls hide Metis content from supported capture tools. |
| Android widgets | App lock or screen capture protection hides sensitive widget content and opens Metis for quick capture. |

App lock and database encryption are separate choices. With encryption enabled, Metis protects task and note content, operation payloads, snapshots and archives in supported local stores. IndexedDB keeps some identifiers and index fields readable so it can look up records. Treat exported backups, CSV files, attachments and system notifications separately.

## Wi-Fi pairing and synchronization

1. **Pair the devices.** The Windows QR code contains a local address, a pairing token and a SHA-256 certificate fingerprint. Android checks the fingerprint before accepting pairing information. Keep the QR code private while the host is running.
2. **Authenticate the connection.** Metis uses HTTPS with TLS. Android trusts the paired host’s certificate authority for subsequent connections. Windows checks the host certificate, address and validity period.
3. **Protect the payload.** The sync engine uses Argon2id and authenticated AES-GCM encryption. The phone holds the encrypted workspace for full sync. Each selective pairing has its own key and delivery queue.

**Full sync** shares the active profile. **Selective sync** shares the chosen projects and supported add-on data. An add-on can share records across the profile, including references to other projects. Choose only the add-ons whose data you want to share.

Revoking a pairing blocks future sync for that target. Copies already received, exported or backed up may remain on other devices.

## Credentials and backups

**Windows** stores Wi-Fi credentials and encryption keys in readable JSON in the app’s data directory. Revoked target records can retain keys. Local database encryption covers supported database records only. Restrict access to your Windows account and use device encryption to protect the disk.

**Android** uses encrypted preferences backed by the Android Keystore for Wi-Fi credentials. Android may include eligible app data in cloud backups or device transfers. Restored pairing preferences may require a new pairing if the original device key is unavailable. The v0.4.0 sideloaded APK is a debuggable build.

## Network access and add-ons

**Local Network Only** restricts internet access through Metis’s managed WebView, native HTTP and plugin interfaces while allowing verified local Wi-Fi sync. It also blocks desktop native plugin scripts. Operating-system firewalls and external processes have separate network controls.

When you enable an online service, it may receive the data needed for that integration. Review the permissions of each add-on before enabling it. Desktop add-ons granted Node.js execution can run code outside the browser.
