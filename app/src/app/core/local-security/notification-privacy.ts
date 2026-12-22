import { signal } from '@angular/core';

export type NotificationPrivacy = 'visible' | 'unlock' | 'silent';
const key = 'metis-notification-privacy';
const saved = localStorage.getItem(key);
export const notificationPrivacy = signal<NotificationPrivacy>(
  saved === 'visible' || saved === 'silent' ? saved : 'unlock',
);

const native = (
  window as unknown as {
    SUPAndroid?: { setNotificationPrivacy?(mode: string, locked: boolean): void };
  }
).SUPAndroid;

export const updateNotificationLock = (locked: boolean): void => {
  native?.setNotificationPrivacy?.(notificationPrivacy(), locked);
};

export const setNotificationPrivacy = (
  mode: NotificationPrivacy,
  locked: boolean,
): void => {
  if (!['visible', 'unlock', 'silent'].includes(mode)) return;
  notificationPrivacy.set(mode);
  localStorage.setItem(key, mode);
  updateNotificationLock(locked);
};
