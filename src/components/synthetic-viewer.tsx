"use client";

import { useState } from "react";

type Series = { id: string; series_number: number; description: string | null; num_images: number };

/**
 * Viewer-style panel for demonstration studies. Images are generated shapes, permanently watermarked
 * "SYNTHETIC": they show where images sit in the reporting window and are never diagnostic.
 */
export function SyntheticViewer({ series, modality }: { series: Series[]; modality: string }) {
  const [sel, setSel] = useState(0);
  const s = series[sel];
  const [slice, setSlice] = useState(Math.ceil((s?.num_images ?? 1) / 2));
  if (!s) return null;
  const n = Math.max(1, s.num_images);
  const t = slice / n; // 0..1 through the volume
  const head = modality === "MR" || modality === "CT";
  return (
    <div className="overflow-hidden rounded-md border border-line bg-black text-white">
      <div className="relative aspect-[4/3] w-full">
        <Slice t={t} seed={sel} head={head} />
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <span className="rotate-[-18deg] text-2xl font-bold tracking-widest text-white/15">SYNTHETIC · NOT DIAGNOSTIC</span>
        </div>
        <div className="absolute left-2 top-2 text-[11px] leading-4 text-white/80">
          <div>{modality} · Se {s.series_number} {s.description}</div>
          <div>Im {slice} / {n}</div>
        </div>
        <div className="absolute bottom-2 right-2 text-[11px] text-white/60">Demo images</div>
      </div>
      <div className="flex items-center gap-2 border-t border-white/10 px-3 py-2">
        <input aria-label="Slice" type="range" min={1} max={n} value={Math.min(slice, n)} onChange={(e) => setSlice(Number(e.target.value))} className="flex-1 accent-[#2563EB]" />
      </div>
      <div className="flex gap-2 overflow-x-auto border-t border-white/10 p-2">
        {series.map((x, i) => (
          <button key={x.id} type="button" onClick={() => { setSel(i); setSlice(Math.ceil(Math.max(1, x.num_images) / 2)); }}
            className={`w-20 shrink-0 rounded border ${i === sel ? "border-[#2563EB]" : "border-white/15"} p-1 text-left`}>
            <div className="aspect-square w-full overflow-hidden rounded-sm"><Slice t={0.5} seed={i} head={head} small /></div>
            <div className="mt-1 truncate text-[10px] text-white/80">{x.series_number}. {x.description}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function Slice({ t, seed, head, small }: { t: number; seed: number; head: boolean; small?: boolean }) {
  const r = 0.55 + 0.4 * Math.sin(Math.PI * Math.min(1, Math.max(0, t)));
  const tone = [70, 95, 120, 85, 105, 60][seed % 6];
  const id = `g${seed}${small ? "s" : ""}`;
  return (
    <svg viewBox="0 0 400 300" className="h-full w-full" aria-hidden>
      <defs>
        <radialGradient id={id} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={`rgb(${tone + 60},${tone + 60},${tone + 60})`} />
          <stop offset="80%" stopColor={`rgb(${tone},${tone},${tone})`} />
          <stop offset="100%" stopColor="rgb(20,20,20)" />
        </radialGradient>
      </defs>
      <rect width="400" height="300" fill="black" />
      {head ? (
        <>
          <ellipse cx="200" cy="150" rx={120 * r} ry={135 * r} fill="rgb(200,200,200)" />
          <ellipse cx="200" cy="150" rx={110 * r} ry={124 * r} fill={`url(#${id})`} />
          <ellipse cx="185" cy="150" rx={14 * r} ry={34 * r} fill="rgb(30,30,30)" />
          <ellipse cx="215" cy="150" rx={14 * r} ry={34 * r} fill="rgb(30,30,30)" />
        </>
      ) : (
        <>
          <ellipse cx="200" cy="150" rx={170 * r} ry={115 * r} fill={`url(#${id})`} />
          <ellipse cx="200" cy="175" rx={22 * r} ry={22 * r} fill="rgb(220,220,220)" />
          <ellipse cx="150" cy="135" rx={45 * r} ry={35 * r} fill="rgb(140,140,140)" />
          <ellipse cx="255" cy="140" rx={35 * r} ry={30 * r} fill="rgb(110,110,110)" />
        </>
      )}
    </svg>
  );
}
