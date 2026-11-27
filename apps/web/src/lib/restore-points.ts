import type { Snapshot } from '@beacon/core';

/** The part of the day a restore point was taken in, for "Restore to before this morning". */
export type DayPart = 'morning' | 'afternoon' | 'evening';

export function dayPartOf(date: Date): DayPart {
  const hour = date.getHours();
  return hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
}

export const isSameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * The most recent "before service" restore point of a show, the one the friendly "Restore to
 * before this morning" option offers. `null` when no service has started since the show was made
 * (or since automatic restore points exist).
 */
export function latestServicePoint(
  snapshots: readonly Snapshot[],
  showId: string | null,
): Snapshot | null {
  let latest: Snapshot | null = null;
  for (const snapshot of snapshots) {
    if (snapshot.showId !== showId || snapshot.kind !== 'auto' || snapshot.reason !== 'service') {
      continue;
    }
    if (latest === null || snapshot.createdAt > latest.createdAt) latest = snapshot;
  }
  return latest;
}

/**
 * Which headline words a restore point gets: "this morning" when it was taken earlier today, in
 * the morning, and so on; any other day is named by its date and time instead.
 */
export function headlineKind(createdAt: string, now: Date): DayPart | 'earlier' {
  const taken = new Date(createdAt);
  return isSameDay(taken, now) ? dayPartOf(taken) : 'earlier';
}
