# Metis privacy policy

Metis is an open-source personal productivity application. Its source and issue tracker are available at https://github.com/drsenkuishigami/Metis. Privacy questions may be submitted to the maintainers through that repository; please avoid including sensitive personal data in public issues.

Tasks, notes, projects, schedules, time tracking, preferences and credentials are stored on your device. Metis does not require an account for local productivity features. When you enable Wi-Fi synchronization, application data is transferred between paired devices over the local network using authenticated encryption. The camera is used when you choose to scan the pairing QR code.

Optional synchronization, issue trackers, calendars, plugins and import integrations can communicate with services you choose. They may transmit account information, authentication credentials, tasks and other data needed by that integration. Those services have their own privacy policies and retention practices.

Local data remains until you delete it, reset the app, uninstall it or remove backups. To remove synchronized copies, delete them from your other devices and configured servers. Revoke optional service access through the relevant service account.

Android may back up eligible application data according to your device and Google account settings. Google Play and Android may process information under their own privacy policies. The Metis maintainers do not operate a mandatory Metis cloud service. This policy may be updated as the application evolves.

## Local Network Only mode

Metis provides an optional device-local network restriction in Settings → Local security. Paired Wi-Fi sync uses the verified local HTTPS host. While the restriction is enabled, the application blocks internet requests through its normal WebView, native HTTP and plugin APIs; online integrations, community plugin downloads and desktop native plugin scripts are unavailable. Changes to the restriction require confirmation in the native application. Installed offline plugins remain available. The mode is an application-level control; operating-system firewalls and already-running external processes have their own network policies.

## Screen capture protection

Settings → Local security includes an optional device-local screen capture protection setting. On Windows it uses Electron window content protection; on Android it uses the native secure-window flag. Supported screenshot, recording and screen-sharing tools exclude or blank protected Metis windows. Other applications, Android launcher widgets and capture methods outside the operating system’s protection are outside this control. Changing the setting requires native confirmation.
