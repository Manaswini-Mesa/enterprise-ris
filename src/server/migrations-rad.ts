/** Module-owned migration (Radiologist workspace). Add new tables/columns needed by this module only. */
export const MIGRATION_RAD = {
  id: "020_rad",
  sql: /* sql */ `
SELECT 1;
`,
};
