/** Belgrade calendar day as YYYY-MM-DD. The akcija is valid through its end date. */
export function belgradeCalendarDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Belgrade",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Store end dates are saved as DD.MM.YYYY. Anything else is left untouched. */
export function parseOfferEndDate(raw: string | null | undefined): string | null {
  const match = String(raw ?? "").trim().match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[3]}-${match[2]}-${match[1]}`;
}

/**
 * True only when the printed end date is a real day strictly before today in Belgrade.
 * The end day itself is still an active akcija. Missing or unreadable dates are not expired.
 */
export function isOfferEnded(
  offerEndsOn: string | null | undefined,
  now = new Date(),
): boolean {
  const end = parseOfferEndDate(offerEndsOn);
  if (!end) return false;
  return end < belgradeCalendarDate(now);
}
