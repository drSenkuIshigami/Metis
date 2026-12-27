import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { deepEqual } from '@sp/sync-core';
import { Store } from '@ngrx/store';
import { firstValueFrom } from 'rxjs';
import { MatButton } from '@angular/material/button';
import {
  MAT_DIALOG_DATA,
  MatDialog,
  MatDialogRef,
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogTitle,
} from '@angular/material/dialog';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { AppDataComplete, withDefaultModelSlices } from '../../op-log/model/model-config';
import { getDbDateStr } from '../../util/get-db-date-str';
import { TaskService } from '../tasks/task.service';
import { ArchiveOperationHandler } from '../../op-log/apply/archive-operation-handler.service';
import { DialogConfirmComponent } from '../../ui/dialog-confirm/dialog-confirm.component';
import { planCompletedTaskCleanup } from './completed-task-cleanup.util';
import { deleteCompletedFromArchive } from './store/archive.actions';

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
    <h2 mat-dialog-title>Remove completed tasks</h2>
    <mat-dialog-content>
      <label>
        Completed before
        <input
          type="date"
          #date
          [value]="cutoff()"
          [max]="tomorrow"
          [disabled]="busy()"
          (change)="cutoff.set(date.value)"
        />
      </label>
      <button
        mat-button
        [disabled]="busy()"
        (click)="cutoff.set(tomorrow)"
      >
        Include today
      </button>
      @if (error()) {
        <p role="alert">{{ error() }}</p>
      }
      @if (loading()) {
        <p>Loading tasks…</p>
      } @else if (preview(); as result) {
        <p>
          {{ result.live.length }} live and {{ result.archived.length }} archived tasks in
          {{ projectName() }}.
        </p>
        @if (result.skipped) {
          <p>
            {{ result.skipped }} skipped. Check for unfinished or newer subtasks, active
            tracking, external issue links or missing task references.
          </p>
        }
        @if (count()) {
          <p>Removal also applies to paired devices that sync these tasks.</p>
        }
        @for (group of result.groups; track group.label) {
          @if (group.tasks.length) {
            <details>
              <summary>{{ group.label }} ({{ group.tasks.length }})</summary>
              <ul>
                @for (task of group.tasks; track task.id) {
                  <li>
                    {{ task.title }} ·
                    {{ task.doneOn ? dayOf(task.doneOn) : 'Completed with parent' }}
                  </li>
                }
              </ul>
            </details>
          }
        }
      } @else {
        <p>Choose a date up to tomorrow.</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button
        mat-button
        mat-dialog-close
        [disabled]="busy()"
      >
        Cancel
      </button>
      <button
        mat-flat-button
        [disabled]="busy() || !count()"
        (click)="confirmRemoval()"
      >
        Remove {{ count() }} tasks
      </button>
    </mat-dialog-actions>
  `,
})
export class DialogCompletedTasksPreviewComponent implements OnInit {
  private readonly snapshots = inject(StateSnapshotService);
  private readonly tasks = inject(TaskService);
  private readonly store = inject(Store);
  private readonly archives = inject(ArchiveOperationHandler);
  private readonly dialog = inject(MatDialog);
  private readonly ref = inject(MatDialogRef<DialogCompletedTasksPreviewComponent>);
  private readonly projectId = inject<{ projectId: string } | null>(MAT_DIALOG_DATA)
    ?.projectId;
  private readonly snapshot = signal<AppDataComplete | null>(null);
  readonly projectName = computed(() =>
    this.projectId
      ? (this.snapshot()?.project.entities[this.projectId]?.title ?? this.projectId)
      : 'this profile',
  );
  readonly tomorrow = getDbDateStr(new Date().setDate(new Date().getDate() + 1));
  readonly cutoff = signal(twoMonthsAgo(new Date()));
  readonly loading = signal(true);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly dayOf = getDbDateStr;
  readonly preview = computed(() => {
    const day = this.cutoff();
    const timestamp = new Date(day + 'T00:00:00').getTime();
    const data = this.snapshot();
    if (!data || !Number.isFinite(timestamp) || day > this.tomorrow) return null;
    const plan = planCompletedTaskCleanup(data, timestamp, this.projectId);
    return {
      ...plan,
      groups: [
        { label: 'Live tasks', tasks: plan.live },
        { label: 'Archived tasks', tasks: plan.archived.map(({ task }) => task) },
      ],
    };
  });
  readonly count = computed(() => {
    const plan = this.preview();
    return plan ? plan.live.length + plan.archived.length : 0;
  });

  async ngOnInit(): Promise<void> {
    try {
      await this.refresh();
    } catch {
      this.error.set('Could not load tasks and archives.');
    } finally {
      this.loading.set(false);
    }
  }

  private async refresh(): Promise<void> {
    await this.archives.whenLocalOperationsSettled();
    this.snapshot.set(
      withDefaultModelSlices(await this.snapshots.getStateSnapshotAsync()),
    );
  }

  async confirmRemoval(): Promise<void> {
    const plan = this.preview();
    if (!plan || !this.count() || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const confirmed = await firstValueFrom(
        this.dialog
          .open(DialogConfirmComponent, {
            data: {
              title: 'Remove completed tasks from synced devices?',
              titleIcon: 'warning',
              message: `Delete ${this.count()} tasks completed before ${this.cutoff()}? This also deletes them on synced devices.`,
              okTxt: 'Remove tasks',
            },
          })
          .afterClosed(),
      );
      if (confirmed !== true) return;
      await this.refresh();
      if (!deepEqual(plan, this.preview())) {
        this.error.set(
          'Tasks changed. Review the updated list before removing anything.',
        );
        return;
      }
      if (plan.archived.length) {
        this.store.dispatch(deleteCompletedFromArchive(plan.archived));
        await this.refresh();
        const after = this.snapshot()!;
        if (
          plan.archived.some(
            ({ task }) =>
              after.archiveYoung.task.entities[task.id] ||
              after.archiveOld.task.entities[task.id],
          )
        ) {
          this.error.set('Archive cleanup did not finish. Review the remaining tasks.');
          return;
        }
        if (!deepEqual(plan.live, this.preview()?.live)) {
          this.error.set('Live tasks changed. Review them before continuing.');
          return;
        }
      }
      if (plan.live.length) {
        this.tasks.removeMultipleTasks(
          plan.live.filter((task) => !task.parentId).map((task) => task.id),
        );
      }
      this.ref.close(true);
    } catch {
      this.error.set(
        'Cleanup could not finish. Reopen this dialog to review the remaining tasks.',
      );
    } finally {
      this.busy.set(false);
    }
  }
}
