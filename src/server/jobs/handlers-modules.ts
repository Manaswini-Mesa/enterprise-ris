import type { Queryable } from "../db";
import type { Actor } from "../core";

/** Job handlers delegating to peer-review and QA services (wired once those modules land). */
export const MODULE_HANDLERS: Record<string, (c: Queryable, a: Actor, now: Date) => Promise<string>> = {};
