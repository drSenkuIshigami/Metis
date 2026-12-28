import { TestBed } from '@angular/core/testing';
import { DEFAULT_PROJECT } from '../../features/project/project.const';
import { DEFAULT_TAG, TODAY_TAG } from '../../features/tag/tag.const';
import { DEFAULT_TASK } from '../../features/tasks/task.model';
import { AppDataComplete, withDefaultModelSlices } from '../model/model-config';
import { StateSnapshotService } from '../backup/state-snapshot.service';
import {
  ScopedProjectDeliveryStoreService,
  ScopedDeliveryEnvelope,
} from './scoped-project-delivery-store.service';
import {
  ScopedWifiConnection,
  ScopedWifiTransportService,
} from './scoped-wifi-transport.service';
import { ScopedWifiSyncService } from './scoped-wifi-sync.service';
import { OperationEncryptionService } from './operation-encryption.service';
import { OperationWriteFlushService } from './operation-write-flush.service';
import { CLIENT_ID_PROVIDER } from '../util/client-id.provider';
import { OperationLogStoreService } from '../persistence/operation-log-store.service';
import { RemoteOpsProcessingService } from './remote-ops-processing.service';
import { OperationLogEffects } from '../capture/operation-log.effects';
import { HydrationStateService } from '../apply/hydration-state.service';
import { ArchiveDbAdapter } from '../../core/persistence/archive-db-adapter.service';
import {
  createScopedProjectChangeBatch,
  planScopedProjectReconciliation,
  rebaseScopedProjection,
  ScopedProjectChangeBatch,
} from './scoped-project-reconciliation';
import { ActionType, extractActionPayload } from '../core/operation.types';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';

describe('ScopedWifiSyncService', () => {
  const connection: ScopedWifiConnection = {
    role: 'pc',
    url: 'https://192.168.1.10:2347/',
    password: 'p'.repeat(43),
    targetKey: 'k'.repeat(43),
    scope: {
      targetId: 'a'.repeat(32),
      revision: 1,
      name: 'Work',
      projectIds: ['work'],
      pluginIds: [],
    },
  };
  const { scope, targetKey } = connection;
  let service: ScopedWifiSyncService;
  let journal: ScopedProjectDeliveryStoreService;
  let transport: jasmine.SpyObj<ScopedWifiTransportService>;
  let remoteOps: jasmine.SpyObj<RemoteOpsProcessingService>;
  let current: AppDataComplete;

  const snapshot = (
    title = 'Initial',
    privateTitle = 'Private task',
  ): AppDataComplete => ({
    ...withDefaultModelSlices({}),
    project: {
      ids: ['work', 'personal'],
      entities: {
        work: { ...DEFAULT_PROJECT, id: 'work', title: 'Work', taskIds: ['workTask'] },
        personal: {
          ...DEFAULT_PROJECT,
          id: 'personal',
          title: 'Personal',
          taskIds: ['privateTask'],
        },
      },
    },
    task: {
      ...withDefaultModelSlices({}).task,
      ids: ['workTask', 'privateTask'],
      entities: {
        workTask: {
          ...DEFAULT_TASK,
          id: 'workTask',
          projectId: 'work',
          title,
          created: 1,
        },
        privateTask: {
          ...DEFAULT_TASK,
          id: 'privateTask',
          projectId: 'personal',
          title: privateTitle,
          created: 1,
        },
      },
    },
  });

  const incomingEnvelope = async (
    batch: unknown = createScopedProjectChangeBatch(
      scope,
      { targetId: scope.targetId, revision: scope.revision, sequence: 0 },
      snapshot(),
      snapshot('Remote edit'),
    ),
  ): Promise<ScopedDeliveryEnvelope> => {
    const ciphertext = await TestBed.inject(OperationEncryptionService).encryptPayload(
      batch,
      targetKey,
    );
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(ciphertext),
    );
    return {
      targetId: scope.targetId,
      revision: scope.revision,
      sequence: 1,
      ciphertext,
      messageId: Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join(''),
    };
  };

  beforeEach(() => {
    current = snapshot();
    transport = jasmine.createSpyObj<ScopedWifiTransportService>('transport', [
      'publish',
      'receive',
      'readAcknowledgement',
      'acknowledge',
    ]);
    transport.publish.and.resolveTo();
    transport.receive.and.resolveTo(undefined);
    transport.readAcknowledgement.and.resolveTo(undefined);
    transport.acknowledge.and.resolveTo();
    remoteOps = jasmine.createSpyObj<RemoteOpsProcessingService>('remoteOps', [
      'applyNonConflictingOps',
    ]);
    remoteOps.applyNonConflictingOps.and.callFake(async (operations) => {
      for (const operation of operations) {
        const fields = extractActionPayload(operation.payload);
        current.task.entities[operation.entityId!] = {
          ...current.task.entities[operation.entityId!]!,
          ...fields,
        };
      }
      return [];
    });
    TestBed.configureTestingModule({
      providers: [
        { provide: ScopedWifiTransportService, useValue: transport },
        {
          provide: StateSnapshotService,
          useValue: {
            getStateSnapshotForOperationLogAsync: async (): Promise<AppDataComplete> =>
              structuredClone(current),
          },
        },
        {
          provide: OperationWriteFlushService,
          useValue: { flushPendingWrites: async (): Promise<void> => undefined },
        },
        {
          provide: CLIENT_ID_PROVIDER,
          useValue: { getOrGenerateClientId: async (): Promise<string> => 'local' },
        },
        {
          provide: OperationLogStoreService,
          useValue: {
            getVectorClock: async (): Promise<Record<string, number>> => ({ local: 1 }),
          },
        },
        { provide: RemoteOpsProcessingService, useValue: remoteOps },
        {
          provide: ArchiveDbAdapter,
          useValue: { saveArchivesAtomic: async (): Promise<void> => undefined },
        },
        {
          provide: OperationLogEffects,
          useValue: { processDeferredActions: async (): Promise<void> => undefined },
        },
        {
          provide: HydrationStateService,
          useValue: { acquireApplyingRemoteOpsHold: (): (() => void) => () => undefined },
        },
      ],
    });
    service = TestBed.inject(ScopedWifiSyncService);
    journal = TestBed.inject(ScopedProjectDeliveryStoreService);
  });

  it('does not contact the transport until the target has a common baseline', async () => {
    await expectAsync(service.sync(connection)).toBeRejectedWithError(/baseline/);
    expect(transport.receive).not.toHaveBeenCalled();
    expect(transport.publish).not.toHaveBeenCalled();
  });

  it('retains the exact initial projected snapshot until the receiving device acknowledges it', async () => {
    const source = { ...connection, bootstrapSource: 'pc' as const };
    expect(await service.bootstrap(source)).toBeFalse();
    const envelope = transport.publish.calls.mostRecent().args[1];
    const packet = await TestBed.inject(OperationEncryptionService).decryptPayload<{
      snapshot: AppDataComplete;
    }>(envelope.ciphertext, targetKey);
    expect(packet.snapshot.project.ids).toEqual(['work']);
    expect(packet.snapshot.task.entities['privateTask']).toBeUndefined();
    expect(await journal.loadBaseline(scope, targetKey)).toBeUndefined();
    current = snapshot('Edit while waiting');
    transport.readAcknowledgement.and.resolveTo(envelope);
    expect(await service.bootstrap(source)).toBeTrue();
    expect(transport.publish.calls.mostRecent().args[1]).toEqual(envelope);
    const baseline = (await journal.loadBaseline(scope, targetKey)) as AppDataComplete;
    expect(baseline.task.entities['workTask']?.title).toBe('Initial');
    expect(baseline.task.entities['privateTask']).toBeUndefined();
  });

  it('acknowledges a retried phone import with a new tagged PC task and publishes it once without a conflict', async () => {
    const tagIds = ['team', 'urgent'];
    const dueDay = '2026-01-01';
    current.task.entities['workTask'] = {
      ...current.task.entities['workTask']!,
      tagIds,
      isDone: true,
      doneOn: 2,
      dueDay,
    };
    current.tag = {
      ids: [TODAY_TAG.id, ...tagIds],
      entities: {
        [TODAY_TAG.id]: { ...TODAY_TAG },
        team: { ...DEFAULT_TAG, id: 'team', title: 'Team', taskIds: ['workTask'] },
        urgent: { ...DEFAULT_TAG, id: 'urgent', title: 'Urgent', taskIds: ['workTask'] },
      },
    };
    const incoming = projectSnapshotForScope(current, scope.projectIds);
    // Windows retains a completed task in its planner. The phone does not.
    current.planner.days[dueDay] = ['workTask'];
    const envelope = await incomingEnvelope({
      targetId: scope.targetId,
      revision: scope.revision,
      sequence: 1,
      snapshot: incoming,
    });
    transport.receive.and.resolveTo(envelope);
    current.task.ids.push('extra');
    current.task.entities['extra'] = {
      ...DEFAULT_TASK,
      id: 'extra',
      title: 'Extra',
      projectId: 'work',
      created: 2,
      tagIds,
    };
    current.project.entities['work'] = {
      ...current.project.entities['work']!,
      taskIds: ['extra', 'workTask'],
    };
    for (const id of tagIds) {
      current.tag.entities[id] = {
        ...current.tag.entities[id]!,
        taskIds: ['extra', 'workTask'],
      };
    }
    const choose = jasmine.createSpy('choose').and.resolveTo('USE_LOCAL');
    expect(await service.bootstrap(connection, choose)).toBeTrue();
    expect(choose).not.toHaveBeenCalled();
    expect(current.planner.days[dueDay]).toEqual(['workTask']);
    expect(current.project.entities['work']?.taskIds).toEqual(['extra', 'workTask']);
    expect(remoteOps.applyNonConflictingOps).not.toHaveBeenCalled();
    expect(transport.acknowledge).toHaveBeenCalledOnceWith(connection, envelope, true);
    transport.receive.and.resolveTo(undefined);
    expect((await service.sync(connection)).sent).toBeTrue();
    const outbound = transport.publish.calls.mostRecent().args[1];
    const reply = await TestBed.inject(
      OperationEncryptionService,
    ).decryptPayload<ScopedProjectChangeBatch>(outbound.ciphertext, targetKey);
    expect(reply.taskStructure?.created.map((task) => task.id)).toEqual(['extra']);
    expect(reply.taskStructure?.after.projects[0].taskIds).toEqual(['extra', 'workTask']);
    expect(JSON.stringify(reply)).not.toContain('privateTask');
    const cursor = { ...scope, sequence: 0 };
    const plan = planScopedProjectReconciliation(
      scope,
      cursor,
      reply,
      incoming,
      'phone',
      {},
      1,
    );
    expect(plan.operations.some((op) => op.entityId === 'extra')).toBeTrue();
    const rebased = rebaseScopedProjection(scope, incoming, reply);
    for (const id of tagIds)
      expect(rebased.tag.entities[id]?.taskIds).toEqual(['workTask', 'extra']);
    const followUp = createScopedProjectChangeBatch(
      scope,
      { ...cursor, sequence: 1 },
      rebased,
      current,
    );
    expect(followUp.taskStructure).toBeUndefined();
    expect(followUp.changes).toEqual([]);
    transport.readAcknowledgement.and.resolveTo(outbound);
    await service.sync(connection);
    expect((await service.sync(connection)).sent).toBeFalse();
    expect(transport.publish).toHaveBeenCalledTimes(2);
  });

  it('leaves the initial transfer pending after cancellation and sends a kept local edit back after retry', async () => {
    const incoming = projectSnapshotForScope(snapshot('Remote edit'), scope.projectIds);
    const envelope = await incomingEnvelope({
      targetId: scope.targetId,
      revision: scope.revision,
      sequence: 1,
      snapshot: incoming,
    });
    transport.receive.and.resolveTo(envelope);
    const choose = jasmine.createSpy('choose').and.resolveTo(false);
    await expectAsync(service.bootstrap(connection, choose)).toBeRejectedWithError(
      /paused/,
    );
    expect(transport.acknowledge).not.toHaveBeenCalled();
    expect(remoteOps.applyNonConflictingOps).not.toHaveBeenCalled();
    expect(choose.calls.first().args[0][0]).toEqual(
      jasmine.objectContaining({ entity: 'task', id: 'workTask', field: 'title' }),
    );
    choose.and.resolveTo('USE_LOCAL');
    expect(await service.bootstrap(connection, choose)).toBeTrue();
    expect(current.task.entities['workTask']?.title).toBe('Initial');
    expect(transport.acknowledge).toHaveBeenCalledOnceWith(connection, envelope, true);
    transport.receive.and.resolveTo(undefined);
    const result = await service.sync(connection);
    expect(result.sent).toBeTrue();
    const outbound = transport.publish.calls.mostRecent().args[1];
    const reply = await TestBed.inject(
      OperationEncryptionService,
    ).decryptPayload<ScopedProjectChangeBatch>(outbound.ciphertext, targetKey);
    expect(reply.changes[0]).toEqual(
      jasmine.objectContaining({ before: 'Remote edit', after: 'Initial' }),
    );
    expect(JSON.stringify(reply)).not.toContain('privateTask');
  });

  it('resolves an incoming Windows offer on Android and queues the remote choice for home sync', async () => {
    const phone: ScopedWifiConnection = {
      role: 'phone',
      hostId: 'pc',
      scope,
      targetKey,
      bootstrapSource: 'pc',
    };
    const incoming = projectSnapshotForScope(snapshot('Remote edit'), scope.projectIds);
    const envelope = await incomingEnvelope({
      targetId: scope.targetId,
      revision: scope.revision,
      sequence: 1,
      snapshot: incoming,
    });
    transport.receive.and.resolveTo(envelope);
    const choice = jasmine.createSpy('choice').and.resolveTo('USE_REMOTE');
    expect(await service.bootstrap(phone, choice)).toBeTrue();
    expect(current.task.entities['workTask']?.title).toBe('Remote edit');
    expect(current.task.entities['privateTask']?.title).toBe('Private task');
    expect(
      remoteOps.applyNonConflictingOps.calls.first().args[2]?.uploadAfterApply,
    ).toBeTrue();
    expect(await service.bootstrap(phone, choice)).toBeTrue();
    expect(choice).toHaveBeenCalledTimes(1);
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(1);
  });

  it('advances the Windows journal when Android adds projects and plugins and safely retries', async () => {
    await service.establishBaseline(connection, current);
    const next = {
      ...scope,
      revision: 2,
      projectIds: ['work', 'personal'],
      pluginIds: ['shared'],
    };
    const revised = { ...connection, scope: next, previousScope: scope };
    const incoming = projectSnapshotForScope(current, next.projectIds, next.pluginIds);
    transport.receive.and.resolveTo(
      await incomingEnvelope({
        targetId: next.targetId,
        revision: 2,
        sequence: 1,
        snapshot: incoming,
      }).then((e) => ({ ...e, revision: 2 })),
    );
    expect(await service.bootstrap(revised)).toBeTrue();
    expect(await service.bootstrap(revised)).toBeTrue();
    expect((await journal.getState(next)).bootstrapAcknowledged).toBeDefined();
    expect(remoteOps.applyNonConflictingOps).not.toHaveBeenCalled();
  });

  it('queues a PC bootstrap import on the phone before Home is paired', async () => {
    const phone: ScopedWifiConnection = {
      role: 'phone',
      hostId: 'work-pc',
      scope,
      targetKey,
      bootstrapSource: 'pc',
    };
    const source = projectSnapshotForScope(current, scope.projectIds);
    current = withDefaultModelSlices({});
    transport.receive.and.resolveTo(
      await incomingEnvelope({
        targetId: scope.targetId,
        revision: 1,
        sequence: 1,
        snapshot: source,
      }),
    );
    remoteOps.applyNonConflictingOps.and.callFake(async () => {
      current = withDefaultModelSlices(structuredClone(source));
      return [];
    });
    expect(await service.bootstrap(phone)).toBeTrue();
    expect(
      remoteOps.applyNonConflictingOps.calls.first().args[2]?.uploadAfterApply,
    ).toBeTrue();
    expect(await service.bootstrap(phone)).toBeTrue();
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(1);
  });

  it('does not repeat the bootstrap archive upload after a failed journal commit', async () => {
    const phone: ScopedWifiConnection = {
      ...connection,
      hostId: 'work-pc',
      role: 'phone',
      bootstrapSource: 'pc',
    };
    const archived = { ...DEFAULT_TASK, id: 'archived', projectId: 'work', created: 1 };
    current.archiveYoung.task.ids.push(archived.id);
    current.archiveYoung.task.entities[archived.id] = archived;
    const source = projectSnapshotForScope(current, scope.projectIds);
    current = withDefaultModelSlices({});
    transport.receive.and.resolveTo(
      await incomingEnvelope({
        targetId: scope.targetId,
        revision: 1,
        sequence: 1,
        snapshot: source,
      }),
    );
    remoteOps.applyNonConflictingOps.and.callFake(async () => {
      current = withDefaultModelSlices(structuredClone(source));
      return [];
    });
    const commit = journal.commitBootstrap.bind(journal);
    const commitSpy = spyOn(journal, 'commitBootstrap').and.rejectWith(
      new Error('journal write failed'),
    );
    await expectAsync(service.bootstrap(phone)).toBeRejectedWithError(
      'journal write failed',
    );
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(2);
    commitSpy.and.callFake(commit);
    expect(await service.bootstrap(phone)).toBeTrue();
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(2);
  });

  it('creates a full-workspace delivery for a tier-only archive change', async () => {
    const phone: ScopedWifiConnection = {
      role: 'phone',
      hostId: 'work-pc',
      scope,
      targetKey,
    };
    const archived = { ...DEFAULT_TASK, id: 'archived', projectId: 'work', created: 1 };
    current.archiveYoung.task.ids.push(archived.id);
    current.archiveYoung.task.entities[archived.id] = archived;
    await service.establishBaseline(phone, current);
    const after = structuredClone(current);
    after.archiveYoung.task.ids = [];
    delete after.archiveYoung.task.entities[archived.id];
    after.archiveOld.task.ids.push(archived.id);
    after.archiveOld.task.entities[archived.id] = archived;
    const batch = createScopedProjectChangeBatch(
      scope,
      { targetId: scope.targetId, revision: 1, sequence: 0 },
      current,
      after,
    );
    transport.receive.and.resolveTo(await incomingEnvelope(batch));
    remoteOps.applyNonConflictingOps.and.resolveTo([]);
    await expectAsync(service.sync(phone)).toBeRejectedWithError(/archive delivery/);
    expect(transport.acknowledge).not.toHaveBeenCalled();
    remoteOps.applyNonConflictingOps.and.callFake(async () => {
      current = after;
      return [];
    });
    await service.sync(phone);
    const [ops, , options] = remoteOps.applyNonConflictingOps.calls.first().args;
    expect(ops.map((op) => op.actionType)).toEqual([ActionType.ARCHIVE_SCOPED_TRANSFER]);
    expect(options?.uploadAfterApply).toBeTrue();
    expect(transport.publish).not.toHaveBeenCalled();
  });

  it('keeps an incoming deletion pending when an edited local archive cannot be sent back', async () => {
    const archived = {
      ...DEFAULT_TASK,
      id: 'archived',
      projectId: 'work',
      created: 1,
      isDone: true,
      doneOn: 2,
    };
    current.archiveYoung.task.ids.push(archived.id);
    current.archiveYoung.task.entities[archived.id] = archived;
    await service.establishBaseline(connection, current);
    const remote = structuredClone(current);
    remote.archiveYoung.task.ids = [];
    delete remote.archiveYoung.task.entities[archived.id];
    const batch = createScopedProjectChangeBatch(
      scope,
      { ...scope, sequence: 0 },
      current,
      remote,
    );
    current.archiveYoung.task.entities[archived.id] = {
      ...archived,
      title: 'Edited locally',
    };
    transport.receive.and.resolveTo(await incomingEnvelope(batch));
    await expectAsync(
      service.sync(connection, async () => 'USE_LOCAL'),
    ).toBeRejectedWithError(/still pending/);
    expect(transport.acknowledge).not.toHaveBeenCalled();
    expect(current.archiveYoung.task.entities[archived.id]?.title).toBe('Edited locally');
  });

  it('keeps local edits and skips a mixed archive transition without losing delivery state', async () => {
    const archived = { ...DEFAULT_TASK, id: 'archived', projectId: 'work', created: 1 };
    current.archiveYoung.task.ids.push(archived.id);
    current.archiveYoung.task.entities[archived.id] = archived;
    await service.establishBaseline(connection, current);
    const remote = structuredClone(current);
    remote.task.entities['workTask'] = {
      ...remote.task.entities['workTask']!,
      title: 'Remote edit',
    };
    remote.archiveYoung.task.ids = [];
    delete remote.archiveYoung.task.entities[archived.id];
    remote.archiveOld.task.ids.push(archived.id);
    remote.archiveOld.task.entities[archived.id] = archived;
    const batch = createScopedProjectChangeBatch(
      scope,
      { ...scope, sequence: 0 },
      current,
      remote,
    );
    current.task.entities['workTask'] = {
      ...current.task.entities['workTask']!,
      title: 'Local edit',
    };
    transport.receive.and.resolveTo(await incomingEnvelope(batch));
    const save = spyOn(
      TestBed.inject(ArchiveDbAdapter),
      'saveArchivesAtomic',
    ).and.resolveTo();
    const result = await service.sync(connection, async () => 'USE_LOCAL');
    expect(result.conflictKeptLocal).toBe(1);
    expect(result.sent).toBeTrue();
    expect(save).not.toHaveBeenCalled();
    expect(remoteOps.applyNonConflictingOps).not.toHaveBeenCalled();
    expect(current.archiveYoung.task.entities[archived.id]).toEqual(archived);
    expect(current.task.entities['workTask']!.title).toBe('Local edit');
    expect(transport.acknowledge).toHaveBeenCalledTimes(1);
    const outbound = transport.publish.calls.mostRecent().args[1];
    const reply = await TestBed.inject(
      OperationEncryptionService,
    ).decryptPayload<ScopedProjectChangeBatch>(outbound.ciphertext, targetKey);
    expect(reply.archiveTransition?.movedBetweenTiers[0].to).toBe('archiveYoung');
    expect(reply.changes[0].after).toBe('Local edit');
  });

  it('keeps the PC archive intact on a failed live update and verifies storage before ack', async () => {
    await service.establishBaseline(connection, current);
    const after = snapshot();
    const task = after.task.entities['workTask']!;
    after.archiveYoung.task.ids.push(task.id);
    after.archiveYoung.task.entities[task.id] = task;
    delete after.task.entities[task.id];
    after.task.ids = ['privateTask'];
    after.project.entities['work'] = { ...after.project.entities['work']!, taskIds: [] };
    const batch = createScopedProjectChangeBatch(
      scope,
      { ...scope, sequence: 0 },
      current,
      after,
    );
    transport.receive.and.resolveTo(await incomingEnvelope(batch));
    const save = spyOn(
      TestBed.inject(ArchiveDbAdapter),
      'saveArchivesAtomic',
    ).and.resolveTo();
    remoteOps.applyNonConflictingOps.and.rejectWith(new Error('live write failed'));
    await expectAsync(service.sync(connection)).toBeRejectedWithError(
      'live write failed',
    );
    expect(save).not.toHaveBeenCalled();
    remoteOps.applyNonConflictingOps.and.callFake(async () => {
      current.task = after.task;
      current.project = after.project;
      return [];
    });
    await expectAsync(service.sync(connection)).toBeRejectedWithError(/archive delivery/);
    expect(transport.acknowledge).not.toHaveBeenCalled();
    save.and.callFake(async (young, old) => {
      current.archiveYoung = young;
      current.archiveOld = old;
    });
    expect((await service.sync(connection)).received).toBeTrue();
    expect(transport.acknowledge).toHaveBeenCalledTimes(1);
  });

  for (const role of ['pc', 'phone'] as const) {
    it('applies a completed task without echoing it on the ' + role, async () => {
      const receiver: ScopedWifiConnection =
        role === 'pc' ? connection : { scope, targetKey, role, hostId: 'work-pc' };
      await service.establishBaseline(receiver, current);
      const after = snapshot();
      Object.assign(after.task.entities['workTask']!, { isDone: true, doneOn: 123 });
      const batch = createScopedProjectChangeBatch(
        scope,
        { ...scope, sequence: 0 },
        current,
        after,
      );
      transport.receive.and.resolveTo(await incomingEnvelope(batch));
      expect((await service.sync(receiver)).received).toBeTrue();
      expect(current.task.entities['workTask']!.isDone).toBeTrue();
      expect(current.task.entities['workTask']!.doneOn).toBe(123);
      expect((await service.sync(receiver)).received).toBeFalse();
      expect(transport.publish).not.toHaveBeenCalled();
    });
  }

  it('retries the same encrypted delivery and advances its checkpoint only on acknowledgement', async () => {
    await service.establishBaseline(connection, current);
    current = snapshot('First work edit', 'Private edit');
    expect((await service.sync(connection)).awaitingAcknowledgement).toBeTrue();
    const first = transport.publish.calls.mostRecent().args[1];
    const encryption = TestBed.inject(OperationEncryptionService);
    const batch = await encryption.decryptPayload<ScopedProjectChangeBatch>(
      first.ciphertext,
      targetKey,
    );
    expect(batch.changes).toEqual([
      {
        entity: 'task',
        id: 'workTask',
        field: 'title',
        before: 'Initial',
        after: 'First work edit',
        title: 'First work edit',
      },
    ]);
    current = snapshot('Second work edit', 'Second private edit');
    const baselineBeforeAck = (await journal.loadBaseline(
      scope,
      targetKey,
    )) as AppDataComplete;
    expect(baselineBeforeAck.task.entities['workTask']?.title).toBe('Initial');
    expect(baselineBeforeAck.task.entities['privateTask']).toBeUndefined();
    transport.readAcknowledgement.and.resolveTo(first);
    await service.sync(connection);
    expect(transport.publish.calls.argsFor(1)[1]).toEqual(first);
    const second = transport.publish.calls.mostRecent().args[1];
    expect(second.sequence).toBe(2);
    const next = await encryption.decryptPayload<ScopedProjectChangeBatch>(
      second.ciphertext,
      targetKey,
    );
    expect(next.changes).toEqual([
      {
        entity: 'task',
        id: 'workTask',
        field: 'title',
        before: 'First work edit',
        after: 'Second work edit',
        title: 'Second work edit',
      },
    ]);
    expect((await journal.getState(scope)).outbound.sequence).toBe(1);
  });

  it('durably applies the scoped operation plan before acknowledging, and retries a lost ack without reapplying', async () => {
    await service.establishBaseline(connection, current);
    const incoming = await incomingEnvelope();
    transport.receive.and.resolveTo(incoming);
    transport.acknowledge.and.callFake(async () => {
      expect((await journal.getState(scope)).inbound.sequence).toBe(1);
      expect(current.task.entities['workTask']?.title).toBe('Remote edit');
    });
    expect((await service.sync(connection)).received).toBeTrue();
    expect(current.task.entities['privateTask']?.title).toBe('Private task');
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(1);
    expect(
      remoteOps.applyNonConflictingOps.calls.first().args[2]?.uploadAfterApply,
    ).toBeFalse();
    expect(transport.acknowledge).toHaveBeenCalledWith(connection, incoming);
    expect(transport.publish).not.toHaveBeenCalled();
    expect(
      ((await journal.loadBaseline(scope, targetKey)) as AppDataComplete).task.entities[
        'workTask'
      ]?.title,
    ).toBe('Remote edit');
    expect((await service.sync(connection)).received).toBeFalse();
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(1);
    expect(transport.acknowledge).toHaveBeenCalledTimes(2);
  });

  it('queues only the incoming Work edit even before the phone pairs with Home', async () => {
    const phone: ScopedWifiConnection = {
      role: 'phone',
      hostId: 'work-pc',
      scope,
      targetKey,
    };
    await service.establishBaseline(phone, current);
    current = snapshot('Initial', 'Private change');
    transport.receive.and.resolveTo(await incomingEnvelope());
    await service.sync(phone);
    const [ops, , options] = remoteOps.applyNonConflictingOps.calls.first().args;
    expect(options?.uploadAfterApply).toBeTrue();
    expect(ops.map((op) => op.entityId)).toEqual(['workTask']);
    expect(transport.publish).not.toHaveBeenCalled();
    expect((await journal.getState(scope)).inbound.sequence).toBe(1);
    await service.sync(phone);
    expect(remoteOps.applyNonConflictingOps).toHaveBeenCalledTimes(1);
  });

  it('rebases a pending local checkpoint on a disjoint incoming edit without echoing it', async () => {
    await service.establishBaseline(connection, current);
    current.task.entities['workTask'] = {
      ...current.task.entities['workTask']!,
      notes: 'Local note',
    };
    await service.sync(connection);
    const outgoing = transport.publish.calls.mostRecent().args[1];
    transport.receive.and.resolveTo(await incomingEnvelope());
    await service.sync(connection);
    expect(current.task.entities['workTask']?.title).toBe('Remote edit');
    expect(current.task.entities['workTask']?.notes).toBe('Local note');
    expect((await journal.getState(scope)).outbound.sequence).toBe(0);
    transport.readAcknowledgement.and.resolveTo(outgoing);
    transport.receive.and.resolveTo(undefined);
    await service.sync(connection);
    const baseline = (await journal.loadBaseline(scope, targetKey)) as AppDataComplete;
    expect(baseline.task.entities['workTask']?.title).toBe('Remote edit');
    expect(baseline.task.entities['workTask']?.notes).toBe('Local note');
    expect((await journal.getState(scope)).outbound.pending).toBeUndefined();
    expect(
      transport.publish.calls
        .allArgs()
        .every(([, envelope]) => envelope.messageId === outgoing.messageId),
    ).toBeTrue();
  });

  it('retains the encrypted inbound message if operation application fails', async () => {
    await service.establishBaseline(connection, current);
    const incoming = await incomingEnvelope();
    transport.receive.and.resolveTo(incoming);
    remoteOps.applyNonConflictingOps.and.rejectWith(new Error('write failed'));
    await expectAsync(service.sync(connection)).toBeRejectedWithError('write failed');
    expect(transport.acknowledge).not.toHaveBeenCalled();
    expect((await journal.getState(scope)).inbound.pending).toEqual(incoming);
    expect((await journal.getState(scope)).inbound.sequence).toBe(0);
  });

  it('blocks reviseScope while deliveries are pending and advances once clear', async () => {
    await service.establishBaseline(connection, current);
    current = snapshot('Pending local edit');
    await service.sync(connection);
    const pending = (await journal.getState(scope)).outbound.pending!;
    const nextScope = {
      ...scope,
      revision: 2,
      projectIds: ['work', 'personal'],
    };

    await expectAsync(service.assertCanReviseScope(connection)).toBeRejectedWithError(
      /pending/,
    );
    await expectAsync(service.reviseScope(connection, nextScope)).toBeRejectedWithError(
      /pending/,
    );
    expect((await journal.getState(scope)).revision).toBe(1);

    transport.readAcknowledgement.and.resolveTo(pending);
    await service.sync(connection);
    await service.assertCanReviseScope(connection);
    await service.reviseScope(connection, nextScope);

    const revised = await journal.getState(nextScope);
    expect(revised.revision).toBe(2);
    expect(revised.inbound.sequence).toBe(0);
    expect(revised.outbound.sequence).toBe(0);
    expect(revised.outboundBaseline).toBeUndefined();
  });
});
