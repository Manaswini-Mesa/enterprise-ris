import type { ReactNode } from "react";

/**
 * Small server-rendered SVG charts. Single series, one hue (brand blue), thin marks with 4px rounded
 * data ends anchored to the baseline, recessive axes, native hover tooltips (<title>) on every mark,
 * and a table view for every chart (identity/value never depend on colour).
 */

const BAR = "#2563EB";
const GRID = "#E5E7EB";
const INK = "#6B7280";

export type Datum = { label: string; value: number; display?: string; hint?: string };

const fmt = (v: number, unit = "") => `${Number.isInteger(v) ? v.toLocaleString("en-IN") : v.toFixed(1)}${unit}`;

export function ChartCard({ title, subtitle, children, data, unit, empty }: {
  title: string; subtitle?: string; children: ReactNode; data: Datum[]; unit?: string; empty?: string;
}) {
  return (
    <section className="rounded-lg border border-line bg-surface">
      <header className="border-b border-line px-4 py-2.5">
        <h2 className="text-sm font-semibold text-navy">{title}</h2>
        
      </header>
      <div className="p-4">
        {data.length === 0 ? <p className="py-8 text-center text-sm text-muted">{empty ?? "No records in this period."}</p> : children}
        {data.length > 0 && (
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted">Table view</summary>
            <table className="mt-1 w-full">
              <tbody>
                {data.map((d) => (
                  <tr key={d.label} className="border-b border-line last:border-0">
                    <td className="py-1 pr-2">{d.label}</td>
                    <td className="py-1 text-right tabular">{d.display ?? fmt(d.value, unit)}</td>
                    {d.hint !== undefined && <td className="py-1 pl-2 text-muted">{d.hint}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </div>
    </section>
  );
}

/** Horizontal bars: categories with long names (rooms, radiologists, modalities). */
export function HBars({ data, unit = "", max }: { data: Datum[]; unit?: string; max?: number }) {
  const m = max ?? Math.max(1, ...data.map((d) => d.value));
  return (
    <ul className="space-y-1.5" role="list">
      {data.map((d) => {
        const pct = Math.max(0, Math.min(100, (d.value / m) * 100));
        return (
          <li key={d.label} className="grid grid-cols-[minmax(7rem,11rem)_1fr_auto] items-center gap-2 text-xs" title={`${d.label}: ${d.display ?? fmt(d.value, unit)}${d.hint ? ` (${d.hint})` : ""}`}>
            <span className="truncate text-ink">{d.label}</span>
            <span className="relative h-3 rounded-r bg-canvas">
              <span className="absolute inset-y-0 left-0 rounded-r" style={{ width: `${pct}%`, background: BAR, borderTopRightRadius: 4, borderBottomRightRadius: 4 }} />
            </span>
            <span className="w-16 text-right tabular text-ink">{d.display ?? fmt(d.value, unit)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Vertical columns over time (daily/weekly/monthly counts). Labels thinned to avoid collisions. */
export function Columns({ data, unit = "", height = 160 }: { data: Datum[]; unit?: string; height?: number }) {
  const W = 640, padL = 32, padB = 22, padT = 8;
  const m = Math.max(1, ...data.map((d) => d.value));
  const nice = Math.ceil(m / 5) * 5 || 5;
  const n = data.length;
  const slot = (W - padL) / Math.max(1, n);
  const bw = Math.max(3, Math.min(28, slot - 2));
  const every = Math.ceil(n / 8);
  const y = (v: number) => padT + (height - padT - padB) * (1 - v / nice);
  return (
    <svg viewBox={`0 0 ${W} ${height}`} className="h-auto w-full" role="img" aria-label="Column chart">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={padL} x2={W} y1={y(nice * f)} y2={y(nice * f)} stroke={GRID} strokeWidth={1} />
          <text x={padL - 4} y={y(nice * f) + 3} fontSize={10} fill={INK} textAnchor="end">{fmt(nice * f)}</text>
        </g>
      ))}
      {data.map((d, i) => {
        const x = padL + i * slot + (slot - bw) / 2;
        const top = y(d.value);
        const h = Math.max(0, height - padB - top);
        const r = Math.min(4, bw / 2, h);
        return (
          <g key={d.label}>
            <rect x={x - 1} y={padT} width={bw + 2} height={height - padB - padT} fill="transparent">
              <title>{`${d.label}: ${d.display ?? fmt(d.value, unit)}${d.hint ? ` (${d.hint})` : ""}`}</title>
            </rect>
            {h > 0 && (
              <path pointerEvents="none" fill={BAR}
                d={`M${x},${height - padB} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${height - padB} Z`} />
            )}
            {i % every === 0 && <text x={x + bw / 2} y={height - 6} fontSize={10} fill={INK} textAnchor="middle">{d.label}</text>}
          </g>
        );
      })}
    </svg>
  );
}

/** Donut for part-to-whole with few categories. Each slice gets an explicit colour (status colours where meaningful) and a labelled legend. */
export function Donut({ data, colors }: { data: Datum[]; colors: string[] }) {
  const total = data.reduce((n, d) => n + d.value, 0) || 1;
  const R = 52, C = 2 * Math.PI * R;
  let acc = 0;
  return (
    <div className="flex flex-wrap items-center gap-5">
      <svg viewBox="0 0 140 140" className="h-36 w-36 shrink-0" role="img" aria-label="Donut chart">
        <circle cx="70" cy="70" r={R} fill="none" stroke="#F3F4F6" strokeWidth="18" />
        {data.map((d, i) => {
          const len = (d.value / total) * C;
          const el = (
            <circle key={d.label} cx="70" cy="70" r={R} fill="none" stroke={colors[i % colors.length]} strokeWidth="18"
              strokeDasharray={`${Math.max(0, len - 2)} ${C}`} strokeDashoffset={-acc} transform="rotate(-90 70 70)">
              <title>{`${d.label}: ${d.value}`}</title>
            </circle>
          );
          acc += len;
          return el;
        })}
        <text x="70" y="68" textAnchor="middle" fontSize="22" fontWeight="600" fill="#0B1220">{total === 1 && data.every((d) => !d.value) ? 0 : data.reduce((n, d) => n + d.value, 0)}</text>
        <text x="70" y="86" textAnchor="middle" fontSize="10" fill="#6B7280">total</text>
      </svg>
      <ul className="space-y-1 text-xs">
        {data.map((d, i) => (
          <li key={d.label} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: colors[i % colors.length] }} aria-hidden />
            <span className="text-ink">{d.label}</span>
            <span className="tabular font-medium text-navy">{d.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
