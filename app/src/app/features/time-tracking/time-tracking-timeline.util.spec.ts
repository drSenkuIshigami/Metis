import {
  emptyTimelineState,
  formatCompactDuration,
  getDayTimelineBlocks,
  recordTrackingTransition,
  shouldTriggerSwipeSwitch,
  summarizeTimelineByTask,
  toLocalDayStr,
} from './time-tracking-timeline.util';

describe('time-tracking-timeline.util', () => {
  it('records start, switch, and pause transitions without duplicates', () => {
    const t0 = new Date('2026-12-27T09:00:00').getTime();
    const t1 = new Date('2026-12-27T09:30:00').getTime();
    const t2 = new Date('2026-12-27T10:15:00').getTime();
    const day = toLocalDayStr(t0);

    let state = emptyTimelineState();
    state = recordTrackingTransition(state, { id: 'a', title: 'Design' }, t0, day);
    // Repeated transition on same task must not duplicate running row
    state = recordTrackingTransition(
      state,
      { id: 'a', title: 'Design v2' },
      t0 + 5000,
      day,
    );
    expect(state.records.length).toBe(1);
    expect(state.records[0].taskTitle).toBe('Design v2');

    // Switch flushes task A and starts task B
    state = recordTrackingTransition(state, { id: 'b', title: 'Code' }, t1, day);
    expect(state.records.length).toBe(2);
    expect(state.records[0].endMs).toBe(t1);
    expect(state.records[1].endMs).toBeNull();

    // Pause closes task B
    state = recordTrackingTransition(state, null, t2, day);
    expect(state.records.every((r) => r.endMs !== null)).toBe(true);

    const blocks = getDayTimelineBlocks(state.records, day, t2);
    expect(blocks.length).toBe(2);
    const summary = summarizeTimelineByTask(blocks);
    expect(summary[0].taskId).toBe('b');
    expect(formatCompactDuration(summary[0].totalDurationMs)).toBe('45m');
    expect(formatCompactDuration(summary[1].totalDurationMs)).toBe('30m');
  });

  it('splits overnight sessions cleanly across midnight boundaries', () => {
    const start = new Date('2026-12-26T23:30:00').getTime();
    const end = new Date('2026-12-27T00:30:00').getTime();
    let state = recordTrackingTransition(
      emptyTimelineState(),
      { id: 'night', title: 'Late wrap-up' },
      start,
    );
    state = recordTrackingTransition(state, null, end);

    const day1 = getDayTimelineBlocks(state.records, '2026-12-26', end);
    const day2 = getDayTimelineBlocks(state.records, '2026-12-27', end);
    expect(day1.length).toBe(1);
    expect(day2.length).toBe(1);
    expect(Math.round(day1[0].durationMs / 60000)).toBe(30);
    expect(Math.round(day2[0].durationMs / 60000)).toBe(30);
  });

  it('respects Android edge-back gesture zones during swipe switch checks', () => {
    expect(shouldTriggerSwipeSwitch(10, 200, 180, 200, 400)).toBeNull();
    expect(shouldTriggerSwipeSwitch(390, 200, 200, 200, 400)).toBeNull();
    expect(shouldTriggerSwipeSwitch(200, 200, 100, 205, 400)).toBe('next');
    expect(shouldTriggerSwipeSwitch(200, 200, 310, 205, 400)).toBe('prev');
    expect(shouldTriggerSwipeSwitch(200, 200, 100, 320, 400)).toBeNull();
  });
});
