import { inject, Injectable, OnDestroy } from '@angular/core';
import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { OperationEncryptionService } from './operation-encryption.service';
import { AppStateSnapshot } from '../core/types/backup.types';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import {
  ProjectSyncScope,
  ScopedProjectChangeBatch,
  ScopedProjectCursor,
  rebaseScopedProjection,
} from './scoped-project-reconciliation';

const DB_NAME = 'METIS_SCOPED_DELIVERY';
const STORE_NAME = 'targets';

export interface ScopedDeliveryAcknowledgement extends ScopedProjectCursor {
  messageId: string;
}

export interface ScopedDeliveryEnvelope extends ScopedDeliveryAcknowledgement {
  ciphertext: string;
}

interface DeliveryDirection {
  sequence: number;
  lastAcknowledgedMessageId?: string;
  pending?: ScopedDeliveryEnvelope;
}

export interface ScopedInboundBaselineUpdate {
  previous: string;
  previousPending?: string;
  next: string;
  nextPending?: string;
}

export interface ScopedDeliveryState {
  targetId: string;
  revision: number;
  scopeFingerprint: string;
  inbound: DeliveryDirection;
  outbound: DeliveryDirection;
  outboundBaseline?: string;
  pendingOutboundBaseline?: string;
  bootstrapPending?: ScopedDeliveryEnvelope;
  bootstrapAcknowledged?: string;
}

interface DeliveryDb extends DBSchema {
  [STORE_NAME]: { key: string; value: ScopedDeliveryState };
}

type Direction = 'inbound' | 'outbound';

const hash = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
};

const projectForDelivery = (
  scope: ProjectSyncScope,
  snapshot: AppStateSnapshot,
): ReturnType<typeof projectSnapshotForScope> =>
  projectSnapshotForScope(snapshot, scope.projectIds, scope.pluginIds ?? []);

const fingerprint = async (scope: ProjectSyncScope): Promise<string> => {
  const pluginIds = scope.pluginIds ?? [];
  if (
    !/^[a-f0-9]{32}$/.test(scope.targetId) ||
    !Number.isSafeInteger(scope.revision) ||
    scope.revision < 1 ||
    new Set(scope.projectIds).size !== scope.projectIds.length ||
    scope.projectIds.some((id) => typeof id !== 'string' || !id.length) ||
    new Set(pluginIds).size !== pluginIds.length ||
    pluginIds.some((id) => typeof id !== 'string' || !id.length)
  ) {
    throw new Error('Invalid delivery scope');
  }
  return hash(
    JSON.stringify({
      projectIds: [...scope.projectIds].sort(),
      pluginIds: [...pluginIds].sort(),
    }),
  );
};

const assertScope = (scope: ProjectSyncScope, cursor: ScopedProjectCursor): void => {
  if (
    scope.targetId !== cursor.targetId ||
    scope.revision !== cursor.revision ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 1
  )
    throw new Error('Invalid scoped delivery identity');
};

const emptyState = (
  scope: ProjectSyncScope,
  scopeFingerprint: string,
): ScopedDeliveryState => ({
  targetId: scope.targetId,
  revision: scope.revision,
  scopeFingerprint,
  inbound: { sequence: 0 },
  outbound: { sequence: 0 },
});

/** Device-local delivery journal. Pending payloads are encrypted with the target
 * key before any write. The database lives in the current Metis profile and is
 * outside the synchronized operation log or backup snapshots. */
@Injectable({ providedIn: 'root' })
export class ScopedProjectDeliveryStoreService implements OnDestroy {
  private readonly _encryption = inject(OperationEncryptionService);
  private _dbPromise?: Promise<IDBPDatabase<DeliveryDb>>;

  async getState(scope: ProjectSyncScope): Promise<ScopedDeliveryState> {
    return this._update(scope, (state) => state);
  }

  /** Keep the exact first projected snapshot until the receiver acknowledges it. */
  async stageBootstrapSource(
    scope: ProjectSyncScope,
    snapshot: AppStateSnapshot,
    targetKey: string,
  ): Promise<ScopedDeliveryEnvelope> {
    const projected = projectForDelivery(scope, snapshot);
    if (projected.project.ids.length !== scope.projectIds.length)
      throw new Error('Initial selection contains an unavailable project');
    const identity = { targetId: scope.targetId, revision: scope.revision, sequence: 1 };
    const ciphertext = await this._encryption.encryptPayload(
      { ...identity, snapshot: projected },
      targetKey,
    );
    const envelope = { ...identity, ciphertext, messageId: await hash(ciphertext) };
    await this._update(scope, (state) => {
      if (
        state.outboundBaseline ||
        state.bootstrapPending ||
        state.inbound.sequence ||
        state.outbound.sequence ||
        state.inbound.pending ||
        state.outbound.pending
      )
        throw new Error('Initial delivery already started');
      state.bootstrapPending = envelope;
    });
    return envelope;
  }

  async decodeBootstrap(
    scope: ProjectSyncScope,
    envelope: ScopedDeliveryEnvelope,
    targetKey: string,
  ): Promise<AppStateSnapshot> {
    assertScope(scope, envelope);
    if (
      envelope.sequence !== 1 ||
      (await hash(envelope.ciphertext)) !== envelope.messageId
    )
      throw new Error('Invalid initial delivery');
    const packet = await this._encryption.decryptPayload<
      ScopedProjectCursor & { snapshot: AppStateSnapshot }
    >(envelope.ciphertext, targetKey);
    assertScope(scope, packet);
    if (packet.sequence !== 1 || !packet.snapshot)
      throw new Error('Invalid encrypted initial snapshot');
    return packet.snapshot;
  }

  async stageBootstrapReceiver(
    scope: ProjectSyncScope,
    envelope: ScopedDeliveryEnvelope,
    targetKey: string,
  ): Promise<{ snapshot: AppStateSnapshot; committed: boolean }> {
    const snapshot = await this.decodeBootstrap(scope, envelope, targetKey);
    const committed = await this._update(scope, (state) => {
      if (state.bootstrapAcknowledged === envelope.messageId && state.outboundBaseline)
        return true;
      if (
        state.outboundBaseline ||
        state.inbound.pending ||
        state.outbound.pending ||
        state.inbound.sequence ||
        state.outbound.sequence ||
        (state.bootstrapPending &&
          state.bootstrapPending.messageId !== envelope.messageId)
      )
        throw new Error('Conflicting initial delivery');
      state.bootstrapPending = {
        targetId: envelope.targetId,
        revision: envelope.revision,
        sequence: 1,
        messageId: envelope.messageId,
        ciphertext: envelope.ciphertext,
      };
      return false;
    });
    return { snapshot, committed };
  }

  async commitBootstrap(
    scope: ProjectSyncScope,
    envelope: ScopedDeliveryAcknowledgement,
    agreed: AppStateSnapshot,
    targetKey: string,
  ): Promise<void> {
    assertScope(scope, envelope);
    const projected = projectForDelivery(scope, agreed);
    if (projected.project.ids.length !== scope.projectIds.length)
      throw new Error('Initial baseline is incomplete');
    const encrypted = await this._encryption.encryptPayload(projected, targetKey);
    await this._update(scope, (state) => {
      if (state.bootstrapAcknowledged === envelope.messageId && state.outboundBaseline)
        return;
      if (
        state.bootstrapPending?.messageId !== envelope.messageId ||
        envelope.sequence !== 1 ||
        state.outboundBaseline
      )
        throw new Error('Initial acknowledgement does not match pending snapshot');
      state.outboundBaseline = encrypted;
      state.bootstrapAcknowledged = envelope.messageId;
      delete state.bootstrapPending;
    });
  }

  /** Called only once both devices have established the same scoped baseline. */
  async initializeBaseline(
    scope: ProjectSyncScope,
    agreed: AppStateSnapshot,
    targetKey: string,
  ): Promise<void> {
    if (!targetKey) throw new Error('Target encryption key is required');
    const projected = projectForDelivery(scope, agreed);
    if (
      projected.project.ids.length !== scope.projectIds.length ||
      scope.projectIds.some((id) => !projected.project.entities[id])
    )
      throw new Error('Scoped baseline is missing a selected project');
    const encrypted = await this._encryption.encryptPayload(projected, targetKey);
    await this._update(scope, (state) => {
      if (
        state.outboundBaseline ||
        state.bootstrapPending ||
        state.inbound.pending ||
        state.outbound.pending ||
        state.inbound.sequence ||
        state.outbound.sequence
      )
        throw new Error('Scoped baseline is already established or delivery has started');
      state.outboundBaseline = encrypted;
    });
  }

  async loadBaseline(
    scope: ProjectSyncScope,
    targetKey: string,
  ): Promise<AppStateSnapshot | undefined> {
    const state = await this.getState(scope);
    return state.outboundBaseline
      ? this._encryption.decryptPayload<AppStateSnapshot>(
          state.outboundBaseline,
          targetKey,
        )
      : undefined;
  }

  /** Rebase both acknowledged and in-flight outbound checkpoints on the same
   * inbound change. The journal commits them atomically with the inbound ack. */
  async prepareInboundBaseline(
    scope: ProjectSyncScope,
    batch: ScopedProjectChangeBatch,
    targetKey: string,
    verifyRebased?: (baseline: AppStateSnapshot) => void,
  ): Promise<ScopedInboundBaselineUpdate> {
    const state = await this.getState(scope);
    if (!state.outboundBaseline) throw new Error('Scoped baseline is unavailable');
    const rebase = async (encrypted: string): Promise<string> => {
      const previous = await this._encryption.decryptPayload<AppStateSnapshot>(
        encrypted,
        targetKey,
      );
      const rebased = rebaseScopedProjection(scope, previous, batch);
      verifyRebased?.(rebased);
      return this._encryption.encryptPayload(rebased, targetKey);
    };
    return {
      previous: state.outboundBaseline,
      previousPending: state.pendingOutboundBaseline,
      next: await rebase(state.outboundBaseline),
      ...(state.pendingOutboundBaseline
        ? { nextPending: await rebase(state.pendingOutboundBaseline) }
        : {}),
    };
  }

  /** Enqueue exactly one next batch. Its encrypted bytes are retained on retry,
   * and a concurrent sender cannot replace an already-staged delivery. */
  async stageOutbound(
    scope: ProjectSyncScope,
    batch: ScopedProjectChangeBatch,
    targetKey: string,
    checkpoint?: AppStateSnapshot,
  ): Promise<ScopedDeliveryEnvelope> {
    assertScope(scope, batch);
    if (!targetKey) throw new Error('Target encryption key is required');
    const ciphertext = await this._encryption.encryptPayload(batch, targetKey);
    const encryptedCheckpoint = checkpoint
      ? await this._encryption.encryptPayload(
          projectForDelivery(scope, checkpoint),
          targetKey,
        )
      : undefined;
    const envelope: ScopedDeliveryEnvelope = {
      targetId: batch.targetId,
      revision: batch.revision,
      sequence: batch.sequence,
      ciphertext,
      messageId: await hash(ciphertext),
    };
    return this._update(scope, (state) => {
      const direction = state.outbound;
      if (direction.pending || envelope.sequence !== direction.sequence + 1)
        throw new Error('Outbound delivery is already pending or out of sequence');
      if (!!state.outboundBaseline !== !!encryptedCheckpoint)
        throw new Error('Scoped delivery baseline checkpoint is required');
      direction.pending = envelope;
      if (encryptedCheckpoint) state.pendingOutboundBaseline = encryptedCheckpoint;
      return envelope;
    });
  }

  /** Authenticate received content before journaling it. A retry of an applied
   * delivery can be acknowledged without applying it again. */
  async stageInbound(
    scope: ProjectSyncScope,
    envelope: ScopedDeliveryEnvelope,
    targetKey: string,
  ): Promise<
    { status: 'pending'; batch: ScopedProjectChangeBatch } | { status: 'acknowledged' }
  > {
    assertScope(scope, envelope);
    if (!targetKey || (await hash(envelope.ciphertext)) !== envelope.messageId)
      throw new Error('Invalid encrypted delivery');
    const batch = await this._encryption.decryptPayload<ScopedProjectChangeBatch>(
      envelope.ciphertext,
      targetKey,
    );
    assertScope(scope, batch);
    if (batch.sequence !== envelope.sequence || !Array.isArray(batch.changes))
      throw new Error('Encrypted delivery metadata does not match');
    return this._update(scope, (state) => {
      const direction = state.inbound;
      if (
        direction.sequence === envelope.sequence &&
        direction.lastAcknowledgedMessageId === envelope.messageId
      ) {
        return { status: 'acknowledged' as const };
      }
      if (
        envelope.sequence !== direction.sequence + 1 ||
        (direction.pending && direction.pending.messageId !== envelope.messageId)
      ) {
        throw new Error('Inbound delivery is already pending or out of sequence');
      }
      direction.pending = {
        targetId: envelope.targetId,
        revision: envelope.revision,
        sequence: envelope.sequence,
        messageId: envelope.messageId,
        ciphertext: envelope.ciphertext,
      };
      return { status: 'pending' as const, batch };
    });
  }

  /** Advance only after the sender receives its acknowledgement or the receiver
   * has durably applied the operation plan. Retrying the latest ack is harmless. */
  async acknowledge(
    scope: ProjectSyncScope,
    direction: Direction,
    envelope: ScopedDeliveryAcknowledgement,
    inboundBaseline?: ScopedInboundBaselineUpdate,
  ): Promise<ScopedDeliveryState> {
    assertScope(scope, envelope);
    return this._update(scope, (state) => {
      const delivery = state[direction];
      if (
        delivery.sequence === envelope.sequence &&
        delivery.lastAcknowledgedMessageId === envelope.messageId
      )
        return state;
      if (
        delivery.pending?.sequence !== envelope.sequence ||
        delivery.pending.messageId !== envelope.messageId
      )
        throw new Error('Delivery acknowledgement does not match the pending message');
      if (direction === 'inbound' && state.outboundBaseline) {
        if (
          !inboundBaseline ||
          state.outboundBaseline !== inboundBaseline.previous ||
          state.pendingOutboundBaseline !== inboundBaseline.previousPending ||
          !!state.pendingOutboundBaseline !== !!inboundBaseline.nextPending
        )
          throw new Error('Scoped delivery baseline changed before acknowledgement');
        state.outboundBaseline = inboundBaseline.next;
        if (inboundBaseline.nextPending)
          state.pendingOutboundBaseline = inboundBaseline.nextPending;
      }
      delivery.sequence = envelope.sequence;
      delivery.lastAcknowledgedMessageId = envelope.messageId;
      delete delivery.pending;
      if (direction === 'outbound' && state.pendingOutboundBaseline) {
        state.outboundBaseline = state.pendingOutboundBaseline;
        delete state.pendingOutboundBaseline;
      }
      return state;
    });
  }

  /** Once the previous scope has been reconciled, start independent sequences
   * for the next revision. A stale caller cannot reopen the superseded scope. */
  async advanceRevision(
    previous: ProjectSyncScope,
    next: ProjectSyncScope,
  ): Promise<ScopedDeliveryState> {
    const nextFingerprint = await fingerprint(next);
    if (previous.targetId !== next.targetId || next.revision <= previous.revision)
      throw new Error('Invalid scope revision transition');
    return this._update(
      previous,
      (state) => {
        if (state.revision === next.revision) return state;
        if (state.inbound.pending || state.outbound.pending || state.bootstrapPending)
          throw new Error('Cannot change scope while deliveries are pending');
        const replacement = emptyState(next, nextFingerprint);
        delete state.outboundBaseline;
        delete state.pendingOutboundBaseline;
        delete state.bootstrapAcknowledged;
        Object.assign(state, replacement);
        return state;
      },
      { revision: next.revision, scopeFingerprint: nextFingerprint },
    );
  }

  ngOnDestroy(): void {
    const promise = this._dbPromise;
    this._dbPromise = undefined;
    void promise?.then(
      (db) => db.close(),
      () => undefined,
    );
  }

  private async _update<T>(
    scope: ProjectSyncScope,
    mutate: (state: ScopedDeliveryState) => T,
    completedTransition?: { revision: number; scopeFingerprint: string },
  ): Promise<T> {
    const scopeFingerprint = await fingerprint(scope);
    const tx = (await this._db()).transaction(STORE_NAME, 'readwrite');
    try {
      const stored = await tx.store.get(scope.targetId);
      if (!stored && completedTransition)
        throw new Error('No previous delivery scope to advance');
      const state = stored ?? emptyState(scope, scopeFingerprint);
      const matchesCurrent =
        state.revision === scope.revision && state.scopeFingerprint === scopeFingerprint;
      const matchesCompletedTransition =
        completedTransition !== undefined &&
        state.revision === completedTransition.revision &&
        state.scopeFingerprint === completedTransition.scopeFingerprint;
      if (
        state.targetId !== scope.targetId ||
        (!matchesCurrent && !matchesCompletedTransition)
      )
        throw new Error(
          'Delivery scope is stale or differs from the registered revision',
        );
      const result = mutate(state);
      await tx.store.put(state);
      await tx.done;
      return result;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* Already aborted. */
      }
      await tx.done.catch(() => undefined);
      throw error;
    }
  }

  private _db(): Promise<IDBPDatabase<DeliveryDb>> {
    if (!this._dbPromise) {
      this._dbPromise = openDB<DeliveryDb>(DB_NAME, 1, {
        upgrade: (db) => db.createObjectStore(STORE_NAME, { keyPath: 'targetId' }),
        terminated: () => {
          this._dbPromise = undefined;
        },
        blocking: () => this.ngOnDestroy(),
      }).catch((error) => {
        this._dbPromise = undefined;
        throw error;
      });
    }
    return this._dbPromise;
  }
}
