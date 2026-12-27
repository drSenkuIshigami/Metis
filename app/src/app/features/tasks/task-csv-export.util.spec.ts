import { withDefaultModelSlices } from '../../op-log/model/model-config';
import { DEFAULT_TASK } from './task.model';
import {
  exportTasksCsv,
  selectExportTasks,
  TaskExportOptions,
} from './task-csv-export.util';

describe('Task CSV export', () => {
  const options: TaskExportOptions = {
    projectId: 'work',
    completedOnly: false,
    dateField: 'created',
    start: '2026-04-01',
    end: '2026-04-02',
  };
  it('includes both local calendar boundaries and archived records without including another project', () => {
    const data = withDefaultModelSlices({});
    const first = {
      ...DEFAULT_TASK,
      id: 'first',
      projectId: 'work',
      created: new Date(2026, 3, 1).getTime(),
      title: 'Review, "draft"',
      notes: '=1+2',
    };
    const last = {
      ...first,
      id: 'last',
      created: new Date(2026, 3, 2, 23, 59).getTime(),
      isDone: true,
      doneOn: new Date(2026, 3, 2).getTime(),
      archivedParentId: 'root',
    };
    data.task.entities = {
      first,
      other: { ...first, id: 'other', projectId: 'private' },
      future: { ...first, id: 'future', created: new Date(2026, 3, 3).getTime() },
    };
    data.archiveOld.task.entities = { last };
    const tasks = selectExportTasks(data, options);
    expect(tasks.map((task) => task.id).sort()).toEqual(['first', 'last']);
    expect(
      selectExportTasks(data, {
        ...options,
        completedOnly: true,
        dateField: 'completed',
      }),
    ).toEqual([last]);
    expect(selectExportTasks(data, { ...options, start: '', end: '' }).length).toBe(3);
    const csv = exportTasksCsv(data, tasks);
    expect(csv).toContain('"Review, ""draft""' + '"');
    expect(csv).toContain("'=1+2");
    expect(csv).toContain('last,root');
    expect(csv).not.toContain('private');
  });
});
