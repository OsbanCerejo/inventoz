"use strict";

// When the daily backup is due, in the owner's time zone (DST-safe: compares the local date and HH:MM).
// Started after today's time, the first backup is tomorrow's: a redeploy at noon doesn't dump during the
// working day. A failed run is retried twice, 30 minutes apart, then waits for the next day.

const zoned = (date, timeZone) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hhmm: `${parts.hour}:${parts.minute}` };
};

const createSchedule = ({ time, timeZone, startedAt = new Date(), retries = 2, retryDelayMs = 30 * 60 * 1000 }) => {
  const start = zoned(startedAt, timeZone);
  let doneDay = start.hhmm >= time ? start.day : null; // already past today's time: start tomorrow
  let retryAt = null;
  let retriesLeft = retries;

  return {
    /** True when a backup should start now. */
    due(now) {
      const z = zoned(now, timeZone);
      if (retryAt) return now.getTime() >= retryAt;
      return z.hhmm >= time && z.day !== doneDay;
    },
    /** Record the outcome of the run that `due` started. */
    finished(now, ok) {
      // The day's scheduled run has happened, whatever its outcome; retries don't move the day.
      if (!retryAt) doneDay = zoned(now, timeZone).day;
      if (ok || retriesLeft === 0) {
        retryAt = null;
        retriesLeft = retries;
        return null;
      }
      retriesLeft -= 1;
      retryAt = now.getTime() + retryDelayMs;
      return new Date(retryAt);
    },
    state: () => ({ doneDay, retryAt: retryAt ? new Date(retryAt).toISOString() : null, retriesLeft }),
  };
};

module.exports = { zoned, createSchedule };
