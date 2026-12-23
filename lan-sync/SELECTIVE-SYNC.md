# Selective synchronization design

This is the remaining v0.3.0 development item. Current Wi-Fi workspaces still synchronize the full selected profile. A named PC connection currently carries no project or plugin filtering guarantee.

## Target model

Keep user/profile isolation independent of synchronization. Each target has a stable random ID, user-visible name, paired device identity, scope revision and a set of selected project and synced-plugin IDs. Device credentials and filter preferences are local to the owning profile.

Each target needs its own encrypted sync data and key. A restricted target must never obtain the encryption key or unrestricted workspace files for the complete profile. A different folder on the same unrestricted server is insufficient access control unless every request is authorized against that target.

The relay provisions independent DAV passwords, encryption keys and relay tokens for restricted registrations. Registration retries preserve these credentials. The pairing and status responses expose only the target DAV password and encryption key, while the authenticated registration response also returns the relay token. A restricted credential cannot register a workspace or access legacy DAV paths. The phone stores workspace files in separate profile and workspace directories. Restricted data requests remain unavailable until the scoped operation and reconciliation paths are ready.

## Data projection

- Include selected projects, their complete nested task trees, project notes, task attachments stored in supported synced records, and the dependent records necessary for scheduling and task integrity.
- Define explicit handling for cross-project tags, dependencies, Today ordering, repeat configurations, archived tasks and shared references. Do not include unrelated tasks simply because they share a tag.
- Include synced plugin records only for explicitly selected plugin IDs. Preserve local-only plugin preferences, credentials and plugin installation decisions on the device.
- Filter before serialization and encryption. Filtering the UI after downloading the complete workspace exposes excluded data to the target device.

## Bidirectional reconciliation

Maintain independent delivery acknowledgment and causal state for each target. Filtered snapshots, incremental operations, archive partitions and recovery snapshots must use the same scope. A target may write only entities within its authorized scope. Changes that cross project boundaries require an explicit mapping policy.

Changing scope requires a new revision and reconciliation: adding a project imports its current state, and removing a project revokes its target access without deleting the source project. Old queued operations from a superseded scope must be rejected. Removing a project from a target cannot revoke copies that the target previously exported or backed up.

Scoped field reconciliation now has a tested client-side foundation. It derives batches from projected snapshots, validates the target and scope revision, checks a per-target delivery cursor and prepares existing operation-log field patches against current project membership. Disjoint field changes can be applied without overwriting excluded records. Overlapping changes, stale revisions, and unsupported structural changes stop the batch. The remaining transport integration must use the delivery journal, commit batches durably, handle structural changes and scope transitions, and converge conflicts before exposing scoped data.

The device-local delivery journal now persists separate inbound and outbound sequences per target and revision. Pending messages are encrypted with the target key before writing and retained until the matching acknowledgement commits. Receiving the latest committed message again is idempotent, and a scope revision cannot advance while a delivery is pending. Integration with the operation-log apply and transport paths must serialize delivery per target and acknowledge only after durable application; selective requests remain disabled until that integration and structural reconciliation are verified.

Scoped task-tree reconciliation now prepares native create, delete, reparent, project-move and ordering operations. Both graph endpoints must have valid project/root/parent membership. Deleting a task requires its current content to match the sender's baseline, and structural conflicts in an affected project stop the batch. Independent changes in other selected projects and shared tag members from excluded projects are preserved. Cross-scope moves, archive transitions, newly created tasks with unsupported dependent metadata, and reparenting with unresolved tracked parent time remain blocked. These require explicit ownership or dependency policies before scoped transports can be enabled.

## Required focused tests

- Personal and work projects coexist locally, but the Work-only target never receives Personal entities in a snapshot, operation tail, archive or recovery file.
- A project with deeply nested tasks, tags, recurrence and notes synchronizes within the selected scope.
- An excluded plugin's records never reach the target, and included plugin changes propagate in both directions.
- Add and remove a project from an existing target while either device is offline, then reconnect without deleting source data or resurrecting removed target records.
- Two targets edit an included project concurrently, and their changes converge while excluded projects remain private.
- A stale target credential or scope revision cannot request another scope or its full profile snapshot.
