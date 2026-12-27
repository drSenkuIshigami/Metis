# Metis Wi-Fi sync

## Multi-PC phone workspace

Each Metis profile can have its own phone workspace. The phone holds the canonical encrypted sync files and remembers the approved Windows PCs. A Windows host forwards requests to that workspace while the phone is connected. PCs can continue to work offline, then sync when the phone is available on the same local network.

1. Install [matching Metis downloads](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.3.0) on Windows and Android 9 or newer. Create matching profile names under **Settings → General → Local Security → Profiles**. Keep existing data in the Default profile or export a backup before changing its sync connection.
2. On the first Windows PC, open Wi-Fi Sync in the desired profile. On Android, select that profile and scan its QR code. Confirm creation of the shared phone workspace.
3. Sync Android and then select **Sync now** on Windows. Sync Android again after Windows changes. Review any initial conflict prompt before choosing how to combine existing information. The previous Windows sync files remain in their original directory.
4. Scan the second PC’s QR code from the same phone profile. Choose **Full sync** to use the same workspace on both PCs, or **Pair & sync selected** to share only the chosen projects and supported plugin records. Each selective connection has its own key and delivery queue.
5. On later visits, open Wi-Fi Sync on the Windows PC and select **Find and sync** or its remembered connection on the phone. The phone tries enabled selective connections first, then full-profile PCs. Check each result. Run **Find and sync** again to forward new full-profile changes to a selective PC. You can rename connections to Home PC and Office PC, or remove a connection from the phone. To reconnect a removed PC, scan its QR code again.

For personal and work separation, pair the Personal profile only with the home PC and the Work profile with both PCs. For shared family PCs, create a separate profile per person and pair only that person's phone. Local passwords and database encryption are configured independently for every profile. Switching profiles closes the Android app so its WebView and native stores can reopen in the selected profile.

Existing legacy Wi-Fi pairings remain available. Complete any pending legacy sync and export a backup before scanning the updated Windows QR code to opt into the phone workspace. During multi-PC synchronization, keep the phone open in the active profile and connected to the local network. Leaving the app stops the relay; reopen Wi-Fi Sync to reconnect. A disconnected phone causes the Windows sync request to fail safely until the connection returns. No sync data is sent to a cloud service.

## Integrated pairing

Use the matching release downloads or build both apps with `Build-Metis.bat`. Back up your data before updating the APK. Connect both devices to the same Wi-Fi or hotspot. Select the Wi-Fi icon in the Windows Metis header to start its local host, then select **Sync now**. In Android Metis, select the Wi-Fi icon and **Scan QR code**. Scan the code shown in Windows. The compact QR contains a host address, a secret pairing token, and a TLS certificate fingerprint. Android verifies the fingerprint before requesting the sync credentials over HTTPS. Keep the QR private and scan it only on your own device.

Transfer only `Metis.exe` to another 64-bit Windows PC. The package includes the Wi-Fi host and its Python runtime, and Metis automatically copies that host to a stable location under its own Windows user data directory on first use. No system Python or extra files are required. Allow the Windows Firewall prompt for the current trusted network if it appears. If the prompt was previously denied, use Windows Security > Firewall & network protection > Allow an app through firewall, add the `metis-wifi-host.exe` in Metis’s `wifi-host-runtime` user-data folder and allow it on the trusted network profile. Each new PC requires its own QR pairing. For subsequent syncs, open Wi-Fi Sync on Windows and select the Wi-Fi icon on Android. The paired phone searches the local network and verifies the saved CA before connecting. Scanning another QR code is available if discovery is unavailable.

The integrated host uses a separate sync folder in the Windows app's user-data directory. When switching from the manual test host, confirm the change and review any initial sync conflict prompt before selecting which data to retain.

## Manual WebDAV test

The Phase 0 Android APK and Windows EXE already contain the WebDAV client. This host gives them a shared HTTPS endpoint on the Windows PC. Try it with disposable tasks before connecting existing data.

1. Connect the phone and PC to the same Wi-Fi, or connect the PC to the phone's hotspot. Use `ipconfig` on Windows to find the Wi-Fi adapter's IPv4 address.
2. From the repository root, install the host dependencies once and start it. Replace the example address with the PC's address.

   ```powershell
   python -m venv Phase-0/lan-sync-env
   .\Phase-0\lan-sync-env\Scripts\python.exe -m pip install -r lan-sync/requirements.txt
   .\Phase-0\lan-sync-env\Scripts\python.exe lan-sync/host.py --address 192.168.1.23
   ```

3. Enter a unique WebDAV password at the prompt. Leave the host running while you sync. If Windows Firewall blocks access, allow TCP 2345 from the phone or the local subnet on the active network.
4. On Windows, import `Phase-0/lan-sync/metis-ca.cer` into the current user's Trusted Root Certification Authorities store and restart Metis. Local Android debug builds made after the host generates that public CA include it automatically. Install the updated APK. Older APKs require installing the CA certificate through Android Settings. Keep the private keys in the Windows state folder.
5. In both Metis apps open **Settings → Sync & Backup → Set up sync → Use WebDAV, Dropbox or a folder**. Select **WebDAV**, enter the printed HTTPS URL, use username `metis` and the password from step 3, and set the folder path to `/super-productivity` (the app's default). Both devices must use the same folder. Under **Advanced**, enable encryption and enter the same separate encryption password on both devices. Choose manual sync for this test.
6. Create a test task on Windows, sync Windows, then sync Android and check it appears. Create a different task on Android and repeat in reverse. Disconnect internet access and repeat on the shared Wi-Fi or hotspot.

The server stores the sync files under `Phase-0/lan-sync/data`. Client-side sync encryption protects the payloads stored there. The clients' own databases are outside the scope of this test. If the PC's IP address changes, restart the host with the new IP and update the URL in both apps. The same CA is reused.

If startup reports a missing `_cffi_backend` after switching Python versions, reinstall the dependencies using the same interpreter that runs the host.

```powershell
.\Phase-0\lan-sync-env\Scripts\python.exe -m pip install --force-reinstall --only-binary=:all: -r lan-sync/requirements.txt
.\Phase-0\lan-sync-env\Scripts\python.exe lan-sync/host.py --help
```
