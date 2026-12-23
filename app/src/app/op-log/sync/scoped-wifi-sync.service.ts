import { inject, Injectable, Injector } from '@angular/core';
import { StateSnapshotService } from '../backup/state-snapshot.service';
import { AppStateSnapshot } from '../core/types/backup.types';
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
  planScopedProjectBootstrap,
  validateInitialProjection,
} from './scoped-project-bootstrap';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';

export interface ScopedWifiSyncResult {
  received: boolean;
  sent: boolean;
  awaitingAcknowledgement: boolean;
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
  async bootstrap(connection: ScopedWifiConnection): Promise<boolean> {
    return this._locks.request(this._lockName(connection), async () => {
      const { scope, targetKey } = connection;
      const state = await this._journal.getState(scope);
      if (connection.role === (connection.bootstrapSource ?? 'phone')) {
        if (state.outboundBaseline) return true;
        let envelope = state.bootstrapPending;
        if (!envelope) {
          await this._flush.flushPendingWrites();
          const snapshot = projectSnapshotForScope(
            await this._snapshots.getStateSnapshotForOperationLogAsync(),
            scope.projectIds,
          );
          validateInitialProjection(scope, snapshot);
          if (snapshot.reminders.length)
            throw new Error('Initial reminder reconciliation is not supported');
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
        await this._applyBootstrap(connection, envelope, staged.snapshot);
      await this._transport.acknowledge(connection, envelope, true);
      return true;
    });
  }

  private async _applyBootstrap(
    connection: ScopedWifiConnection,
    envelope: ScopedDeliveryEnvelope,
    snapshot: AppStateSnapshot,
  ): Promise<void> {
    const { scope, targetKey } = connection;
    validateInitialProjection(scope, snapshot);
    await this._flush.flushPendingWrites();
    const clientId = await this._clientIds.getOrGenerateClientId();
    await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
      const release = this._hydration.acquireApplyingRemoteOpsHold();
      try {
        await this._locks.request(LOCK_NAMES.TASK_ARCHIVE, async () => {
          const clock = (await this._opLog.getVectorClock()) ?? {};
          const current = await this._snapshots.getStateSnapshotForOperationLogAsync();
          if (!initialProjectionMatches(scope, current, snapshot)) {
            const plan = planScopedProjectBootstrap(
              scope,
              snapshot,
              current,
              clientId,
              clock,
              Date.now(),
            );
            if (plan.operations.length)
              await this._remoteOps.applyNonConflictingOps(plan.operations, true, {
                skipDeferredActionDrain: true,
              });
            await this._archives.saveArchivesAtomic(plan.archiveYoung, plan.archiveOld);
            const after = await this._snapshots.getStateSnapshotForOperationLogAsync();
            if (!initialProjectionMatches(scope, after, snapshot))
              throw new Error(
                'Initial project import did not fully match the selected snapshot',
              );
          }
          await this._journal.commitBootstrap(scope, envelope, snapshot, targetKey);
        });
      } finally {
        release();
        await processDeferredActionsAfterRemoteApply(this._injector, true);
      }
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

  async sync(connection: ScopedWifiConnection): Promise<ScopedWifiSyncResult> {
    return this._locks.request(this._lockName(connection), async () => {
      const { scope, targetKey } = connection;
      if (!(await this._journal.loadBaseline(scope, targetKey)))
        throw new Error('Scoped synchronization requires an agreed project baseline');
      let state = await this._journal.getState(scope);
      let sent = false;
      let received = false;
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
          await this._apply(connection, envelope, staged.batch, state.inbound.sequence);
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
        if (batch.changes.length || batch.taskStructure) {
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
      return { received, sent, awaitingAcknowledgement: !!state.outbound.pending };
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
  ): Promise<void> {
    const { scope } = connection;
    const cursor = { targetId: scope.targetId, revision: scope.revision, sequence };
    await this._flush.flushPendingWrites();
    const clientId = await this._clientIds.getOrGenerateClientId();
    await this._locks.request(LOCK_NAMES.OPERATION_LOG, async () => {
      const release = this._hydration.acquireApplyingRemoteOpsHold();
      try {
        const clock = (await this._opLog.getVectorClock()) ?? {};
        const current = await this._snapshots.getStateSnapshotForOperationLogAsync();
        const plan = planScopedProjectReconciliation(
          scope,
          cursor,
          batch,
          current,
          clientId,
          clock,
          Date.now(),
        );
        const baselineUpdate = await this._journal.prepareInboundBaseline(
          scope,
          batch,
          connection.targetKey,
        );
        if (plan.operations.length) {
          await this._remoteOps.applyNonConflictingOps(plan.operations, true, {
            skipDeferredActionDrain: true,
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
          );
          if (remaining.operations.length)
            throw new Error('Scoped delivery did not fully apply');
        }
        await this._journal.acknowledge(scope, 'inbound', envelope, baselineUpdate);
      } finally {
        release();
        await processDeferredActionsAfterRemoteApply(this._injector, true);
      }
    });
  }

  private _lockName(connection: ScopedWifiConnection): string {
    return `metis_scoped_wifi_${connection.scope.targetId}`;
  }
}
