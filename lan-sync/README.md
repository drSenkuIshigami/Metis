# Metis Wi-Fi sync test

The Phase 0 Android APK and Windows EXE already contain the WebDAV client. This host gives them a shared HTTPS endpoint on the Windows PC. Try it with disposable tasks before connecting existing data.

1. Connect the phone and PC to the same Wi-Fi, or connect the PC to the phone's hotspot. Use `ipconfig` on Windows to find the Wi-Fi adapter's IPv4 address.
2. From the repository root, install the host dependencies once and start it. Replace the example address with the PC's address.

   ```powershell
   python -m venv Phase-0/lan-sync-env
   .\Phase-0\lan-sync-env\Scripts\python.exe -m pip install -r lan-sync/requirements.txt
   .\Phase-0\lan-sync-env\Scripts\python.exe lan-sync/host.py --address 192.168.1.23
   ```

3. Enter a unique WebDAV password at the prompt. Leave the host running while you sync. If Windows Firewall blocks access, allow TCP 2345 from the phone or the local subnet on the active network.
4. On both devices, trust the public certificate `Phase-0/lan-sync/metis-ca.cer` as a CA. On Android, copy that file to the phone and use the CA certificate installation option in Settings. On Windows, import it into the current user's Trusted Root Certification Authorities store and restart Metis. Keep the private keys in the Windows state folder and transfer only the `.cer` file.
5. In both Metis apps open **Settings → Sync & Backup → Set up sync → Use WebDAV, Dropbox or a folder**. Select **WebDAV**, enter the printed HTTPS URL, use username `metis` and the password from step 3, and set the folder path to `/`. Under **Advanced**, enable encryption and enter the same separate encryption password on both devices. Choose manual sync for this test.
6. Create a test task on Windows, sync Windows, then sync Android and check it appears. Create a different task on Android and repeat in reverse. Disconnect internet access and repeat on the shared Wi-Fi or hotspot.

The server stores the sync files under `Phase-0/lan-sync/data`. Client-side sync encryption protects the payloads stored there. The clients' own databases are outside the scope of this test. If the PC's IP address changes, restart the host with the new IP and update the URL in both apps. The same CA is reused.

If startup reports a missing `_cffi_backend` after switching Python versions, reinstall the dependencies using the same interpreter that runs the host.

```powershell
.\Phase-0\lan-sync-env\Scripts\python.exe -m pip install --force-reinstall --only-binary=:all: -r lan-sync/requirements.txt
.\Phase-0\lan-sync-env\Scripts\python.exe lan-sync/host.py --help
```
