import { withDefaultModelSlices } from '../model/model-config';
import { projectSnapshotForScope } from '../backup/project-snapshot-projection';
import {
  buildScopedPluginChanges,
  planScopedPluginOperations,
} from './scoped-plugin-data';
import { ActionType } from '../core/operation.types';

describe('Scoped plugin data', () => {
  it('projects only explicitly selected plugin records and keyed entries', () => {
    const snapshot = {
      ...withDefaultModelSlices({}),
      pluginUserData: [
        { id: 'habits', data: '{"streak":5}' },
        { id: 'habits:work', data: '{"done":true}' },
        { id: 'private-plugin', data: '{"secret":true}' },
      ],
      pluginMetadata: [
        { id: 'habits', isEnabled: true },
        { id: 'private-plugin', isEnabled: true },
      ],
    };
    const projected = projectSnapshotForScope(snapshot, [], ['habits']);
    expect(projected.pluginUserData?.map((e) => e.id)).toEqual([
      'habits',
      'habits:work',
    ]);
    expect(projected.pluginMetadata?.map((e) => e.id)).toEqual(['habits']);
  });

  it('produces native plugin upsert/delete operations and rejects excluded plugins', () => {
    const before = {
      ...withDefaultModelSlices({}),
      pluginUserData: [{ id: 'habits', data: 'old' }],
      pluginMetadata: [{ id: 'habits', isEnabled: true }],
    };
    const after = {
      ...withDefaultModelSlices({}),
      pluginUserData: [{ id: 'habits:work', data: 'new' }],
      pluginMetadata: [{ id: 'habits', isEnabled: false }],
    };
    const batch = buildScopedPluginChanges(before, after, ['habits'])!;
    const plan = planScopedPluginOperations(batch, ['habits'], 'c1', {}, 1);
    expect(plan.operations.map((op) => op.actionType)).toEqual([
      ActionType.PLUGIN_UPSERT_USER_DATA,
      ActionType.PLUGIN_DELETE_USER_DATA,
      ActionType.PLUGIN_UPSERT_METADATA,
    ]);
    expect(() =>
      planScopedPluginOperations(
        { ...batch, userDataDeletes: ['private-plugin'] },
        ['habits'],
        'c1',
        {},
        1,
      ),
    ).toThrowError(/outside the authorized scope/);
  });
});
