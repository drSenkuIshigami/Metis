import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { MatButton } from '@angular/material/button';
import {
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogTitle,
} from '@angular/material/dialog';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { withDefaultModelSlices } from '../../op-log/model/model-config';
import { getDbDateStr } from '../../util/get-db-date-str';
import { Task } from '../tasks/task.model';

export const twoMonthsAgo = (now: Date): string => {
  const date = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(now.getDate(), lastDay));
  return getDbDateStr(date);
};

@Component({
  selector: 'dialog-completed-tasks-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButton,
    MatDialogTitle,
    MatDialogContent,
    MatDialogActions,
    MatDialogClose,
  ],
  template: `
    <h2 mat-dialog-title>Review completed tasks</h2>
    <mat-dialog-content>
      <label>
        Completed before
        <input
          type="date"
          #date
          [value]="cutoff()"
          [max]="today"
          (change)="cutoff.set(date.value)"
        />
      </label>
      @if (error()) {
        <p role="alert">Could not load tasks and archives.</p>
      } @else if (loading()) {
        <p>Loading tasks…</p>
      } @else if (preview(); as result) {
        <p>
          {{ result.live.length }} live and {{ result.archived.length }} archived tasks in
          this profile.
        </p>
        @for (group of result.groups; track group.label) {
          @if (group.tasks.length) {
            <details>
              <summary>{{ group.label }} ({{ group.tasks.length }})</summary>
              <ul>
                @for (task of group.tasks; track task.id) {
                  <li>{{ task.title }} · {{ dayOf(task.doneOn!) }}</li>
                }
              </ul>
            </details>
          }
        }
      } @else {
        <p>Choose a date up to today.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button
        mat-button
        mat-dialog-close
      >
        Close
      </button>
    </mat-dialog-actions>
  `,
})
export class DialogCompletedTasksPreviewComponent implements OnInit {
  private readonly snapshots = inject(StateSnapshotService);
  private readonly live = signal<Task[]>([]);
  private readonly archived = signal<Task[]>([]);
  readonly today = getDbDateStr();
  readonly cutoff = signal(twoMonthsAgo(new Date()));
  readonly loading = signal(true);
  readonly error = signal(false);
  readonly dayOf = getDbDateStr;
  readonly preview = computed(() => {
    const day = this.cutoff();
    const timestamp = new Date(day + 'T00:00:00').getTime();
    if (!Number.isFinite(timestamp) || day > this.today) return null;
    const matches = (task: Task): boolean =>
      task.isDone && !!task.doneOn && task.doneOn < timestamp;
    const live = this.live().filter(matches);
    const archived = this.archived().filter(matches);
    return {
      live,
      archived,
      groups: [
        { label: 'Live tasks', tasks: live },
        { label: 'Archived tasks', tasks: archived },
      ],
    };
  });

  async ngOnInit(): Promise<void> {
    try {
      const data = withDefaultModelSlices(await this.snapshots.getStateSnapshotAsync());
      const tasks = (entities: Record<string, Task | undefined>): Task[] =>
        Object.values(entities).filter((task): task is Task => !!task);
      this.live.set(tasks(data.task.entities));
      const archived = {
        ...data.archiveOld.task.entities,
        ...data.archiveYoung.task.entities,
      };
      this.archived.set(tasks(archived).filter((task) => !data.task.entities[task.id]));
    } catch {
      this.error.set(true);
    } finally {
      this.loading.set(false);
    }
  }
}
