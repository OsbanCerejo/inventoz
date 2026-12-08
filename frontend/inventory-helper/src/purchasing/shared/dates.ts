// Dates on Purchasing screens. Calendar dates travel as "YYYY-MM-DD" and are shown without any time-zone shift;
// timestamps travel as ISO strings and are shown in the employee's local time.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Today in the employee's time zone, as "YYYY-MM-DD". */
export const todayIso = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** "2026-12-04" → "Dec 4, 2026". Anything else is shown as it is; empty → "—". */
export const formatDate = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
};

/** "2026-12-08" → "Dec 8" (no year), e.g. for the "Before Dec 8" tag. Empty → Dec 8, the old-data cut-off day. */
export const shortDay = (iso: string | null | undefined): string => formatDate(iso || "2026-12-08").replace(/, \d{4}$/, "");

/** The local date of an ISO timestamp: "2026-12-05T03:16:00Z" in New York → "Dec 4, 2026" (formatDate would say Dec 5). */
export const formatLocalDate = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
};

/** An ISO timestamp in local time: "Dec 4, 2026, 3:05 PM". */
export const formatDateTime = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const h = d.getHours();
  const time = `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}, ${time}`;
};

/** Whole days from date a to date b (both "YYYY-MM-DD"). */
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

/** "today", "1 day old", "13 days old". */
export const ageText = (days: number | null | undefined): string => {
  if (days === null || days === undefined) return "";
  if (days <= 0) return "today";
  return days === 1 ? "1 day old" : `${days} days old`;
};
