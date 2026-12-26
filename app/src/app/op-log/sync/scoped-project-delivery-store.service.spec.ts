import { TestBed } from '@angular/core/testing';
import { openDB } from 'idb';
import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { withDefaultModelSlices } from '../model/model-config';
import { OperationEncryptionService } from './operation-encryption.service';
import { ScopedProjectDeliveryStoreService } from './scoped-project-delivery-store.service';
import {
  ProjectSyncScope,
  ScopedProjectChangeBatch,
  createScopedProjectChangeBatch,
} from './scoped-project-reconciliation';

describe('ScopedProjectDeliveryStoreService', () => {
  const scope: ProjectSyncScope = {
    targetId: 'a'.repeat(32),
    revision: 1,
    projectIds: ['work'],
  };
  const otherScope: ProjectSyncScope = {
    targetId: 'b'.repeat(32),
    revision: 1,
    projectIds: ['personal'],
  };
  const targetKey = 'a-test-target-specific-key';
  let store: ScopedProjectDeliveryStoreService;

  const batch = (sequence = 1, target = scope): ScopedProjectChangeBatch => ({
    targetId: target.targetId,
    revision: target.revision,
    sequence,
    changes: [
      {
        entity: 'task',
        id: 'task1',
        field: 'title',
        before: 'Initial',
        after: 'Work private title',
      },
    ],
  });

  const reopen = (): void => {
    store.ngOnDestroy();
    store = TestBed.runInInjectionContext(() => new ScopedProjectDeliveryStoreService());
  };

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [OperationEncryptionService] });
    store = TestBed.runInInjectionContext(() => new ScopedProjectDeliveryStoreService());
  });

  afterEach(() => store.ngOnDestroy());

  it('retains selected add-on records in both baseline paths and acknowledged checkpoints', async () => {
    const selected = { ...scope, pluginIds: ['habits'] };
    const snapshot = {
      ...withDefaultModelSlices({}),
      project: {
        ids: ['work'],
        entities: { work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work' } },
      },
      pluginUserData: [
        { id: 'habits:work', data: 'first' },
        { id: 'private-plugin', data: 'excluded' },
      ],
      pluginMetadata: [
        { id: 'habits', isEnabled: true },
        { id: 'private-plugin', isEnabled: true },
      ],
    };
    const initial = await store.stageBootstrapSource(selected, snapshot, targetKey);
    await store.commitBootstrap(selected, initial, snapshot, targetKey);
    const manual = { ...selected, targetId: otherScope.targetId };
    await store.initializeBaseline(manual, snapshot, targetKey);
    reopen();
    for (const target of [selected, manual]) {
      const baseline = (await store.loadBaseline(target, targetKey))!;
      expect(baseline.pluginUserData).toEqual([snapshot.pluginUserData[0]]);
      expect(baseline.pluginMetadata).toEqual([snapshot.pluginMetadata[0]]);
      const cursor = { targetId: target.targetId, revision: 1, sequence: 0 };
      expect(
        createScopedProjectChangeBatch(target, cursor, baseline, snapshot).pluginChanges,
      ).toBeUndefined();
    }
    const next = {
      ...snapshot,
      pluginUserData: [{ id: 'habits:work', data: 'second' }, snapshot.pluginUserData[1]],
    };
    const cursor = { targetId: selected.targetId, revision: 1, sequence: 0 };
    const changed = createScopedProjectChangeBatch(selected, cursor, snapshot, next);
    const pending = await store.stageOutbound(selected, changed, targetKey, next);
    reopen();
    await store.acknowledge(selected, 'outbound', pending);
    const checkpoint = (await store.loadBaseline(selected, targetKey))!;
    expect(checkpoint.pluginUserData).toEqual([next.pluginUserData[0]]);
    expect(checkpoint.pluginMetadata).toEqual([snapshot.pluginMetadata[0]]);
    const nextCursor = { ...cursor, sequence: 1 };
    expect(
      createScopedProjectChangeBatch(selected, nextCursor, checkpoint, next)
        .pluginChanges,
    ).toBeUndefined();
    const deleted = createScopedProjectChangeBatch(selected, nextCursor, checkpoint, {
      ...next,
      pluginUserData: [],
      pluginMetadata: [],
    });
    expect(deleted.pluginChanges?.userDataDeletes).toEqual(['habits:work']);
    expect(deleted.pluginChanges?.metadataDeletes).toEqual(['habits']);
  });

  it('persists encrypted pending bytes and the acknowledged sequence across connections', async () => {
    const pending = await store.stageOutbound(scope, batch(), targetKey);
    const db = await openDB('METIS_SCOPED_DELIVERY');
    try {
      const raw = await db.get('targets', scope.targetId);
      expect(JSON.stringify(raw)).not.toContain('Work private title');
      expect(JSON.stringify(raw)).not.toContain(targetKey);
    } finally {
      db.close();
    }
    reopen();
    let state = await store.getState(scope);
    expect(state.outbound.pending).toEqual(pending);
    expect(state.outbound.sequence).toBe(0);
    expect(
      await TestBed.inject(OperationEncryptionService).decryptPayload(
        pending.ciphertext,
        targetKey,
      ),
    ).toEqual(batch());
    await store.acknowledge(scope, 'outbound', pending);
    reopen();
    state = await store.getState(scope);
    expect(state.outbound.sequence).toBe(1);
    expect(state.outbound.pending).toBeUndefined();
    expect((await store.acknowledge(scope, 'outbound', pending)).outbound.sequence).toBe(
      1,
    );
    expect((await store.stageOutbound(scope, batch(2), targetKey)).sequence).toBe(2);
  });

  it('independently tracks targets and both directions', async () => {
    const outgoing = await store.stageOutbound(scope, batch(), targetKey);
    const incoming = await store.stageInbound(scope, outgoing, targetKey);
    expect(incoming.status).toBe('pending');
    expect(incoming).toEqual({ status: 'pending', batch: batch() });
    reopen();
    expect((await store.getState(scope)).inbound.pending).toEqual(outgoing);
    expect(await store.stageInbound(scope, outgoing, targetKey)).toEqual(incoming);
    await store.acknowledge(scope, 'inbound', outgoing);
    expect((await store.getState(scope)).outbound.sequence).toBe(0);
    expect((await store.getState(scope)).inbound.sequence).toBe(1);
    expect((await store.getState(otherScope)).inbound.sequence).toBe(0);
    expect((await store.getState(otherScope)).outbound.sequence).toBe(0);
    reopen();
    expect(await store.stageInbound(scope, outgoing, targetKey)).toEqual({
      status: 'acknowledged',
    });
    await expectAsync(store.stageInbound(otherScope, outgoing, targetKey)).toBeRejected();
  });

  it('does not let concurrent senders replace a pending delivery or advance on an invalid acknowledgement', async () => {
    const second = TestBed.runInInjectionContext(
      () => new ScopedProjectDeliveryStoreService(),
    );
    try {
      const results = await Promise.allSettled([
        store.stageOutbound(scope, batch(), targetKey),
        second.stageOutbound(scope, { ...batch(), changes: [] }, targetKey),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled').length).toBe(1);
      const state = await store.getState(scope);
      const pending = state.outbound.pending!;
      await expectAsync(
        store.acknowledge(scope, 'outbound', { ...pending, messageId: 'wrong' }),
      ).toBeRejected();
      await expectAsync(store.stageOutbound(scope, batch(2), targetKey)).toBeRejected();
      expect((await store.getState(scope)).outbound).toEqual(state.outbound);
    } finally {
      second.ngOnDestroy();
    }
  });

  it('rejects tampered messages, a different key, and gaps without recording pending state', async () => {
    const pending = await store.stageOutbound(scope, batch(), targetKey);
    await expectAsync(
      store.stageInbound(
        scope,
        { ...pending, ciphertext: pending.ciphertext + 'x' },
        targetKey,
      ),
    ).toBeRejected();
    await expectAsync(store.stageInbound(scope, pending, 'wrong-key')).toBeRejected();
    await expectAsync(
      store.stageInbound(scope, { ...pending, sequence: 2 }, targetKey),
    ).toBeRejected();
    expect((await store.getState(scope)).inbound).toEqual({ sequence: 0 });
    await expectAsync(
      store.stageOutbound(otherScope, batch(2, otherScope), targetKey),
    ).toBeRejected();
    expect((await store.getState(otherScope)).outbound).toEqual({ sequence: 0 });
  });

  it('binds project selection to the revision and rejects stale writes after advancing it', async () => {
    await expectAsync(
      store.advanceRevision(scope, { ...scope, revision: 2 }),
    ).toBeRejected();
    const pending = await store.stageOutbound(scope, batch(), targetKey);
    const next = { ...scope, revision: 2, projectIds: ['personal'] };
    await expectAsync(
      store.getState({ ...scope, projectIds: ['personal'] }),
    ).toBeRejected();
    await expectAsync(store.advanceRevision(scope, next)).toBeRejected();
    await store.acknowledge(scope, 'outbound', pending);
    const state = await store.advanceRevision(scope, next);
    expect(state.revision).toBe(2);
    expect(state.outbound.sequence).toBe(0);
    expect(state.inbound.sequence).toBe(0);
    reopen();
    expect(await store.advanceRevision(scope, next)).toEqual(state);
    await expectAsync(store.getState(scope)).toBeRejected();
    await expectAsync(store.acknowledge(scope, 'outbound', pending)).toBeRejected();
    expect((await store.stageOutbound(next, batch(1, next), targetKey)).revision).toBe(2);
  });
});
