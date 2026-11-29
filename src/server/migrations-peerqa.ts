/** Module-owned migration (Peer review + QA). Add new tables/columns needed by these modules only. */
export const MIGRATION_PEERQA = {
  id: "030_peerqa",
  sql: /* sql */ `
SELECT 1;
`,
};
