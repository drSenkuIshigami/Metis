export interface TrackingIntervalRecord {
  taskId: string;
  taskTitle: string;
  dayStr: string;
  startMs: number;
  endMs: number | null;
  projectColor?: string;
}

export interface TimelineBlock {
  taskId: string;
  taskTitle: string;
  dayStr: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  isActive: boolean;
  startLabel: string;
  endLabel: string;
  percentOfDay: number;
  projectColor?: string;
}

export interface TaskTimelineSummary {
  taskId: string;
  taskTitle: string;
  totalDurationMs: number;
  sessionCount: number;
  projectColor?: string;
}

export interface ActiveTaskSnapshot {
  id: string;
  title: string;
  projectColor?: string;
}

export interface TimelineStorageState {
  version: 1;
  records: TrackingIntervalRecord[];
}

export const TIMELINE_STORAGE_KEY = 'metis-local-tracking-timeline-v1';
export const MAX_TIMELINE_RECORDS = 400;
export const TIMELINE_RETENTION_DAYS = 14;
export const MIN_RECORDED_MS = 1000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const toLocalDayStr = (ms: number): string => {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

const formatClockTime = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const localMidnightAfter = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
};

/**
 * Splits a closed interval across local midnight boundaries so daily timeline
 * charts attribute every minute to the calendar day it actually occurred on.
 */
export const splitIntervalByDay = (
  record: TrackingIntervalRecord,
  endMs: number,
): TrackingIntervalRecord[] => {
  const safeEnd = Math.max(record.startMs, endMs);
  if (safeEnd - record.startMs < MIN_RECORDED_MS) {
    return [];
  }
  const out: TrackingIntervalRecord[] = [];
  let cursor = record.startMs;
  while (cursor < safeEnd) {
    const nextBoundary = localMidnightAfter(cursor);
    const segmentEnd = Math.min(safeEnd, nextBoundary);
    if (segmentEnd - cursor >= MIN_RECORDED_MS) {
      out.push({
        taskId: record.taskId,
        taskTitle: record.taskTitle,
        dayStr: toLocalDayStr(cursor),
        startMs: cursor,
        endMs: segmentEnd,
        ...(record.projectColor ? { projectColor: record.projectColor } : {}),
      });
    }
    cursor = segmentEnd;
  }
  return out;
};

/**
 * Records a tracking start, pause, stop, or task switch. Strictly event-driven
 * (never called on per-second ticks) so local storage writes stay minimal and
 * Wi-Fi sync is completely untouched.
 */
export const recordTrackingTransition = (
  state: TimelineStorageState,
  nextTask: ActiveTaskSnapshot | null,
  nowMs: number = Date.now(),
  dayStr: string = toLocalDayStr(nowMs),
): TimelineStorageState => {
  const closed: TrackingIntervalRecord[] = [];
  let alreadyRunningSame = false;

  for (const rec of state.records) {
    if (rec.endMs === null) {
      if (nextTask && rec.taskId === nextTask.id) {
        alreadyRunningSame = true;
        closed.push({
          ...rec,
          taskTitle: nextTask.title,
          ...(nextTask.projectColor ? { projectColor: nextTask.projectColor } : {}),
        });
      } else {
        closed.push(...splitIntervalByDay(rec, nowMs));
      }
    } else {
      closed.push(rec);
    }
  }

  if (nextTask && !alreadyRunningSame) {
    closed.push({
      taskId: nextTask.id,
      taskTitle: nextTask.title,
      dayStr,
      startMs: nowMs,
      endMs: null,
      ...(nextTask.projectColor ? { projectColor: nextTask.projectColor } : {}),
    });
  }

  const retentionMs = TIMELINE_RETENTION_DAYS * MS_PER_DAY;
  const cutoffMs = nowMs - retentionMs;
  const pruned = closed
    .filter((rec) => rec.endMs === null || rec.endMs >= cutoffMs)
    .slice(-MAX_TIMELINE_RECORDS);

  return {
    version: 1,
    records: pruned,
  };
};

export const getDayTimelineBlocks = (
  records: TrackingIntervalRecord[],
  dayStr: string,
  nowMs: number = Date.now(),
): TimelineBlock[] => {
  const blocks: TimelineBlock[] = [];
  for (const rec of records) {
    if (rec.endMs === null) {
      if (rec.dayStr !== dayStr && toLocalDayStr(nowMs) !== dayStr) continue;
      const startOfDay = new Date(`${dayStr}T00:00:00`).getTime();
      const effectiveStart = Math.max(rec.startMs, startOfDay);
      const effectiveEnd = Math.max(effectiveStart, nowMs);
      const durationMs = effectiveEnd - effectiveStart;
      blocks.push({
        taskId: rec.taskId,
        taskTitle: rec.taskTitle,
        dayStr,
        startMs: effectiveStart,
        endMs: effectiveEnd,
        durationMs,
        isActive: true,
        startLabel: formatClockTime(effectiveStart),
        endLabel: 'Now',
        percentOfDay: Math.min(100, (durationMs / MS_PER_DAY) * 100),
        ...(rec.projectColor ? { projectColor: rec.projectColor } : {}),
      });
    } else if (rec.dayStr === dayStr) {
      const durationMs = Math.max(0, rec.endMs - rec.startMs);
      blocks.push({
        taskId: rec.taskId,
        taskTitle: rec.taskTitle,
        dayStr,
        startMs: rec.startMs,
        endMs: rec.endMs,
        durationMs,
        isActive: false,
        startLabel: formatClockTime(rec.startMs),
        endLabel: formatClockTime(rec.endMs),
        percentOfDay: Math.min(100, (durationMs / MS_PER_DAY) * 100),
        ...(rec.projectColor ? { projectColor: rec.projectColor } : {}),
      });
    }
  }
  return blocks.sort((a, b) => a.startMs - b.startMs);
};

export const summarizeTimelineByTask = (
  blocks: TimelineBlock[],
): TaskTimelineSummary[] => {
  const map = new Map<string, TaskTimelineSummary>();
  for (const block of blocks) {
    const existing = map.get(block.taskId);
    if (existing) {
      existing.totalDurationMs += block.durationMs;
      existing.sessionCount += 1;
      existing.taskTitle = block.taskTitle;
      if (block.projectColor) existing.projectColor = block.projectColor;
    } else {
      map.set(block.taskId, {
        taskId: block.taskId,
        taskTitle: block.taskTitle,
        totalDurationMs: block.durationMs,
        sessionCount: 1,
        ...(block.projectColor ? { projectColor: block.projectColor } : {}),
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.totalDurationMs - a.totalDurationMs);
};

export const formatCompactDuration = (ms: number): string => {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours === 0) return `${mins}m`;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
};

/**
 * Checks whether a horizontal swipe should switch the active focus task while
 * avoiding Android's edge-back system gesture zones.
 */
export const shouldTriggerSwipeSwitch = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  viewportWidth: number,
): 'next' | 'prev' | null => {
  const EDGE_MARGIN_PX = 36;
  const MIN_SWIPE_PX = 68;
  const MAX_VERTICAL_RATIO = 0.55;

  if (startX < EDGE_MARGIN_PX || startX > viewportWidth - EDGE_MARGIN_PX) {
    return null;
  }
  const dx = endX - startX;
  const dy = Math.abs(endY - startY);
  if (Math.abs(dx) < MIN_SWIPE_PX) return null;
  if (dy > Math.abs(dx) * MAX_VERTICAL_RATIO) return null;
  return dx < 0 ? 'next' : 'prev';
};

export const emptyTimelineState = (): TimelineStorageState => ({
  version: 1,
  records: [],
});

export const loadTimelineState = (
  storage: Pick<Storage, 'getItem'> | null = typeof localStorage !== 'undefined'
    ? localStorage
    : null,
): TimelineStorageState => {
  if (!storage) return emptyTimelineState();
  try {
    const raw = storage.getItem(TIMELINE_STORAGE_KEY);
    if (!raw) return emptyTimelineState();
    const parsed = JSON.parse(raw) as Partial<TimelineStorageState>;
    if (parsed.version !== 1 || !Array.isArray(parsed.records)) {
      return emptyTimelineState();
    }
    const valid = parsed.records.filter(
      (r): r is TrackingIntervalRecord =>
        !!r &&
        typeof r.taskId === 'string' &&
        typeof r.taskTitle === 'string' &&
        typeof r.dayStr === 'string' &&
        typeof r.startMs === 'number' &&
        (r.endMs === null || typeof r.endMs === 'number'),
    );
    return { version: 1, records: valid.slice(-MAX_TIMELINE_RECORDS) };
  } catch {
    return emptyTimelineState();
  }
};

export const saveTimelineState = (
  state: TimelineStorageState,
  storage: Pick<Storage, 'setItem'> | null = typeof localStorage !== 'undefined'
    ? localStorage
    : null,
): void => {
  if (!storage) return;
  try {
    storage.setItem(TIMELINE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota errors gracefully; tracking continues in store state.
  }
};
