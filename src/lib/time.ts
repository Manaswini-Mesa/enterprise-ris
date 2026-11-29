/**
 * Timezone-aware helpers. All timestamps are stored as timestamptz (UTC);
 * the hospital timezone (default Asia/Kolkata) is applied only for display and
 * for turning "a local date + local time" into an instant.
 */
import { TZDate } from "@date-fns/tz";

export const DEFAULT_TZ = "Asia/Kolkata";

type D = Date | string | number | null | undefined;
const toDate = (d: D) => (d == null ? null : d instanceof Date ? d : new Date(d));

function fmt(d: D, opts: Intl.DateTimeFormatOptions, tz = DEFAULT_TZ) {
  const x = toDate(d);
  if (!x || Number.isNaN(x.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", { timeZone: tz, ...opts }).format(x);
}
export const fmtDate = (d: D, tz?: string) => fmt(d, { day: "2-digit", month: "short", year: "numeric" }, tz);
export const fmtTime = (d: D, tz?: string) => fmt(d, { hour: "2-digit", minute: "2-digit", hour12: false }, tz);
export const fmtDateTime = (d: D, tz?: string) =>
  fmt(d, { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }, tz);
export const fmtWeekday = (d: D, tz?: string) => fmt(d, { weekday: "short", day: "2-digit", month: "short" }, tz);

/** 'YYYY-MM-DD' of an instant in the given timezone. */
export function localDateStr(d: D = new Date(), tz = DEFAULT_TZ): string {
  const x = toDate(d)!;
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(x);
  return p; // en-CA formats as YYYY-MM-DD
}
/** 'HH:MM' of an instant in the given timezone. */
export function localTimeStr(d: D, tz = DEFAULT_TZ): string {
  return fmt(d, { hour: "2-digit", minute: "2-digit", hour12: false }, tz);
}
/** Instant for a local wall-clock date ('YYYY-MM-DD') and time ('HH:MM') in tz. DST-safe. */
export function zonedInstant(date: string, time: string, tz = DEFAULT_TZ): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  return new Date(new TZDate(y, m - 1, d, hh, mm, 0, tz).getTime());
}
export function addDaysStr(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + days));
  return x.toISOString().slice(0, 10);
}
export const addMinutes = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
export function minutesBetween(a: D, b: D) {
  const x = toDate(a), y = toDate(b);
  if (!x || !y) return null;
  return Math.round((y.getTime() - x.getTime()) / 60_000);
}
export function humanDuration(min: number | null | undefined) {
  if (min == null || Number.isNaN(min)) return "—";
  const neg = min < 0;
  const m = Math.abs(Math.round(min));
  const s = m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  return neg ? `-${s}` : s;
}
export function ageFromDob(dob: string | null | undefined, today = new Date()) {
  if (!dob) return null;
  const [y, m, d] = dob.split("-").map(Number);
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 < m || (today.getMonth() + 1 === m && today.getDate() < d)) age--;
  return age;
}
