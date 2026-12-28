import { deepEqual } from '@sp/sync-core';
import { inject, Injectable, Injector } from '@angular/core';
import { StateSnapshotService } from '../backup/state-snapshot.service';
import { AppStateSnapshot } from '../core/types/backup.types';
import { withDefaultModelSlices } from '../model/model-config';
import {
  ScopedProjectDeliveryStoreService,
  ScopedDeliveryEnvelope,
} from './scoped-project-delivery-store.service';
import {
  ScopedWifiConnection,
  ScopedWifiTransportService,
} from './scoped-wifi-transport.service';
import {
  createScopedProjectChangeBatch,
  planScopedProjectReconciliation,
  ScopedConflictError,
  ScopedConflictItem,
  ScopedConflictResolution,
  ScopedProjectChangeBatch,
} from './scoped-project-reconciliation';
import { LockService } from './lock.service';
import { LOCK_NAMES } from '../core/operation-log.const';
import { OperationWriteFlushService } from './operation-write-flush.service';
import { CLIENT_ID_PROVIDER } from '../util/client-id.provider';
import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { RemoteOpsProcessingService } from './remote-ops-processing.service';
import { HydrationStateService } from '../apply/hydration-state.service';
import { processDeferredActionsAfterRemoteApply } from './process-deferred-actions-flush.util';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import {
  initialProjectionMatches,
  normalizeBootstrapReminders,
  planScopedProjectBootstrap,
  validateInitialProjection,
} from './scoped-project-bootstrap';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import { planTargetScopeRemoval } from './scoped-scope-revision';
import {
  applyScopedArchiveTransition,
  scopedArchiveOperation,
} from './scoped-archive-transitions';

export type ScopedConflictResolver = (
  conflicts: ScopedConflictItem[],
) => Promise<ScopedConflictResolution | false>;

export interface ScopedWifiSyncResult {
  received: boolean;
  sent: boolean;
  awaitingAcknowledgement: boolean;
  conflictKeptLocal?: number;
}

/** Sync a paired, already-reconciled target through its dedicated mailbox.
 * Pairing/bootstrap and scope revision changes must establish a common baseline
 * explicitly. No full-state operation is applied to the normal profile. */
@Injectable({ providedIn: 'root' })
export class ScopedWifiSyncService {
  private readonly _journal = inject(ScopedProjectDeliveryStoreService);
  private readonly _transport = inject(ScopedWifiTransportService);
  private readonly _snapshots = inject(StateSnapshotService);
  private readonly _locks = inject(LockService);
  private readonly _flush = inject(OperationWriteFlushService);
  private readonly _clientIds = inject(CLIENT_ID_PROVIDER);
  private readonly _opLog = inject(OperationLogStoreService);
  private readonly _remoteOps = inject(RemoteOpsProcessingService);
  private readonly _hydration = inject(HydrationStateService);
  private readonly _injector = inject(Injector);
  private readonly _archives = inject(ArchiveDbAdapter);

  /** The first source publishes one immutable, projected snapshot. The other
   * endpoint imports it additively and acknowledges only after verification. */
  async bootstrap(
    connection: ScopedWifiConnection,
    onConflict?: ScopedConflictResolver,
  ): Promise<boolean> {
    return this._locks.request(this._lockName(connection), async () => {
      const { scope, targetKey, previousScope } = connection;
      // A phone-initiated revision reaches Windows via target discovery. Advance
      // its old journal before opening the new mailbox, including on a retry.
      const state =
        connection.role === 'pc' && previousScope
          ? await this._journal.advanceRevision(previousScope, scope)
          : await this._journal.getState(scope);
      if (connection.role === (connection.bootstrapSource ?? 'phone')) {
        if (state.outboundBaseline) return true;
        let envelope = state.bootstrapPending;
        if (!envelope) {
          await this._flush.flushPendingWrites();
          const normalized = normalizeBootstrapReminders(
            scope,
            await this._snapshots.getStateSnapshotForOperationLogAsync(),
          );
          const snapshot = projectSnapshotForScope(
            normalized,
            scope.projectIds,
            scope.pluginIds ?? [],
          );
          validateInitialProjection(scope, snapshot);
          envelope = await this._journal.stageBootstrapSource(scope, snapshot, targetKey);
        }
        await this._transport.publish(connection, envelope, true);
        const acknowledgement = await this._transport.readAcknowledgement(
          connection,
          true,
        );
        if (!acknowledgement) return false;
        const agreed = await this._journal.decodeBootstrap(scope, envelope, targetKey);
        await this._journal.commitBootstrap(scope, acknowledgement, agreed, targetKey);
        return true;
      }
      const envelope =
        (await this._transport.receive(connection, true)) ?? state.bootstrapPending;
      if (!envelope) return !!state.outboundBaseline;
      const staged = await this._journal.stageBootstrapReceiver(
        scope,
        envelope,
        targetKey,
      );
      if (!staged.committed)
        await this._applyBootstrap(connection, envelope, staged.snapshot, onConflict);
      await this._transport.acknowledge(connection, envelope, true);
      return true;
    });
  }

  private async _applyBootstrap(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
    snapshot: AppStateSnapshot,
    onConflict?: ScopedConflictResolver,
  ): Promise<void> {
    const { scope, targetKey } = connection;
    validateInitialProjection(scope, snapshot);
    await this._flush.flushPendingWrites();
    const clientId = await this._clientIds.getOrGenerateClientId();
    await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
      const release = this._hydration.acquireApplyingRemoteOpsHold();
      try {
        const imported = await this._locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
          const clock = (await this._opLog.getVectorClock()) ?? {};
          const current = await this._snapshots.getStateSnapshotForOperationLogAsync();
          if (initialProjectionMatches(scope, current, snapshot)) return false;
          const prepare = (
            choice?: ScopedConflictResolution,
          ): ReturnType<typeof planScopedProjectBootstrap> =>
            planScopedProjectBootstrap(
              scope,
              snapshot,
              current,
              clientId,
              clock,
              Date.now(),
              choice,
            );
          let plan: ReturnType<typeof planScopedProjectBootstrap>;
          try {
            plan = prepare();
          } catch (error) {
            if (!(error instanceof ScopedConflictError) || !onConflict) throw error;
            const choice = await onConflict(error.conflicts);
            if (!choice)
              throw new Error(
                'Initial sync paused. Choose Sync now to resolve the conflict.',
              );
            plan = prepare(choice);
          }
          if (plan.operations.length)
            await this._remoteOps.applyNonConflictingOps(plan.operations, true, {
              skipDeferredActionDrain: true,
              uploadAfterApply: connection.role === 'phone',
            });
          await this._archives.saveArchivesAtomic(plan.archiveYoung, plan.archiveOld);
          const after = await this._snapshots.getStateSnapshotForOperationLogAsync();
          if (!initialProjectionMatches(scope, after, plan.expected))
            throw new Error(
              'Initial project import did not fully match the selected snapshot',
            );
          return true;
        });
        if (imported && connection.role === 'phone') {
          const source = withDefaultModelSlices(snapshot);
          const archived = (['archiveYoung', 'archiveOld'] as const).flatMap((tier) =>
            Object.values(source[tier].task.entities).map((task) => ({
              tier,
              task: task!,
            })),
          );
          if (archived.length) {
            const op = scopedArchiveOperation(
              scope.projectIds,
              { archived, restored: [], movedBetweenTiers: [] },
              clientId,
              (await this._opLog.getVectorClock()) ?? {},
              Date.now(),
            );
            await this._remoteOps.applyNonConflictingOps([op], true, {
              skipDeferredActionDrain: true,
              uploadAfterApply: true,
            });
          }
        }
        // The source has this exact baseline. Local choices are sent as normal
        // outbound changes, so neither endpoint silently diverges.
        await this._journal.commitBootstrap(scope, envelope, snapshot, targetKey);
      } finally {
        release();
        await processDeferredActionsAfterRemoteApply(this._injector, true);
      }
    });
  }

  async assertCanReviseScope(connection: ScopedWifiConnection): Promise<void> {
    return this._locks.request(this._lockName(connection), async () => {
      const state = await this._journal.getState(connection.scope);
      if (state.inbound.pending || state.outbound.pending || state.bootstrapPending) {
        throw new Error('Cannot change scope while deliveries are pending');
      }
    });
  }

  async reviseScope(
    connection: ScopedWifiConnection,
    nextScope: ScopedWifiConnection['scope'],
    applyRemovalOnTarget = false,
  ): Promise<void> {
    return this._locks.request(this._lockName(connection), async () => {
      if (!nextScope.projectIds.length) {
        throw new Error('Select at least one project for the revised scope');
      }
      const state = await this._journal.getState(connection.scope);
      if (state.inbound.pending || state.outbound.pending || state.bootstrapPending) {
        throw new Error('Cannot change scope while deliveries are pending');
      }
      if (applyRemovalOnTarget && connection.role === 'phone') {
        await this._flush.flushPendingWrites();
        const clientId = await this._clientIds.getOrGenerateClientId();
        await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
          const release = this._hydration.acquireApplyingRemoteOpsHold();
          try {
            await this._locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
              const clock = (await this._opLog.getVectorClock()) ?? {};
              const current =
                await this._snapshots.getStateSnapshotForOperationLogAsync();
              const removal = planTargetScopeRemoval(
                current,
                connection.scope,
                nextScope,
                clientId,
                clock,
                Date.now(),
              );
              if (removal.operations.length) {
                await this._remoteOps.applyNonConflictingOps(removal.operations, true, {
                  skipDeferredActionDrain: true,
                });
              }
              await this._archives.saveArchivesAtomic(
                removal.archiveYoung,
                removal.archiveOld,
              );
            });
          } finally {
            release();
            await processDeferredActionsAfterRemoteApply(this._injector, true);
          }
        });
      }
      await this._journal.advanceRevision(connection.scope, nextScope);
    });
  }

  async establishBaseline(
    connection: ScopedWifiConnection,
    agreed: AppStateSnapshot,
  ): Promise<void> {
    return this._locks.request(this._lockName(connection), () =>
      this._journal.initializeBaseline(connection.scope, agreed, connection.targetKey),
    );
  }

  async sync(
    connection: ScopedWifiConnection,
    onConflict?: ScopedConflictResolver,
  ): Promise<ScopedWifiSyncResult> {
    return this._locks.request(this._lockName(connection), async () => {
      const { scope, targetKey } = connection;
      if (!(await this._journal.loadBaseline(scope, targetKey)))
        throw new Error('Scoped synchronization requires an agreed project baseline');
      let state = await this._journal.getState(scope);
      let sent = false;
      let received = false;
      let conflictKeptLocal = 0;
      if (state.outbound.pending) {
        await this._send(connection, state.outbound.pending);
        sent = true;
      }

      const remote = await this._transport.receive(connection);
      state = await this._journal.getState(scope);
      if (remote || state.inbound.pending) {
        const envelope = remote ?? state.inbound.pending!;
        const staged = await this._journal.stageInbound(scope, envelope, targetKey);
        if (staged.status === 'pending') {
          const applied = await this._apply(
            connection,
            envelope,
            staged.batch,
            state.inbound.sequence,
            onConflict,
          );
          conflictKeptLocal = applied.conflictKeptLocal;
          received = true;
        }
        // The journal is already committed when this request runs. If its reply
        // is lost, the remote can redeliver and receive the same acknowledgement.
        await this._transport.acknowledge(connection, envelope);
      }

      state = await this._journal.getState(scope);
      if (!state.outbound.pending) {
        const baseline = await this._journal.loadBaseline(scope, targetKey);
        if (!baseline) throw new Error('Scoped baseline is unavailable');
        await this._flush.flushPendingWrites();
        const checkpoint = await this._snapshots.getStateSnapshotForOperationLogAsync();
        const batch = createScopedProjectChangeBatch(
          scope,
          {
            targetId: scope.targetId,
            revision: scope.revision,
            sequence: state.outbound.sequence,
          },
          baseline,
          checkpoint,
        );
        if (
          batch.changes.length ||
          batch.taskStructure ||
          batch.archiveTransition ||
          batch.pluginChanges ||
          batch.crossScopeMoves
        ) {
          const envelope = await this._journal.stageOutbound(
            scope,
            batch,
            targetKey,
            checkpoint,
          );
          await this._send(connection, envelope);
          sent = true;
        }
      }
      state = await this._journal.getState(scope);
      return {
        received,
        sent,
        awaitingAcknowledgement: !!state.outbound.pending,
        ...(conflictKeptLocal ? { conflictKeptLocal } : {}),
      };
    });
  }

  private async _send(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
  ): Promise<void> {
    await this._transport.publish(connection, envelope);
    const ack = await this._transport.readAcknowledgement(connection);
    if (ack && ack.sequence >= envelope.sequence) {
      await this._journal.acknowledge(connection.scope, 'outbound', ack);
    }
  }

  private async _apply(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
    batch: ScopedProjectChangeBatch,
    sequence: number,
    onConflict?: ScopedConflictResolver,
  ): Promise<{ conflictKeptLocal: number }> {
    const { scope } = connection;
    const cursor = { targetId: scope.targetId, revision: scope.revision, sequence };
    await this._flush.flushPendingWrites();
    const clientId = await this._clientIds.getOrGenerateClientId();
    return this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
      const release = this._hydration.acquireApplyingRemoteOpsHold();
      try {
        const clock = (await this._opLog.getVectorClock()) ?? {};
        const current = await this._snapshots.getStateSnapshotForOperationLogAsync();
        let conflictResolution: ScopedConflictResolution | undefined;
        let conflictKeptLocal = 0;
        let plan: ReturnType<typeof planScopedProjectReconciliation>;
        try {
          plan = planScopedProjectReconciliation(
            scope,
            cursor,
            batch,
            current,
            clientId,
            clock,
            Date.now(),
          );
        } catch (error) {
          if (!(error instanceof ScopedConflictError) || !onConflict) throw error;
          const choice = await onConflict(error.conflicts);
          if (!choice) {
            throw new Error('Sync cancelled to resolve conflict later.');
          }
          conflictResolution = choice;
          if (choice === 'USE_LOCAL') conflictKeptLocal = error.conflicts.length;
          plan = planScopedProjectReconciliation(
            scope,
            cursor,
            batch,
            current,
            clientId,
            clock,
            Date.now(),
            conflictResolution,
          );
        }
        const baselineUpdate = await this._journal.prepareInboundBaseline(
          scope,
          batch,
          connection.targetKey,
          conflictResolution === 'USE_LOCAL' && batch.archiveTransition
            ? (rebased) => {
                // Keep Local needs a representable return delivery. A deleted archive
                // entry, for example, cannot be recreated by the scoped protocol.
                try {
                  createScopedProjectChangeBatch(scope, cursor, rebased, current);
                } catch (error) {
                  const reason =
                    error instanceof Error ? error.message : 'Unsupported change';
                  throw new Error(
                    `Cannot send the local archive changes back. The incoming delivery is still pending. ${reason}`,
                  );
                }
              }
            : undefined,
        );
        const transition =
          conflictResolution === 'USE_LOCAL' ? undefined : batch.archiveTransition;
        if (
          transition &&
          connection.role === 'phone' &&
          !this._archivesMatch(current, scope.projectIds, transition)
        ) {
          plan.operations.push(
            scopedArchiveOperation(
              scope.projectIds,
              transition,
              clientId,
              plan.operations.at(-1)?.vectorClock ?? clock,
              Date.now(),
            ),
          );
        }
        if (plan.operations.length) {
          await this._remoteOps.applyNonConflictingOps(plan.operations, true, {
            skipDeferredActionDrain: true,
            uploadAfterApply: connection.role === 'phone',
          });
          const after = await this._snapshots.getStateSnapshotForOperationLogAsync();
          const remaining = planScopedProjectReconciliation(
            scope,
            cursor,
            batch,
            after,
            clientId,
            clock,
            Date.now(),
            conflictResolution,
          );
          if (remaining.operations.length)
            throw new Error('Scoped delivery did not fully apply');
        }
        if (transition) {
          await this._locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
            let stored = await this._snapshots.getStateSnapshotForOperationLogAsync();
            if (
              connection.role === 'pc' &&
              !this._archivesMatch(stored, scope.projectIds, transition)
            ) {
              const merged = applyScopedArchiveTransition(
                withDefaultModelSlices(stored),
                scope.projectIds,
                transition,
              );
              await this._archives.saveArchivesAtomic(
                merged.archiveYoung,
                merged.archiveOld,
              );
              stored = await this._snapshots.getStateSnapshotForOperationLogAsync();
            }
            if (!this._archivesMatch(stored, scope.projectIds, transition)) {
              throw new Error('Scoped archive delivery did not fully apply');
            }
          });
        }
        await this._journal.acknowledge(scope, 'inbound', envelope, baselineUpdate);
        return { conflictKeptLocal };
      } finally {
        release();
        await processDeferredActionsAfterRemoteApply(this._injector, true);
      }
    });
  }

  private _archivesMatch(
    snapshot: AppStateSnapshot,
    projectIds: readonly string[],
    transition: NonNullable<ScopedProjectChangeBatch['archiveTransition']>,
  ): boolean {
    const current = withDefaultModelSlices(snapshot);
    const expected = applyScopedArchiveTransition(current, projectIds, transition);
    return (
      deepEqual(expected.archiveYoung, current.archiveYoung) &&
      deepEqual(expected.archiveOld, current.archiveOld)
    );
  }

  private _lockName(connection: ScopedWifiConnection): string {
    return `metis_scoped_wifi_${connection.scope.targetId}`;
  }
}
