export type SyncFeedbackState = 'idle' | 'working' | 'success' | 'warning' | 'error';

export const SYNC_FEEDBACK_HOLD_MS: Record<
  Exclude<SyncFeedbackState, 'idle' | 'working'>,
  number
> = {
  success: 4500,
  warning: 5000,
  error: 5500,
};

export const classifyWifiSyncStatus = (
  busy: boolean,
  statusText: string,
): SyncFeedbackState => {
  if (busy) return 'working';
  const text = statusText.trim().toLowerCase();
  if (!text) return 'idle';

  if (
    /(\bstarting\b|\bsyncing\b|\bsynchronizing\b|\bconnecting\b|\breconnecting\b|\bdiscovering\b|\bloading\b|\bpreparing\b|\bwaiting\b|\bchecking\b|…|\.\.\.)/.test(
      text,
    )
  ) {
    return 'working';
  }

  if (
    /(\bcould not\b|\bunable\b|\bfailed\b|\berror\b|\brefused\b|\bdenied\b|\binvalid\b|\b503\b|\boffline\b|\btimeout\b|\btimed out\b|\brevoked\b|\bexpired\b|\bbusy\b)/.test(
      text,
    )
  ) {
    return 'error';
  }

  if (
    /(\bconflict\b|\bcancelled\b|\bcanceled\b|\bnetwork changed\b|\bchoose a\b|\bscan the qr\b|\breconnect on android\b|\bwarning\b|\bkeep metis open\b|\bno host\b)/.test(
      text,
    )
  ) {
    return 'warning';
  }

  if (
    /(\bsynchronized\b|\bsynced\b|\bsaved\b|\bconnected\b|\bpaired\b|\bupdated\b|\brevised\b|\bcomplete\b|\bcompleted\b|\bdone\b|\bready\b|\bremoved\b|\bdisconnected\b)/.test(
      text,
    )
  ) {
    return 'success';
  }

  return 'idle';
};
