import { addDaysStr, localDateStr, zonedInstant } from "@/lib/time";
import { invalid } from "../core";

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate a local date string ('YYYY-MM-DD'). */
export function assertDate(v: string | null | undefined, label: string): string {
  if (!v || !DATE_RE.test(v) || Number.isNaN(new Date(v + "T00:00:00Z").getTime())) {
    throw invalid(`${label} must be a valid date (YYYY-MM-DD).`);
  }
  return v;
}

/** Inclusive local date range → [startInstant, endInstantExclusive). */
export function rangeInstants(from: string, to: string): [Date, Date] {
  return [zonedInstant(from, "00:00"), zonedInstant(addDaysStr(to, 1), "00:00")];
}

/** Normalise a from/to pair from user input (defaults: last `days` days ending today). */
export function normaliseRange(from?: string | null, to?: string | null, days = 30) {
  const today = localDateStr();
  const t = to && DATE_RE.test(to) ? to : today;
  const f = from && DATE_RE.test(from) ? from : addDaysStr(t, -(days - 1));
  if (f > t) throw invalid("The start date must be on or before the end date.");
  return { from: f, to: t };
}

export function requireText(v: unknown, label: string, min = 1): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) {
    throw invalid(min > 1 ? `${label} is required (at least ${min} characters).` : `${label} is required.`);
  }
  return s;
}

export const optText = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000) + 1;
}
