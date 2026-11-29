/** Module-owned migration (platform: admin, jobs, analytics, integrations). */
export const MIGRATION_PLATFORM = {
  id: "040_platform",
  sql: /* sql */ `
SELECT 1;
`,
};
