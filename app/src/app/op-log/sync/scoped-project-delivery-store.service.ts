import { inject, Injectable, OnDestroy } from '@angular/core';
import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { OperationEncryptionService } from './operation-encryption.service';
import {
  ProjectSyncScope,
  ScopedProjectChangeBatch,
  ScopedProjectCursor,
} from './scoped-project-reconciliation';

const DB_NAME = 'METIS_SCOPED_DELIVERY';
const STORE_NAME = 'targets';

export interface ScopedDeliveryEnvelope extends ScopedProjectCursor {
  messageId: string;
  ciphertext: string;
}

interface DeliveryDirection {
  sequence: number;
  lastAcknowledgedMessageId?: string;
  pending?: ScopedDeliveryEnvelope;
}

export interface ScopedDeliveryState {
  targetId: string;
  revision: number;
  scopeFingerprint: string;
  inbound: DeliveryDirection;
  outbound: DeliveryDirection;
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

const fingerprint = async (scope: ProjectSyncScope): Promise<string> => {
  if (
    !/^[a-f0-9]{32}$/.test(scope.targetId) ||
    !Number.isSafeInteger(scope.revision) ||
    scope.revision < 1 ||
    new Set(scope.projectIds).size !== scope.projectIds.length ||
    scope.projectIds.some((id) => typeof id !== 'string' || !id.length)
  ) {
    throw new Error('Invalid delivery scope');
  }
  return hash(JSON.stringify([...scope.projectIds].sort()));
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

  /** Enqueue exactly one next batch. Its encrypted bytes are retained on retry,
   * and a concurrent sender cannot replace an already-staged delivery. */
  async stageOutbound(
    scope: ProjectSyncScope,
    batch: ScopedProjectChangeBatch,
    targetKey: string,
  ): Promise<ScopedDeliveryEnvelope> {
    assertScope(scope, batch);
    if (!targetKey) throw new Error('Target encryption key is required');
    const ciphertext = await this._encryption.encryptPayload(batch, targetKey);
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
      direction.pending = envelope;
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
    envelope: ScopedDeliveryEnvelope,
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
      delivery.sequence = envelope.sequence;
      delivery.lastAcknowledgedMessageId = envelope.messageId;
      delete delivery.pending;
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
    if (previous.targetId !== next.targetId || next.revision !== previous.revision + 1)
      throw new Error('Invalid scope revision transition');
    return this._update(
      previous,
      (state) => {
        if (state.revision === next.revision) return state;
        if (state.inbound.pending || state.outbound.pending)
          throw new Error('Cannot change scope while deliveries are pending');
        const replacement = emptyState(next, nextFingerprint);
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
