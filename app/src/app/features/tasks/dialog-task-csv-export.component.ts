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
  MAT_DIALOG_DATA,
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogRef,
  MatDialogTitle,
} from '@angular/material/dialog';
import { StateSnapshotService } from '../../op-log/backup/state-snapshot.service';
import { AppDataComplete, withDefaultModelSlices } from '../../op-log/model/model-config';
import {
  exportTasksCsv,
  selectExportTasks,
  TaskExportOptions,
} from './task-csv-export.util';

@Component({
  selector: 'dialog-task-csv-export',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButton,
    MatDialogTitle,
    MatDialogContent,
    MatDialogActions,
    MatDialogClose,
  ],
  template: `
    <h2 mat-dialog-title>
      {{ options.completedOnly ? 'Export completed tasks' : 'Export project' }} as CSV
    </h2>
    <mat-dialog-content>
      <p>{{ projectName() }}</p>
      <p>
        <label
          >Filter by
          <select
            #field
            [value]="dateField()"
            (change)="setDateField(field.value)"
          >
            <option value="created">Creation date</option>
            <option value="completed">Completion date</option>
            <option value="due">Due date</option>
          </select>
        </label>
      </p>
      <p>
        <label
          >Start date
          <input
            #startDate
            type="date"
            [max]="end()"
            (change)="start.set(startDate.value)"
        /></label>
      </p>
      <p>
        <label
          >End date
          <input
            #endDate
            type="date"
            [min]="start()"
            (change)="end.set(endDate.value)"
        /></label>
      </p>
      @if (error()) {
        <p role="alert">{{ error() }}</p>
      }
      @if (invalidRange()) {
        <p role="alert">End date must be on or after the start date.</p>
      } @else if (snapshot()) {
        <p>
          {{ tasks().length }} tasks, including archived tasks. Leave both dates blank for
          all dates.
        </p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button
        mat-button
        mat-dialog-close
        [disabled]="saving()"
      >
        Cancel
      </button>
      <button
        mat-flat-button
        [disabled]="saving() || !tasks().length"
        (click)="save()"
      >
        Export CSV
      </button>
    </mat-dialog-actions>
  `,
})
export class DialogTaskCsvExportComponent implements OnInit {
  private readonly snapshots = inject(StateSnapshotService);
  private readonly ref = inject(MatDialogRef<DialogTaskCsvExportComponent>);
  readonly options =
    inject<Pick<TaskExportOptions, 'projectId' | 'completedOnly'>>(MAT_DIALOG_DATA);
  readonly snapshot = signal<AppDataComplete | null>(null);
  readonly projectName = computed(
    () => this.snapshot()?.project.entities[this.options.projectId]?.title ?? '',
  );
  readonly dateField = signal<TaskExportOptions['dateField']>(
    this.options.completedOnly ? 'completed' : 'created',
  );
  readonly start = signal('');
  readonly end = signal('');
  readonly saving = signal(false);
  readonly error = signal('');
  readonly invalidRange = computed(
    () => !!this.start() && !!this.end() && this.end() < this.start(),
  );
  readonly tasks = computed(() => {
    const data = this.snapshot();
    if (!data || this.invalidRange()) return [];
    return selectExportTasks(data, {
      ...this.options,
      dateField: this.dateField(),
      start: this.start(),
      end: this.end(),
    });
  });

  setDateField(value: string): void {
    if (value === 'created' || value === 'completed' || value === 'due')
      this.dateField.set(value);
  }

  async ngOnInit(): Promise<void> {
    try {
      this.snapshot.set(
        withDefaultModelSlices(await this.snapshots.getStateSnapshotAsync()),
      );
    } catch {
      this.error.set('Could not load project tasks.');
    }
  }

  async save(): Promise<void> {
    const data = this.snapshot();
    if (!data || !this.tasks().length || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    try {
      const filename = this.options.completedOnly
        ? 'Metis-completed-tasks.csv'
        : 'Metis-project.csv';
      const result = await window.ea.saveFileDialog(
        filename,
        exportTasksCsv(data, this.tasks()),
      );
      if (result.success) this.ref.close(true);
    } catch {
      this.error.set('Could not save the CSV file.');
    } finally {
      this.saving.set(false);
    }
  }
}
