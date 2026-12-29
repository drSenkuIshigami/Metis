<div align="center">

<img src="app/electron/assets/icons/icon_256x256.png" alt="Metis logo" width="112" />

# Metis

**Plan your day offline. Choose what each device gets.**

Metis is an open-source task manager for Windows and Android. Capture an idea from your phone, break a project into subtasks on your PC, and review the time you spent. You can do all of that without a cloud account.

[**Windows x64**](https://github.com/drSenkuIshigami/Metis/releases/download/v0.4.0/Metis.exe) · [**Android APK**](https://github.com/drSenkuIshigami/Metis/releases/download/v0.4.0/Metis.apk) · [Release notes](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.4.0) · [Website](https://drsenkuishigami.github.io/Metis/) · [Community](https://github.com/drSenkuIshigami/Metis/discussions) · [Privacy](PRIVACY.md)

[Wi-Fi sync](#wi-fi-sync) · [Selective sync preview](#selective-sync-preview) · [Features](#productivity-features) · [Build from source](#development)

</div>

![Metis desktop interface showing sample tasks](https://drsenkuishigami.github.io/Metis/desktop.png)

## Wi-Fi sync

Pair your Windows PC and Android phone over a local network or phone hotspot. The phone holds the encrypted workspace, and you can keep working offline on either device between syncs.

1. On both devices, open **Settings → Sync & Backup → Wi-Fi Sync & Targets**. Use the same profile on Android and scan the Windows QR code.
2. Choose **Full sync** to share the profile's projects and supported plugin data. Give the connection a name you recognize.
3. Keep the phone connected while you sync. After editing on Windows, select **Sync now** there, then sync Android to receive the changes.

See the [Wi-Fi pairing guide](lan-sync/README.md) for setup, reconnecting and troubleshooting.

## Selective sync preview

**Selective sync is a preview in Metis v0.4.0.** Install matching Windows and Android downloads. Use sample projects for the first pairing and keep a backup of your existing data.

A phone can sync an entire profile with one PC and share a smaller selection with another. For example, you could share a *Reading list* project with a second PC while keeping *Project notes* on your main PC and phone.

| Connection | What to choose | What happens |
| --- | --- | --- |
| Main PC ↔ phone | **Full sync** | Both projects sync with the phone. |
| Second PC ↔ phone | **Selected projects & plugins only** | Select *Reading list*. The second PC keeps its own projects outside the selection. |

Open **Wi-Fi Sync** on the second PC and scan its QR code on Android. Select *Reading list* and any supported plugin data you want to share, then tap **Pair & sync selected**. Keep the Windows dialog open for the initial import. If several devices are waiting, choose **Sync now** beside the right one.

If the project starts on Windows, select it there and choose **Offer selected projects** before scanning. Confirm the selection on Android.

**Plugin data follows the plugin ID.** Selecting a plugin shares its synced records across the profile, including possible references to other projects. Leave it unchecked to share only the selected project data. If the receiving PC already has conflicting data, the initial import pauses for review.

**Try the round trip.** Complete a task in *Reading list* on the second PC. Sync that PC and the phone, then sync the phone with your main PC. Check that the completed task appears on the main PC and that *Project notes* stays off the second PC.

- **Profiles** — Use **Profiles to sync** for each device. Pair each profile separately. Metis skips unchecked profiles during reconnect and sync.
- **Projects and plugins** — Edit the selection for a paired device or revoke its access. Removing a project from the selection keeps the source project. Previously exported copies and backups remain wherever they were saved.
- **Current limits** — Selective sync supports completion, scheduling, time entries, tags and whole task trees. Mixed archive and task changes can travel together. Some concurrent structural edits and tasks with external issue links can still stop a transfer. See the [selective sync roadmap and test checklist](lan-sync/SELECTIVE-SYNC.md).

## What's new in v0.4.0

- **One sync button** on Windows and Android. With one reachable Wi-Fi device, Metis syncs it. With several or none, choose a device in Wi-Fi Sync. Without a Wi-Fi pairing, the button opens your usual sync or setup.
- **Choose what to share.** Start a selective pairing on either device, then edit the selection later. Use **Keep local** or **Keep remote** to resolve conflicts during the initial import.
- **Keep independent tasks.** Selective imports preserve separately created tasks with tags. Device-local tag order and completed planner entries no longer trigger unnecessary conflicts.
- **Remove an inactive profile** on either device under **Settings → General → Local Security → Profiles**. Review the confirmation before removing local data.

## Windows and Android features

- **Export tasks on Windows.** Open a project's menu and choose **Export project as CSV**, or use the completed tasks menu. Filter by creation, completion or due date. Leave both dates blank to include all dates.
- **Remove completed tasks on Windows.** Choose **Remove completed tasks**, set a cutoff and review the list. Check the confirmation before deleting. Deletions can reach other devices through sync.
- **Use the Android Focus Timer widget** to see the active task, pause tracking or mark it done. Customize task lists by project, tag or due status. **Reliability Check** helps you review reminder permissions and add widgets.
- **Review your day in Focus & Timeline.** Switch tasks and see the time spent on each one. The session timeline stays on the device.

[Release notes and downloads](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.4.0) · [Previous release](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.3.0)

## Productivity features

| Need | How Metis helps |
| --- | --- |
| ✅ **Tasks and projects** | Organize responsibilities with unlimited nested subtasks, priorities, tags, notes, and project views. |
| ⏰ **Reminders and focus** | Schedule tasks, set deadlines and reminders, use focus sessions, and monitor time spent. |
| 📅 **Your calendar** | Plan your day or week and choose Gregorian, Solar Hijri (Jalali), or Lunar Hijri (Islamic civil) calendar displays. |
| 📝 **Quick capture** | Capture tasks, notes and ideas with the inbox, Brain Dump and Android Quick Capture widget. |
| 📊 **Review your progress** | Use time tracking, work logs, daily summaries and activity views to understand where your time goes. |
| 🧩 **Extend your workflow** | Install compatible plugins for automation, analytics, habits, goals, scheduling and more. |

The selected calendar changes date displays and navigation. Monthly and yearly recurrence calculations currently use Gregorian dates.

## Android home-screen widgets

Keep your priorities visible and capture ideas as soon as they occur, even when you're offline.

| Widget | What you can do |
| --- | --- |
| ✅ **Today's Tasks** | Choose today, overdue tasks, a project, a tag or all open tasks. Mark tasks complete and add tasks. The list refreshes after synchronization. |
| ⚡ **Quick Capture** | Add a task or note directly from the Android home screen. Offline captures are imported when Metis next opens and then participate in normal sync. |
| ⏱️ **Focus Timer** | View the current task and elapsed time, pause or finish the task, or add a new one. |

After installing v0.4.0, long-press an empty area of your Android home screen, open the widget picker and look for Metis.

**Widget privacy:** When local app protection or screen capture protection is enabled, Metis hides sensitive widget content and directs capture actions into the app. Local app protection also prevents new task snapshots from being stored for the widget.

## Privacy by choice

Use Metis locally, even when you have no internet connection. Metis includes these privacy controls, which you can configure independently on Windows and Android.

| Feature | Protection |
| --- | --- |
| **Local-first storage** | Tasks, notes, projects and preferences are stored on your device. Core productivity features require no cloud account. |
| **Optional database encryption** | Encrypt supported local task and note records with a password. |
| **App lock** | Protect access with a local password or PIN, with configurable startup and inactivity locking. Use biometrics on supported Android devices. |
| **Encrypted Wi-Fi synchronization** | Pair devices with a QR code, authenticate the local HTTPS connection, and encrypt synchronization payloads. |
| **Local Network Only mode** | Restrict Metis's managed internet and plugin requests while preserving verified local Wi-Fi sync. |
| **Screen Capture Protection** | Exclude or blank Metis windows in supported screenshot, recording and screen-sharing tools. |
| **Private Android widgets** | Hide task details and open Metis for capture when app lock or screen capture protection is enabled. |

Configure these options under **Settings → General → Local Security**. Encryption and privacy controls are optional, and protection depends on the platform and selected configuration. Database encryption covers supported local task and note records. Exported backups, attachments and system notifications are handled separately. Local Network Only mode is an application-level restriction. Operating-system firewalls provide a separate layer of control. See [Privacy and security in Metis](PRIVACY-AND-SECURITY.md) for the technologies behind these controls and their limits. The [privacy policy](PRIVACY.md) explains how Metis handles your data.

## Download and get started

[**Download Metis v0.4.0**](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.4.0).

- 💻 **Windows** — [Download the portable executable](https://github.com/drSenkuIshigami/Metis/releases/download/v0.4.0/Metis.exe).
- 📱 **Android** — [Download the APK for sideloading](https://github.com/drSenkuIshigami/Metis/releases/download/v0.4.0/Metis.apk).
- 🔎 **Integrity** — [Download SHA-256 checksums](https://github.com/drSenkuIshigami/Metis/releases/download/v0.4.0/SHA256SUMS.txt).
- 🔐 **Privacy** — Visit Local Security to choose the protections that suit your device.

The Windows executable is unsigned. The Android APK is a debug-signed build for sideloading. Wi-Fi workspace sync requires Android 9 or newer. Android system settings show version 0.4.0 for this APK.

## Where Metis is heading

The next sync milestone is to verify the two-PC round trip through Android on real devices, including interrupted transfers and conflicting edits.

| Area | Direction |
| --- | --- |
| **Selective sync** | Verify everyday edits across devices, improve conflict handling and check that excluded projects stay private. [Track the work](lan-sync/SELECTIVE-SYNC.md). |
| ✅ **Tasks** | Continue improving reminders, nested tasks, daily priorities and quick capture. |
| 📝 **Knowledge** | Develop integrated notebooks, searchable notes, attachments, and links between notes and tasks. |
| 📅 **Calendar** | Expand scheduling, context-based reminders and a guided morning or evening review. |
| 🌱 **Habits and goals** | Build on existing community plugins for habit tracking, goals and personal progress. |
| 💰 **Finance** | Explore personal expense tracking and budgeting, alongside our independent [Personal Ledger](https://github.com/drSenkuIshigami/personal-ledger) plugin for customer balances and settlements. |

Personal Ledger is available as a separate preview plugin for Metis and Super Productivity.

## Development

Metis is an independent, open-source fork of [Super Productivity](https://github.com/super-productivity/super-productivity) v20.3.2, upstream commit [6b023e1](https://github.com/super-productivity/super-productivity/commit/6b023e11b87c2e5087950ac203eea941e4d79ade). The original project's MIT license and attribution are retained.

- Application source is in [app](app/).
- The integrated Wi-Fi host is in [lan-sync](lan-sync/).
- [Build-Metis.bat](Build-Metis.bat) builds the Windows portable executable and Android test APK using a locally provisioned toolchain. The outputs are `Phase-0/Metis.exe` and `Phase-0/Metis.apk`.
- [Wi-Fi pairing and testing](lan-sync/README.md) describes the current local synchronization workflow.
- [Report an issue](https://github.com/drSenkuIshigami/Metis/issues) or [join the discussion](https://github.com/drSenkuIshigami/Metis/discussions). Contributions, ideas, and reproducible bug reports using sample data are welcome.

## Licensing

Project-authored source is available under the [MIT license](LICENSE). Third-party components and assets retain their respective licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [source publication audit](LICENSE-AUDIT.md) for redistribution obligations.

The repository includes the source, build instructions and applicable license notices. The former GPL/AGPL CalDAV dependencies have been replaced with an MIT-licensed implementation. See the [Google Play release guide](PLAY-RELEASE.md) for Android publication details.

---

<div align="center">

<br/>

**10,000,000,000%**

### Ten billion percent. Every impossible system is just an unsolved problem.

<sub>Senku Ishigami · <a href="https://github.com/drsenkuishigami">drSenkuIshigami</a></sub>

</div>
