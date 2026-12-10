/**
 * Slack message timestamps (`"1755624008.123456"`, epoch seconds with a
 * microsecond fraction): the one definition of "usable" and of "which
 * instant", shared by the composer, the fetch layer and the event reader, so
 * the day an event names is always the day the composer files the message
 * under. Pure arithmetic, no clock and no `Date`: an Events receiver runs on
 * internet traffic and should not load more than it needs.
 */

const MS_PER_DAY = 86_400_000;

/**
 * A string of finite epoch seconds, bounded on both sides: a huge value
 * would make an invalid instant whose compare rewrites a digest on every run
 * forever.
 */
export function isParseableTs(ts: unknown): ts is string {
  if (typeof ts !== "string") return false;
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 && seconds < 1e11;
}

/**
 * The instant a usable ts names, in epoch milliseconds. Floor, never round:
 * rounding pushes a ts in a day's last half millisecond (…59.9995 and up)
 * into the next day, past the second a fetch window's `oldest`/`latest` was
 * cut at. Callers check `isParseableTs` first.
 */
export function tsToMs(ts: string): number {
  return Math.floor(Number(ts) * 1000);
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** UTC `YYYY-MM-DD` of a non-negative epoch-ms instant (the proleptic Gregorian civil calendar). */
function civilDay(ms: number): string {
  // Days since 1970-01-01, shifted to an era starting 0000-03-01, so a
  // leap day is the last day of its year.
  const z = Math.floor(ms / MS_PER_DAY) + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** `YYYY-MM-DDTHH:MM:SS.mmmZ` of an epoch-ms instant, as `toISOString` writes it for years 0–9999. */
export function isoOfMs(ms: number): string {
  const inDay = ms - Math.floor(ms / MS_PER_DAY) * MS_PER_DAY;
  const h = Math.floor(inDay / 3_600_000);
  const m = Math.floor((inDay % 3_600_000) / 60_000);
  const s = Math.floor((inDay % 60_000) / 1000);
  return `${civilDay(ms)}T${pad(h)}:${pad(m)}:${pad(s)}.${pad(inDay % 1000, 3)}Z`;
}

/** The UTC day (`YYYY-MM-DD`) a Slack ts falls on, or null when it is not a usable ts. */
export function dayOfTs(ts: unknown): string | null {
  return isParseableTs(ts) ? civilDay(tsToMs(ts)) : null;
}
