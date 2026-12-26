<div align="center">

<img src="app/electron/assets/icons/icon_256x256.png" alt="Metis logo" width="112" />

# Metis

**A private, offline-first productivity app for Windows and Android.**

Capture ideas, organize responsibilities, plan your time, and keep your personal information under your control.

[**Download Metis**](https://github.com/drSenkuIshigami/Metis/releases/latest) · [Website](https://drsenkuishigami.github.io/Metis/) · [Community](https://github.com/drSenkuIshigami/Metis/discussions) · [Privacy](PRIVACY.md)

**Windows · Android · MIT License · Offline-first**

**Latest release — [Metis v0.2.0](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.2.0)**

</div>

## 🧠 A second brain for everyday life

Keeping appointments, unfinished tasks, ideas, and financial obligations in your head can make the day feel overwhelming. Metis gives you a place to capture what matters, decide what to do next, and return to your work with fewer distractions.

**Your productivity system should be dependable, useful offline, and respectful of your privacy.** Metis is an independent open-source development of [Super Productivity](https://github.com/super-productivity/super-productivity), building toward a personal management system that works across devices without a mandatory cloud account.

![Metis desktop interface using sample tasks](https://drsenkuishigami.github.io/Metis/desktop.png)

## 🎉 What's new in v0.2.0

- 🌳 **Unlimited nested tasks** with task details, backup and synchronization support across nesting levels.
- 📱 **Android widgets** for today's tasks and instant task or note capture.
- 🔐 **Local privacy controls** including optional database encryption, app lock, Android biometrics, Local Network Only mode and screen capture protection.
- 📅 **Three calendar systems** — Gregorian, Solar Hijri and Lunar Hijri.
- 💻 **Portable Windows Wi-Fi sync** with the local host bundled in the executable.
- 🎨 **Metis icons and interface improvements** including settings spacing and Android viewport recovery.

See the [v0.2.0 release notes](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.2.0) for downloads and details.

## ✨ Productivity features

| Need | How Metis helps |
| --- | --- |
| ✅ **Tasks and projects** | Organize responsibilities with unlimited nested subtasks, priorities, tags, notes, and project views. |
| ⏰ **Reminders and focus** | Schedule tasks, set deadlines and reminders, use focus sessions, and monitor time spent. |
| 📅 **Your calendar** | Plan your day or week and choose Gregorian, Solar Hijri (Jalali), or Lunar Hijri (Islamic civil) calendar displays. |
| 📝 **Quick capture** | Capture tasks, notes and ideas with the inbox, Brain Dump and Android Quick Capture widget. |
| 📊 **Review your progress** | Use time tracking, work logs, daily summaries and activity views to understand where your time goes. |
| 🧩 **Extend your workflow** | Install compatible plugins for automation, analytics, habits, goals, scheduling and more. |

The selected calendar changes date displays and navigation. Monthly and yearly recurrence calculations currently use Gregorian dates.

## 📱 Android home-screen widgets

Keep your priorities visible and capture ideas as soon as they occur, even when you're offline.

| Widget | What you can do |
| --- | --- |
| ✅ **Today's Tasks** | View today's tasks or choose a project, mark tasks complete and add tasks. The list refreshes after synchronization. |
| ⚡ **Quick Capture** | Add a task or note directly from the Android home screen. Offline captures are imported when Metis next opens and then participate in normal sync. |

After installing v0.2.0, long-press an empty area of your Android home screen, open the widget picker and look for Metis.

**Widget privacy:** When local app protection or screen capture protection is enabled, Metis hides sensitive widget content and directs capture actions into the app. Local app protection also prevents new task snapshots from being stored for the widget.

## 🔒 Privacy by choice

Use Metis locally, even when you have no internet connection. Metis v0.2.0 includes these privacy controls, which you can configure independently on Windows and Android.

| Feature | Protection |
| --- | --- |
| **Local-first storage** | Tasks, notes, projects and preferences are stored on your device. Core productivity features require no cloud account. |
| **Optional database encryption** | Encrypt supported local task and note records with a password. |
| **App lock** | Protect access with a local password or PIN, with configurable startup and inactivity locking. Use biometrics on supported Android devices. |
| **Encrypted Wi-Fi synchronization** | Pair devices with a QR code, authenticate the local HTTPS connection, and encrypt synchronization payloads. |
| **Local Network Only mode** | Restrict Metis's managed internet and plugin requests while preserving verified local Wi-Fi sync. |
| **Screen Capture Protection** | Exclude or blank Metis windows in supported screenshot, recording and screen-sharing tools. |
| **Private Android widgets** | Hide task details and open Metis for capture when app lock or screen capture protection is enabled. |

Configure these options under **Settings → General → Local Security**. Encryption and privacy controls are optional, and protection depends on the platform and selected configuration. Database encryption covers supported local task and note records. Exported backups, attachments and system notifications are handled separately. Local Network Only mode is an application-level restriction. Operating-system firewalls provide a separate layer of control. Read the [privacy policy](PRIVACY.md) for details.

## 📱 One workspace, two devices

Metis brings your Windows desktop and Android phone together over the same Wi-Fi network or phone hotspot.

1. Open Metis on Windows and select the Wi-Fi sync icon.
2. On Android, select the Wi-Fi icon and scan the QR code displayed on Windows.
3. Synchronize your tasks, projects and supported app data directly over the local network.
4. For **selective project and plugin sync**, create multiple named targets within one profile, choose which projects and plugins each target receives, add or remove items later (removing from the target only while keeping your source profile intact), or revoke a target at any time. See [lan-sync/SELECTIVE-SYNC.md](lan-sync/SELECTIVE-SYNC.md) for architecture and remaining guarded cases.

Subsequent syncs can use local discovery for the paired host. See the [Wi-Fi pairing guide](lan-sync/README.md) for details.

## 🚀 Download and get started

[**Download Metis v0.2.0**](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.2.0).

- 💻 **Windows** — [Download the portable executable](https://github.com/drSenkuIshigami/Metis/releases/download/v0.2.0/Metis.exe).
- 📱 **Android** — [Download the APK for sideloading](https://github.com/drSenkuIshigami/Metis/releases/download/v0.2.0/Metis.apk).
- 🔎 **Integrity** — [Download SHA-256 checksums](https://github.com/drSenkuIshigami/Metis/releases/download/v0.2.0/SHA256SUMS.txt).
- 🔐 **Privacy** — Visit Local Security to choose the protections that suit your device.

The APK signature and both release asset checksums were verified. The Windows executable is unsigned, and the Android APK is available for testing through sideloading. Device feedback on the new widgets and Android layout improvements is welcome. See [build instructions](#development) below.

## 🧭 Where Metis is heading

Our long-term goal is a modular personal management system. Each area has a purpose, and optional plugins let you extend Metis at your own pace.

| Area | Direction |
| --- | --- |
| ✅ **Tasks** | Continue improving reminders, nested tasks, daily priorities and quick capture. |
| 📝 **Knowledge** | Develop integrated notebooks, searchable notes, attachments, and links between notes and tasks. |
| 📅 **Calendar** | Expand scheduling, context-based reminders and a guided morning or evening review. |
| 🌱 **Habits and goals** | Build on existing community plugins for habit tracking, goals and personal progress. |
| 💰 **Finance** | Explore personal expense tracking and budgeting, alongside our independent [Personal Ledger](https://github.com/drSenkuIshigami/personal-ledger) plugin for customer balances and settlements. |

Additional Android widgets, integrated notebooks, context-based reminders and budgeting are planned improvements. Personal Ledger is available as a separate preview plugin for Metis and Super Productivity.

## Development

Metis is based on Super Productivity v20.3.2, upstream commit [6b023e1](https://github.com/super-productivity/super-productivity/commit/6b023e11b87c2e5087950ac203eea941e4d79ade). The original project's MIT license and attribution are retained. Metis is maintained independently from Super Productivity and its hosted services.

- Application source is in [app](app/).
- The integrated Wi-Fi host is in [lan-sync](lan-sync/).
- [Build-Metis.bat](Build-Metis.bat) builds the Windows portable executable and Android test APK using a locally provisioned toolchain.
- [Wi-Fi pairing and testing](lan-sync/README.md) describes the current local synchronization workflow.
- [Report an issue](https://github.com/drSenkuIshigami/Metis/issues) or [join the discussion](https://github.com/drSenkuIshigami/Metis/discussions). Contributions, ideas, and reproducible bug reports using sample data are welcome.

## Licensing

Project-authored source is available under the [MIT license](LICENSE). Third-party components and assets retain their respective licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [source publication audit](LICENSE-AUDIT.md) for redistribution obligations.

The repository includes the source, build instructions and applicable license notices. The former GPL/AGPL CalDAV dependencies have been replaced with an MIT-licensed implementation. See the [Google Play release guide](PLAY-RELEASE.md) for Android publication details.

---

<div align="center">

<br/>

**10,000,000,000%**

### Ten billion percent: every impossible system is just an unsolved problem.

<sub>Senku Ishigami · <a href="https://github.com/drsenkuishigami">drSenkuIshigami</a></sub>

</div>
