import "server-only";
import { revalidatePath } from "next/cache";
import { AppError, type Conflict } from "./core";

export type ActionResult<T = unknown> =
  | { ok: true; data?: T; message?: string }
  | { ok: false; error: string; code: string; conflicts?: Conflict[] };

/**
 * Wrap a server action body: converts AppError (validation, permission, conflict, invalid
 * transition) into a structured result the UI can show, logs unexpected errors server-side
 * without leaking internals, and revalidates the given paths on success.
 */
export async function runAction<T>(
  fn: () => Promise<T | { data?: T; message?: string }>,
  opts: { revalidate?: string[]; message?: string } = {},
): Promise<ActionResult<T>> {
  try {
    const out = await fn();
    for (const p of opts.revalidate ?? ["/", "layout"]) {
      if (p === "layout") revalidatePath("/", "layout");
      else revalidatePath(p);
    }
    if (out && typeof out === "object" && ("message" in out || "data" in out) && !Array.isArray(out)) {
      const o = out as { data?: T; message?: string };
      return { ok: true, data: o.data, message: o.message ?? opts.message };
    }
    return { ok: true, data: out as T, message: opts.message };
  } catch (e) {
    if (e instanceof AppError) return { ok: false, error: e.message, code: e.code, conflicts: e.conflicts };
    // Next.js redirect/notFound must propagate.
    if (e && typeof e === "object" && "digest" in e && String((e as { digest: string }).digest).startsWith("NEXT_")) throw e;
    const pgCode = (e as { code?: string })?.code;
    if (pgCode === "23505") return { ok: false, code: "DUPLICATE", error: "This record already exists (duplicate detected). Refresh and try again." };
    if (pgCode === "23503") return { ok: false, code: "REFERENCE", error: "A referenced record no longer exists. Refresh and try again." };
    if (pgCode === "23514" || pgCode === "22P02") return { ok: false, code: "VALIDATION", error: "Some values are not valid. Check the form and try again." };
    console.error("[action] unexpected error", e);
    return { ok: false, code: "INTERNAL", error: "Something went wrong. Nothing was saved. Please try again; if it persists, contact the administrator." };
  }
}

/** Read a FormData into a plain object of strings (checkboxes → "on"). */
export function formObject(fd: FormData): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, v] of fd.entries()) if (typeof v === "string") o[k] = v.trim();
  return o;
}
