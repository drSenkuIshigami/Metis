import { computed, DestroyRef, inject, Injectable, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { distinctUntilChanged, withLatestFrom } from 'rxjs/operators';
import { TaskService } from '../tasks/task.service';
import { selectProjectFeatureState } from '../project/store/project.reducer';
import {
  emptyTimelineState,
  getDayTimelineBlocks,
  loadTimelineState,
  recordTrackingTransition,
  saveTimelineState,
  summarizeTimelineByTask,
  TimelineStorageState,
  toLocalDayStr,
} from './time-tracking-timeline.util';

/**
 * Local-only Swipetimes-style session interval recorder.
 * Subscribes strictly to active task ID transitions (start / switch / pause)
 * and persists to localStorage — zero per-second writes and zero sync schema churn.
 */
@Injectable({ providedIn: 'root' })
export class SwipetimesSessionTrackerService {
  private readonly _taskService = inject(TaskService);
  private readonly _store = inject(Store);
  private readonly _destroyRef = inject(DestroyRef);
  private _initialized = false;

  readonly state = signal<TimelineStorageState>(loadTimelineState());
  readonly todayStr = signal<string>(toLocalDayStr(Date.now()));
  readonly nowTick = signal<number>(Date.now());

  readonly todayBlocks = computed(() =>
    getDayTimelineBlocks(this.state().records, this.todayStr(), this.nowTick()),
  );

  readonly todaySummary = computed(() => summarizeTimelineByTask(this.todayBlocks()));

  readonly totalTodayMs = computed(() =>
    this.todayBlocks().reduce((sum, b) => sum + b.durationMs, 0),
  );

  init(): void {
    if (this._initialized) return;
    this._initialized = true;

    this._taskService.currentTask$
      .pipe(
        distinctUntilChanged((prev, curr) => prev?.id === curr?.id),
        withLatestFrom(this._store.select(selectProjectFeatureState)),
        takeUntilDestroyed(this._destroyRef),
      )
      .subscribe(([task, projectState]) => {
        const nowMs = Date.now();
        const dayStr = toLocalDayStr(nowMs);
        this.todayStr.set(dayStr);
        this.nowTick.set(nowMs);
        const color = task?.projectId
          ? projectState.entities[task.projectId]?.theme?.primary
          : undefined;
        const next = recordTrackingTransition(
          this.state(),
          task
            ? {
                id: task.id,
                title: task.title,
                ...(color ? { projectColor: color } : {}),
              }
            : null,
          nowMs,
          dayStr,
        );
        this.state.set(next);
        saveTimelineState(next);
      });
  }

  refreshNow(): void {
    const nowMs = Date.now();
    this.todayStr.set(toLocalDayStr(nowMs));
    this.nowTick.set(nowMs);
  }

  clearToday(): void {
    const dayStr = toLocalDayStr(Date.now());
    const remaining = this.state().records.filter(
      (r) => r.endMs === null || r.dayStr !== dayStr,
    );
    const next: TimelineStorageState = { version: 1, records: remaining };
    this.state.set(next);
    saveTimelineState(next);
  }

  resetAll(): void {
    const next = emptyTimelineState();
    this.state.set(next);
    saveTimelineState(next);
  }
}
