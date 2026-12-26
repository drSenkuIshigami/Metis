# Selective synchronization design

Wi-Fi pairing supports full-profile workspaces and selected projects and plugins. Each paired device can have its own profile selection and scope revisions.

Select a device under **Profiles to sync** on each endpoint. Each profile must be paired separately. Unchecked profiles are skipped during reconnect and sync. The installation ID groups preferences across profiles. Each profile retains its own certificate and credentials. Existing pairings without an installation ID use their saved connection identity.

For a phone-initiated selection, keep the Windows Wi-Fi dialog open while pairing. Windows checks for new transfers every two seconds and imports a single pending selection automatically. If several devices are waiting, choose **Sync now** next to the intended device.

The phone queues incoming scoped changes for full-profile delivery, including initial PC imports and archive transfers. A scoped acknowledgement does not clear this queue. The full workspace can be paired later.

## Target model

Keep user/profile isolation independent of synchronization. Each target has a stable random ID, user-visible name, paired device identity, scope revision and a set of selected project and synced-plugin IDs. Device credentials and filter preferences are local to the owning profile.

Each target needs its own encrypted sync data and key. A restricted target must never obtain the encryption key or unrestricted workspace files for the complete profile. A different folder on the same unrestricted server is insufficient access control unless every request is authorized against that target.

The relay provisions independent target passwords, encryption keys and relay tokens for restricted registrations. Registration retries preserve these credentials. The PC uses the target password for scoped mailbox requests. The authenticated registration response supplies the phone's relay token. A restricted credential cannot register a workspace or access legacy DAV paths. The phone stores workspace files in separate profile and workspace directories.

## Data projection

- Include selected projects, their complete nested task trees, project notes, task attachments stored in supported synced records, and the dependent records necessary for scheduling and task integrity.
- Define explicit handling for cross-project tags, dependencies, Today ordering, repeat configurations, archived tasks and shared references. Do not include unrelated tasks simply because they share a tag.
- Include synced plugin records only for explicitly selected plugin IDs. Preserve local-only plugin preferences, credentials and plugin installation decisions on the device.
- Filter before serialization and encryption. Filtering the UI after downloading the complete workspace exposes excluded data to the target device.

## Bidirectional reconciliation

Maintain independent delivery acknowledgment and causal state for each target. Filtered snapshots, incremental operations, archive partitions and recovery snapshots must use the same scope. A target may write only entities within its authorized scope. Changes that cross project boundaries require an explicit mapping policy.

Changing scope requires a new revision and reconciliation: adding a project imports its current state, and removing a project revokes its target access without deleting the source project. Old queued operations from a superseded scope must be rejected. Removing a project from a target cannot revoke copies that the target previously exported or backed up.

Scoped field reconciliation derives batches from projected snapshots, validates the target and scope revision, checks a per-target delivery cursor and prepares existing operation-log field patches against current project membership. Disjoint field changes can be applied without overwriting excluded records. Overlapping changes, stale revisions, and unsupported structural changes stop the batch.

The device-local delivery journal persists separate inbound and outbound sequences per target and revision. Pending messages and their outbound baseline checkpoints are encrypted with the target key before writing and retained until the matching acknowledgement commits. Receiving the latest committed message again is idempotent, and a scope revision cannot advance while a delivery is pending.

Scoped task-tree reconciliation prepares native create, delete, reparent, project-move and ordering operations. Both graph endpoints must have valid project/root/parent membership. Deleting a task requires its current content to match the sender's baseline, and structural conflicts in an affected project stop the batch. Independent changes in other selected projects and shared tag members from excluded projects are preserved. Single-task cross-scope moves, incremental archive transitions, legacy TASK reminder migration during bootstrap, and verified tracked parent-time rollups on reparenting are implemented. Multi-task cross-scope tree moves, legacy NOTE reminders, tracked subtask deletions, and newly created tasks with unsupported dependent metadata remain guarded.

Scoped Wi-Fi delivery uses a dedicated HTTPS mailbox route for each target, revision and direction. A PC's target password and the phone's native relay token authorize opposite directions. The relay persists encrypted deliveries until the matching receiver acknowledgement, and cannot route the scoped request into legacy or full-profile DAV. The client coordinates the delivery journal, scoped projection and existing crash-safe operation apply path under target and operation-log locks. Accepted inbound changes rebase the encrypted outbound checkpoints to avoid echoing them, while independent unsent edits remain available for delivery.

Windows can offer selected projects during pairing, and Android can select a subset of that offer or select its own projects when initiating a scoped workspace. The selected source publishes an encrypted initial projection through a dedicated bootstrap mailbox. The receiver imports supported records additively, preserves excluded local projects, and acknowledges the agreed baseline after successful application. The relay reports `scopeReady` after that acknowledgement is persisted. Subsequent synchronization uses the dedicated scoped delivery path. Incremental archive transitions (`scoped-archive-transitions.ts`), selective plugin projection and reconciliation (`scoped-plugin-data.ts`), scope revision updates (`POST /metis-relay/revise` + `advanceRevision`), and explicit cross-scope boundary descriptors (`scoped-cross-scope-moves.ts`) are implemented. Multi-target relay registration (`targets.json`, `POST /metis-relay/targets`, `POST /metis-relay/targets/revoke`, per-target `previousScope`, and revoked `403 {"revoked": true}` status responses) allows one profile to pair, edit, and revoke multiple independent scoped targets with isolated credentials and mailboxes. Explicit scope revision transitions (`scoped-scope-revision.ts`) compute deterministic added/removed project and plugin diffs and generate target-side-only removal operations (projects, sections, notes, tasks, archives, and dropped plugin records) without deleting records from the owning source profile. Both Windows (`METIS_WIFI_LIST_TARGETS`, `METIS_WIFI_REVOKE_TARGET`, `METIS_WIFI_REVISE_SCOPE` with live `+Added / −Removed` diff preview) and Android (multi-revision offline jump support `remoteRevision > localRevision`, plugin selection during pairing, explicit confirmation before applying scope changes, and revoked-target handling) are wired. Run Angular (`ng test` / `ng build`), Android Gradle, PyInstaller, and `test_phone_relay_https.py` plus a two-device LAN test locally before release.

## Required focused tests

- Personal and work projects coexist locally, but the Work-only target never receives Personal entities in a snapshot, operation tail, archive or recovery file.
- A project with deeply nested tasks, tags, recurrence and notes synchronizes within the selected scope.
- An excluded plugin's records never reach the target, and included plugin changes propagate in both directions.
- Add and remove a project from an existing target while either device is offline, then reconnect without deleting source data or resurrecting removed target records.
- Two targets edit an included project concurrently, and their changes converge while excluded projects remain private.
- A stale target credential or scope revision cannot request another scope or its full profile snapshot.
