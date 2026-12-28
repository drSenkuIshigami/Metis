# Selective Wi-Fi sync roadmap

**Status · Preview in Metis v0.4.0 for Windows and Android**

The goal is to carry a Work task from an office PC to a phone and then to a home PC, while keeping personal projects off the office PC. The phone can use a different selection for each paired device. A full-profile connection and a selective connection can coexist.

[Try the Home–Phone–Work setup](../README.md#selective-sync-preview) · [Wi-Fi setup](README.md) · [Device checks](#device-checks) · [Protocol notes](#protocol-notes)

## What works in the preview

| Area | Current behavior |
| --- | --- |
| Pairing | Windows can offer projects, or Android can choose projects to send to Windows. The receiving device imports the selection alongside its local projects. |
| Profiles | **Profiles to sync** controls which profiles reconnect and sync with each device. Pair each profile separately using matching names. |
| Projects and plugins | Each selective connection has a name, a project list and a choice of supported synced plugin records. Users can revise the selection or revoke the connection. |
| Delivery | The sync icon selects a single reachable device. With none or several, choose the target in Wi-Fi Sync. Each target has its own encrypted mailbox, baseline and pending deliveries. The phone queues incoming Work edits independently for full-profile delivery to Home. |
| Task edits | Task creation and updates support titles, notes, estimates, completion, reminders, due dates, deadlines, priorities, tags and time entries. Project titles and note content also sync. |
| Structure and archives | Archive and restore changes can travel with task creation, deletion or moves. Whole task trees can move across the selection boundary. Deleting a tracked subtask under a surviving parent checks the parent totals. Archive transfers are checked before acknowledgement. Retrying a failed bootstrap journal commit skips the archive upload when the imported snapshot already matches. |
| Feedback | Windows shows the delivery error. An empty exchange reports **No changes exchanged for the selected projects.** |

**v0.3.0 checks.** The [sync changes](https://github.com/drSenkuIshigami/Metis/commit/09f7db54d2cfa2206538504160b3bef42836fc69) passed 77 focused tests. If **Keep local** cannot send an archive change back safely, the incoming delivery stays pending. The two-PC device checks remain open.

**Earlier verification.** Full sync and initial project import worked in device testing. Checking off a task on Windows then failed to update Android. Commit [`232c8e4`](https://github.com/drSenkuIshigami/Metis/commit/232c8e48f517d4215fd4341da7f6a166fc6fca49) addressed that failure. All 41 focused tests passed across reconciliation, task structure, delivery and the Wi-Fi dialog. The expanded suite passed 93 Angular tests and 22 relay tests, including HTTPS. The Windows Wi-Fi host packaged and launched. The rebuilt apps still need the physical-device round trip below.

**v0.4.0 checks.** The unified sync button passed 127 focused Angular tests, 24 relay tests and 8 Android JVM tests. The two-PC round trip still needs confirmation on physical devices.

## Remaining work

| Priority | Work | Done when |
| --- | --- | --- |
| 1 | Verify completion and reopening | A task checked on Windows appears done on Android. Reopening it on Android updates Windows. A repeat sync sends no duplicate edit. |
| 2 | Verify everyday edits | Due dates, timed schedules, time entries and ordinary tag changes round-trip, including on newly created tasks. Shared tag membership and time totals for excluded projects stay intact. |
| 3 | Resolve conflicts consistently | The dialog identifies the task and fields and shows real edit times when available. Both choices work for mixed batches, including structural, archive, plugin and cross-project changes. **Keep local** preserves the local version of every conflicting change. |
| 4 | Verify task lifecycles | A nested tree can cross a selection boundary safely. Tracked subtask deletion updates parent totals. Unsupported reminders, issue links and simultaneous archive edits identify the blocking task. |
| 5 | Verify isolation and recovery | The device checks below pass with independent Home and Work deliveries, including interrupted transfers and changes to the selection. |

Windows project offers use a target-specific registration token that expires after 15 minutes. Scope changes and revocation clean up obsolete mailboxes while retaining pending deliveries.

## Device checks

Use the [v0.4.0 downloads](https://github.com/drSenkuIshigami/Metis/releases/tag/v0.4.0) or build both apps from the same revision with [Build-Metis.bat](../Build-Metis.bat). Use sample records and a backup. Keep Wi-Fi Sync open on the active Windows PC and Android phone.

**Sync button.** With Home and Work paired, try one reachable PC, then both, then neither. Only the first case should start a transfer. In the chooser, select Work and check that Home remains untouched. On Windows, a selective pairing can appear online for up to 30 seconds after the last phone request.

1. **Full sync.** Pair Home PC with the phone. Create *Work* and *Personal* projects. Edit each from both devices, reconnect and verify the changes.
2. **Selective pairing.** Pair Work PC with the phone using only *Work*. Check the imported tasks and notes. Verify that a project already local to Work PC stays there. Repeat with a Windows project offer.
3. **Completion.** Check a task on Work PC, sync Windows and then Android. Verify the timestamp and removal of the in-progress tag. Reopen it on Android and sync back. Repeat without edits and check for an empty exchange.
4. **Independent delivery.** With Home offline, make another Work edit and sync it to the phone. Later sync the phone and Home PC. Verify the edit appears there and that *Personal* never appeared in the Work PC's data, archive or recovery files.
5. **Profiles and add-ons.** Pair a second profile separately. Disable it for Work and verify that reconnect skips it. Change a selected plugin record in both directions and verify that excluded plugin records stay local.
6. **Scope changes.** Add and remove a project while a device is offline. Reconnect and confirm the revision. Check that removing a project preserves the source and that stale credentials cannot read a different target or the full workspace.
7. **Everyday edits.** Create a task with a due date, deadline, priority, new tag and time entry. Change its schedule and remove the last reference to the tag. Sync both ways and check that the next sync sends no duplicate. Move a whole tree across the selection boundary and verify parent totals after deleting a tracked subtask.
8. **Conflicts and retries.** Edit the same task on two devices. Exercise both conflict choices. Interrupt a transfer after applying it but before acknowledgement, reconnect and check for duplicate operations. Repeat with a task moving between archive tiers.

## Protocol notes

### Target model

Keep user/profile isolation independent of synchronization. Each target has a stable random ID, a user-visible name, a paired device identity, a scope revision and a set of selected project and synced-plugin IDs. Device credentials and filter preferences are local to the owning profile.

Each target has its own encrypted sync data and key. A restricted target must never obtain the encryption key or unrestricted workspace files for the complete profile. A different folder on the same unrestricted server is insufficient access control unless every request is authorized against that target.

The relay provisions independent target passwords, encryption keys and relay tokens for restricted registrations. Registration retries preserve these credentials. The PC uses the target password for scoped mailbox requests. The authenticated registration response supplies the phone's relay token. A restricted credential cannot register a workspace or access legacy DAV paths. The phone stores workspace files in separate profile and workspace directories.

### Data projection

- Include selected projects, their complete nested task trees, project notes, task attachments stored in supported synced records, and the dependent records necessary for scheduling and task integrity.
- Define explicit handling for cross-project tags, dependencies, Today ordering, repeat configurations, archived tasks and shared references. Do not include unrelated tasks simply because they share a tag.
- Include synced plugin records only for explicitly selected plugin IDs. A selected plugin can include references to unselected projects. Preserve local-only plugin preferences, credentials and plugin installation decisions on the device.
- Filter before serialization and encryption. Filtering the UI after downloading the complete workspace exposes excluded data to the target device.

### Bidirectional reconciliation

Maintain independent delivery acknowledgment and causal state for each target. Filtered snapshots, incremental operations, archive partitions and recovery snapshots must use the same scope. A target may write only entities within its authorized scope. Changes that cross project boundaries require an explicit mapping policy.

Changing scope requires a new revision and reconciliation: adding a project imports its current state, and removing a project revokes its target access without deleting the source project. Old queued operations from a superseded scope must be rejected. Removing a project from a target cannot revoke copies that the target previously exported or backed up.

Scoped field reconciliation derives batches from projected snapshots, validates the target and scope revision, checks a per-target delivery cursor and prepares existing operation-log field patches against current project membership. Disjoint field changes can be applied without overwriting excluded records. Overlapping scalar edits prompt for a choice. Stale revisions and unsupported structural changes stop the batch.

The device-local delivery journal persists separate inbound and outbound sequences per target and revision. Pending messages and their outbound baseline checkpoints are encrypted with the target key before writing and retained until the matching acknowledgement commits. Receiving the latest committed message again is idempotent, and a scope revision cannot advance while a delivery is pending.

Scoped task-tree reconciliation prepares native create, delete, reparent, project-move and ordering operations. Both graph endpoints must have valid project/root/parent membership. A concurrent edit to a task marked for deletion prompts for a choice. Conflicting project layouts can still stop the batch. Independent changes in other selected projects and shared tag members from excluded projects are preserved. Complete trees can cross a selection boundary. Split trees, legacy NOTE reminders and unsupported dependent metadata still stop delivery. Bootstrap migrates legacy TASK reminders. Reparenting and deleting tracked subtasks require verified parent time totals.

Scoped Wi-Fi delivery uses a dedicated HTTPS mailbox route for each target, revision and direction. A PC's target password and the phone's native relay token authorize opposite directions. The relay persists encrypted deliveries until the matching receiver acknowledgement, and cannot route the scoped request into legacy or full-profile DAV. The client coordinates the delivery journal, scoped projection and existing crash-safe operation apply path under target and operation-log locks. Accepted inbound changes rebase the encrypted outbound checkpoints to avoid echoing them, while independent unsent edits remain available for delivery.

### Initial import and revisions

The selected source sends an encrypted snapshot through a bootstrap mailbox. The receiver verifies the import before committing the baseline. The relay reports `scopeReady` after acknowledgement. Windows checks for phone-initiated imports every two seconds and prompts for a choice if multiple devices are waiting.

The [delivery journal](../app/src/app/op-log/sync/scoped-project-delivery-store.service.ts) tracks each target independently. The [Wi-Fi service](../app/src/app/op-log/sync/scoped-wifi-sync.service.ts) coordinates bootstrap, retries and acknowledgement. The [reconciliation code](../app/src/app/op-log/sync/scoped-project-reconciliation.ts) validates changes before preparing native operations.

A scope revision requires a clear delivery queue. Android shows the added and removed projects and plugins before accepting the update. The [scope revision logic](../app/src/app/op-log/sync/scoped-scope-revision.ts) applies removals on the receiving side while preserving the source. To replace an existing full-profile connection with a Windows selection offer, remove that PC from **Full-sync PCs** on Android and scan the offer again.
