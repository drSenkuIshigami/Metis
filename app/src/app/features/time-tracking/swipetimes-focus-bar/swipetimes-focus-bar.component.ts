import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { Store } from '@ngrx/store';
import { MatDialogModule } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TaskService } from '../../tasks/task.service';
import { selectTodayTaskIds } from '../../work-context/store/work-context.selectors';
import { selectTaskEntities } from '../../tasks/store/task.selectors';
import { selectProjectFeatureState } from '../../project/store/project.reducer';
import {
  formatCompactDuration,
  shouldTriggerSwipeSwitch,
} from '../time-tracking-timeline.util';
import { SwipetimesSessionTrackerService } from '../swipetimes-session-tracker.service';

@Component({
  selector: 'swipetimes-focus-dialog',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatDialogModule, MatButtonModule, MatIconModule],
  template: `
    <div class="st-dialog">
      <header class="st-header">
        <div>
          <h2 class="st-title">Focus &amp; Timeline</h2>
          <p class="st-subtitle">Today tracked: {{ formattedTotal() }}</p>
        </div>
        <div class="st-tabs">
          <button
            mat-stroked-button
            type="button"
            [class.active]="tab() === 'switch'"
            (click)="tab.set('switch')"
          >
            Quick Switch
          </button>
          <button
            mat-stroked-button
            type="button"
            [class.active]="tab() === 'timeline'"
            (click)="tab.set('timeline')"
          >
            Timeline
          </button>
        </div>
      </header>

      <section
        class="st-active-card"
        [class.is-running]="!!activeTask()"
        (pointerdown)="onCardPointerDown($event)"
        (pointerup)="onCardPointerUp($event)"
      >
        @if (activeTask(); as task) {
          <div class="st-active-meta">
            <span
              class="st-dot"
              [style.background]="task.color || '#10b981'"
            ></span>
            <div class="st-active-text">
              <div class="st-active-label">Now tracking · swipe to switch</div>
              <div class="st-active-title">{{ task.title }}</div>
            </div>
            <span class="st-active-clock">{{ activeDurationLabel() }}</span>
          </div>
          <div class="st-active-actions">
            <button
              mat-stroked-button
              type="button"
              (click)="pause()"
            >
              <mat-icon>pause</mat-icon>
              Pause
            </button>
            <button
              mat-flat-button
              type="button"
              (click)="completeActive(task.id)"
            >
              <mat-icon>check</mat-icon>
              Done
            </button>
          </div>
        } @else {
          <div class="st-idle">
            <mat-icon>play_circle</mat-icon>
            <span>Pick a task below to start a focused session</span>
          </div>
        }
      </section>

      @if (tab() === 'switch') {
        <div class="st-grid">
          @for (item of quickTasks(); track item.id) {
            <button
              type="button"
              class="st-tile"
              [class.is-current]="item.id === activeTask()?.id"
              (click)="switchTo(item.id)"
            >
              <span
                class="st-dot"
                [style.background]="item.color || 'var(--c-primary)'"
              ></span>
              <span class="st-tile-title">{{ item.title }}</span>
              <span class="st-tile-time">{{ item.timeLabel }}</span>
            </button>
          } @empty {
            <p class="st-empty">No open tasks in Today yet.</p>
          }
        </div>
      } @else {
        <div class="st-timeline">
          @for (block of tracker.todayBlocks(); track block.startMs + block.taskId) {
            <div
              class="st-block"
              [class.is-active]="block.isActive"
            >
              <span class="st-block-time"
                >{{ block.startLabel }}–{{ block.endLabel }}</span
              >
              <span
                class="st-block-bar"
                [style.background]="block.projectColor || 'var(--c-primary)'"
              ></span>
              <span class="st-block-title">{{ block.taskTitle }}</span>
              <span class="st-block-dur">{{ formatDuration(block.durationMs) }}</span>
            </div>
          } @empty {
            <p class="st-empty">No focus sessions recorded today yet.</p>
          }

          @if (tracker.todaySummary().length > 0) {
            <div class="st-summary">
              <h3>Task totals</h3>
              @for (row of tracker.todaySummary(); track row.taskId) {
                <div class="st-summary-row">
                  <span class="st-summary-title">{{ row.taskTitle }}</span>
                  <span class="st-summary-meta">
                    {{ row.sessionCount }}x · {{ formatDuration(row.totalDurationMs) }}
                  </span>
                </div>
              }
            </div>
          }
        </div>
      }

      <footer class="st-footer">
        <button
          mat-button
          type="button"
          mat-dialog-close
        >
          Close
        </button>
      </footer>
    </div>
  `,
  styles: [
    `
      .st-dialog {
        padding: 16px;
        min-width: min(92vw, 440px);
        max-width: 520px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .st-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 10px;
        flex-wrap: wrap;
      }
      .st-title {
        margin: 0;
        font-size: 18px;
        font-weight: 700;
      }
      .st-subtitle {
        margin: 2px 0 0;
        font-size: 12px;
        opacity: 0.72;
      }
      .st-tabs {
        display: flex;
        gap: 6px;
      }
      .st-tabs button.active {
        border-color: var(--c-primary);
        background: rgba(59, 130, 246, 0.14);
      }
      .st-active-card {
        border: 1px solid var(--separator-color, rgba(128, 128, 128, 0.3));
        border-radius: 12px;
        padding: 12px;
        touch-action: pan-y;
      }
      .st-active-card.is-running {
        border-color: rgba(16, 185, 129, 0.65);
        background: rgba(16, 185, 129, 0.08);
      }
      .st-active-meta {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .st-active-text {
        flex: 1;
        min-width: 0;
      }
      .st-active-label {
        font-size: 11px;
        opacity: 0.72;
      }
      .st-active-title {
        font-size: 15px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .st-active-clock {
        font-variant-numeric: tabular-nums;
        font-weight: 700;
        font-size: 14px;
      }
      .st-active-actions {
        margin-top: 10px;
        display: flex;
        gap: 8px;
        justify-content: flex-end;
      }
      .st-idle {
        display: flex;
        align-items: center;
        gap: 8px;
        opacity: 0.78;
        font-size: 13px;
      }
      .st-dot {
        width: 10px;
        height: 10px;
        border-radius: 999px;
        flex-shrink: 0;
      }
      .st-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
        gap: 8px;
        max-height: 44vh;
        overflow-y: auto;
      }
      .st-tile {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px;
        border-radius: 10px;
        border: 1px solid var(--separator-color, rgba(128, 128, 128, 0.25));
        background: transparent;
        color: inherit;
        text-align: left;
        cursor: pointer;
      }
      .st-tile.is-current {
        border-color: rgba(16, 185, 129, 0.8);
        background: rgba(16, 185, 129, 0.12);
      }
      .st-tile-title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 13px;
        font-weight: 500;
      }
      .st-tile-time {
        font-size: 11px;
        opacity: 0.7;
        font-variant-numeric: tabular-nums;
      }
      .st-timeline {
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-height: 46vh;
        overflow-y: auto;
      }
      .st-block {
        display: grid;
        grid-template-columns: 88px 4px 1fr auto;
        align-items: center;
        gap: 8px;
        padding: 6px 8px;
        border-radius: 8px;
        border: 1px solid transparent;
      }
      .st-block.is-active {
        border-color: rgba(16, 185, 129, 0.55);
        background: rgba(16, 185, 129, 0.08);
      }
      .st-block-time {
        font-size: 11px;
        opacity: 0.72;
        font-variant-numeric: tabular-nums;
      }
      .st-block-bar {
        width: 4px;
        height: 18px;
        border-radius: 2px;
      }
      .st-block-title {
        font-size: 13px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .st-block-dur {
        font-size: 12px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .st-summary {
        border-top: 1px solid var(--separator-color, rgba(128, 128, 128, 0.25));
        margin-top: 6px;
        padding-top: 8px;
      }
      .st-summary h3 {
        margin: 0 0 6px;
        font-size: 12px;
        opacity: 0.75;
        text-transform: uppercase;
      }
      .st-summary-row {
        display: flex;
        justify-content: space-between;
        font-size: 13px;
        padding: 2px 0;
      }
      .st-summary-meta {
        opacity: 0.75;
        font-variant-numeric: tabular-nums;
      }
      .st-empty {
        text-align: center;
        opacity: 0.65;
        font-size: 13px;
        margin: 16px 0;
      }
      .st-footer {
        display: flex;
        justify-content: flex-end;
      }
    `,
  ],
})
export class SwipetimesFocusDialogComponent {
  readonly tracker = inject(SwipetimesSessionTrackerService);
  private readonly _taskService = inject(TaskService);
  private readonly _store = inject(Store);
  private readonly _destroyRef = inject(DestroyRef);

  private readonly _todayIds = this._store.selectSignal(selectTodayTaskIds);
  private readonly _taskEntities = this._store.selectSignal(selectTaskEntities);
  private readonly _projectState = this._store.selectSignal(selectProjectFeatureState);
  private readonly _currentId = this._taskService.currentTaskId;

  readonly tab = signal<'switch' | 'timeline'>('switch');
  private _pointerStart: { x: number; y: number } | null = null;

  constructor() {
    this.tracker.init();
    this.tracker.refreshNow();
    const timer = setInterval(() => this.tracker.refreshNow(), 1000);
    this._destroyRef.onDestroy(() => clearInterval(timer));
  }

  readonly activeTask = computed(() => {
    const id = this._currentId();
    if (!id) return null;
    const task = this._taskEntities()[id];
    if (!task) return null;
    const color = task.projectId
      ? this._projectState().entities[task.projectId]?.theme?.primary
      : undefined;
    return {
      id: task.id,
      title: task.title,
      color,
    };
  });

  readonly activeDurationLabel = computed(() => {
    const id = this._currentId();
    if (!id) return '0s';
    const blocks = this.tracker.todayBlocks();
    const active = blocks.find((b) => b.taskId === id && b.isActive);
    return formatCompactDuration(active?.durationMs ?? 0);
  });

  readonly formattedTotal = computed(() =>
    formatCompactDuration(this.tracker.totalTodayMs()),
  );

  readonly quickTasks = computed(() => {
    const entities = this._taskEntities();
    const projects = this._projectState().entities;
    const summaryMap = new Map(
      this.tracker.todaySummary().map((s) => [s.taskId, s.totalDurationMs]),
    );
    return this._todayIds()
      .map((id) => entities[id])
      .filter((t): t is NonNullable<typeof t> => !!t && !t.isDone)
      .slice(0, 24)
      .map((t) => ({
        id: t.id,
        title: t.title,
        color: t.projectId ? projects[t.projectId]?.theme?.primary : undefined,
        timeLabel: formatCompactDuration(summaryMap.get(t.id) ?? t.timeSpent ?? 0),
      }));
  });

  formatDuration(ms: number): string {
    return formatCompactDuration(ms);
  }

  switchTo(taskId: string): void {
    if (this._currentId() === taskId) {
      this._taskService.pauseCurrent();
      return;
    }
    this._taskService.setCurrentId(taskId);
  }

  pause(): void {
    this._taskService.pauseCurrent();
  }

  completeActive(taskId: string): void {
    this._taskService.setDone(taskId);
  }

  onCardPointerDown(event: PointerEvent): void {
    this._pointerStart = { x: event.clientX, y: event.clientY };
  }

  onCardPointerUp(event: PointerEvent): void {
    if (!this._pointerStart) return;
    const dir = shouldTriggerSwipeSwitch(
      this._pointerStart.x,
      this._pointerStart.y,
      event.clientX,
      event.clientY,
      window.innerWidth || 400,
    );
    this._pointerStart = null;
    if (!dir) return;
    const list = this.quickTasks();
    if (list.length < 2) return;
    const idx = list.findIndex((item) => item.id === this._currentId());
    const nextIdx =
      dir === 'next'
        ? (idx + 1 + list.length) % list.length
        : (idx - 1 + list.length) % list.length;
    this._taskService.setCurrentId(list[nextIdx].id);
  }
}
