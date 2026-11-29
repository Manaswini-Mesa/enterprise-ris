import { afterAll, describe, expect, it } from "vitest";
import { closeDb, query } from "@/server/db";

const count = async (sql: string) => (await query<{ n: number }>(sql))[0].n;

describe("demo seed", () => {
  afterAll(closeDb);
  it("creates the required volume of realistic data", async () => {
    expect(await count("SELECT count(*)::int n FROM patients")).toBe(50);
    expect(await count("SELECT count(*)::int n FROM practitioners")).toBe(10);
    expect(await count("SELECT count(*)::int n FROM staff WHERE kind='technician'")).toBe(5);
    expect(await count("SELECT count(*)::int n FROM rooms")).toBe(6);
    expect(await count("SELECT count(*)::int n FROM procedures")).toBe(30);
    expect(await count("SELECT count(*)::int n FROM appointments")).toBeGreaterThanOrEqual(90);
    expect(await count("SELECT count(*)::int n FROM radiology_orders")).toBeGreaterThanOrEqual(75);
    expect(await count("SELECT count(*)::int n FROM studies")).toBeGreaterThanOrEqual(55);
    expect(await count("SELECT count(*)::int n FROM radiology_reports")).toBeGreaterThanOrEqual(38);
    expect(await count("SELECT count(*)::int n FROM peer_review_cases")).toBe(20);
    expect(await count("SELECT count(*)::int n FROM qa_audits")).toBe(10);
    expect(await count("SELECT count(*)::int n FROM capa_records")).toBe(10);
    expect(await count("SELECT count(*)::int n FROM incidents")).toBe(10);
  });
  it("has no double-booked rooms, radiologists or technicians among live bookings", async () => {
    const clashes = await count(`
      SELECT count(*)::int n FROM appointment_resources a JOIN appointment_resources b
        ON a.resource_type=b.resource_type AND a.resource_id=b.resource_id AND a.id<b.id
       AND a.start_at < b.end_at AND b.start_at < a.end_at
      WHERE NOT a.released AND NOT b.released`);
    expect(clashes).toBe(0);
  });
  it("prints a distribution summary", async () => {
    const rows = await query(`SELECT 'appt' k, status, count(*)::int n FROM appointments GROUP BY status
      UNION ALL SELECT 'report', status, count(*)::int FROM radiology_reports GROUP BY status
      UNION ALL SELECT 'study', status, count(*)::int FROM studies GROUP BY status
      UNION ALL SELECT 'order', status, count(*)::int FROM radiology_orders GROUP BY status ORDER BY 1,2`);
    console.log(JSON.stringify(rows));
  });
});
