const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** When a video was added: "Today, 6:41 PM", "Yesterday, 9:05 AM", else the date and time. */
export function formatAdded(ms: number, now = Date.now()): string {
  const day = (t: number) => new Date(t).toDateString();
  if (day(ms) === day(now)) return `Today, ${TIME.format(ms)}`;
  if (day(ms) === day(now - 86_400_000)) return `Yesterday, ${TIME.format(ms)}`;
  return DATE_TIME.format(ms);
}
