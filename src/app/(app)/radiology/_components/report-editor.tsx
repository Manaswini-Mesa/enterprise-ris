"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Eye, FileText, Loader2, Save } from "lucide-react";
import { btnCls, cx, inputCls } from "@/components/ui";
import type { ActionResult } from "@/components/client";

const KEYS = ["clinical_indication", "examination", "technique", "comparison", "findings", "impression", "recommendations"] as const;
type Key = (typeof KEYS)[number];
const LABELS: Record<Key, string> = {
  clinical_indication: "Clinical indication", examination: "Examination", technique: "Technique", comparison: "Comparison",
  findings: "Findings", impression: "Impression", recommendations: "Recommendations",
};
const ROWS: Record<Key, number> = { clinical_indication: 2, examination: 1, technique: 2, comparison: 2, findings: 8, impression: 4, recommendations: 2 };
const TEMPLATE_KEYS: Key[] = ["technique", "findings", "impression", "recommendations"];

type Template = { id: string; name: string; modality_id: string; sections: Record<string, string> };
type SaveFn = (reportId: string, sections: Record<string, string>, lockVersion: number, explicit: boolean) => Promise<ActionResult>;

const hhmm = (d: Date) => d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });

/**
 * Structured report editor. Autosaves every `autosaveSeconds` while there are unsaved changes (no version created),
 * "Save draft" creates a version snapshot. Optimistic locking: a conflict keeps the typed text and offers recovery.
 */
export function ReportEditor({
  reportId, initial, lockVersion, autosaveSeconds, templates, defaultTemplateId, save, printHref,
}: {
  reportId: string; initial: Record<Key, string>; lockVersion: number; autosaveSeconds: number; templates: Template[];
  defaultTemplateId: string | null; save: SaveFn; printHref: string;
}) {
  const router = useRouter();
  const [s, setS] = useState<Record<Key, string>>(initial);
  const [lock, setLock] = useState(lockVersion);
  const [dirty, setDirty] = useState(false);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [error, setError] = useState<{ msg: string; conflict: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [pending, start] = useTransition();
  const [tplId, setTplId] = useState(defaultTemplateId ?? templates[0]?.id ?? "");
  const tpl = templates.find((t) => t.id === tplId);
  const state = useRef({ s, lock, dirty, saving, conflict: false });
  state.current = { s, lock, dirty, saving, conflict: !!error?.conflict };

  const doSave = useCallback(async (explicit: boolean) => {
    const cur = state.current;
    if (cur.saving || cur.conflict) return false;
    if (!explicit && !cur.dirty) return true;
    setSaving(true);
    const snapshot = cur.s;
    try {
      const r = await save(reportId, snapshot, cur.lock, explicit);
      if (r.ok) {
        const d = r.data as { lockVersion: number; savedAt: string } | undefined;
        if (d) setLock(d.lockVersion);
        setSavedAt(d?.savedAt ? new Date(d.savedAt) : new Date());
        setError(null);
        // Only clear dirty if nothing changed while saving.
        if (state.current.s === snapshot) setDirty(false);
        if (explicit) start(() => router.refresh());
        return true;
      }
      setError({ msg: r.error ?? "Save failed.", conflict: r.code === "EDIT_CONFLICT" });
      return false;
    } catch {
      setError({ msg: "Could not reach the server. Your text is kept in the editor; autosave will retry.", conflict: false });
      return false;
    } finally {
      setSaving(false);
    }
  }, [reportId, save, router]);

  useEffect(() => {
    const ms = Math.max(5, autosaveSeconds) * 1000;
    const t = setInterval(() => { if (state.current.dirty) void doSave(false); }, ms);
    return () => clearInterval(t);
  }, [autosaveSeconds, doSave]);

  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (state.current.dirty) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, []);

  useEffect(() => {
    (window as unknown as { __radEditorDirty?: boolean }).__radEditorDirty = dirty || saving;
    return () => { (window as unknown as { __radEditorDirty?: boolean }).__radEditorDirty = false; };
  }, [dirty, saving]);

  const set = (k: Key, v: string) => { setS((p) => ({ ...p, [k]: v })); setDirty(true); };
  const applyTemplate = () => {
    if (!tpl) return;
    const hasText = TEMPLATE_KEYS.some((k) => s[k].trim() && s[k].trim() !== (tpl.sections[k] ?? "").trim());
    if (hasText && !window.confirm("Replace Technique, Findings, Impression and Recommendations with the template text? Other sections are kept.")) return;
    setS((p) => ({ ...p, ...Object.fromEntries(TEMPLATE_KEYS.map((k) => [k, tpl.sections[k] ?? ""])) }));
    setDirty(true);
  };
  const insertNormal = (k: Key) => {
    const t = tpl?.sections[k];
    if (!t) return;
    set(k, s[k].trim() ? `${s[k].trimEnd()}\n${t}` : t);
  };
  const copyMine = async () => {
    const txt = KEYS.map((k) => `${LABELS[k].toUpperCase()}\n${s[k]}`).join("\n\n");
    try { await navigator.clipboard.writeText(txt); window.alert("Your text was copied to the clipboard."); } catch { window.alert("Copy failed — select the text manually."); }
  };
  const missing = !s.findings.trim() || !s.impression.trim();

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2 rounded-md border border-line bg-canvas p-2">
        <label className="text-xs font-medium text-muted">Template
          <select className={cx(inputCls, "mt-0.5 min-w-48")} value={tplId} onChange={(e) => setTplId(e.target.value)}>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.modality_id})</option>)}
          </select>
        </label>
        <button type="button" className={btnCls.secondary} onClick={applyTemplate} disabled={!tpl}><FileText className="h-4 w-4" aria-hidden />Apply template</button>
        <span className="ml-auto text-xs text-muted" aria-live="polite">
          {saving ? "Saving…" : error ? <span className="text-crit">Not saved</span> : dirty ? "Unsaved changes" : savedAt ? `Saved ${hhmm(savedAt)}` : "No changes yet"}
          {" · "}autosave every {autosaveSeconds}s
        </span>
      </div>

      {error && (
        <div role="alert" className="rounded-md bg-crit-soft px-3 py-2 text-sm text-crit ring-1 ring-inset ring-crit/25">
          <div className="font-medium">{error.msg}</div>
          {error.conflict ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={btnCls.secondary} onClick={copyMine}>Copy my text</button>
              <button type="button" className={btnCls.primary} onClick={() => { setDirty(false); window.location.reload(); }}>Reload latest version</button>
            </div>
          ) : (
            <button type="button" className={cx(btnCls.secondary, "mt-2")} onClick={() => { setError(null); void doSave(false); }}>Retry save</button>
          )}
        </div>
      )}

      {KEYS.map((k) => (
        <div key={k}>
          <div className="mb-1 flex items-center justify-between gap-2">
            <label htmlFor={`sec-${k}`} className="text-xs font-semibold text-navy">
              {LABELS[k]}{(k === "findings" || k === "impression") && <span className="text-crit" aria-hidden> *</span>}
              {(k === "findings" || k === "impression") && <span className="sr-only"> (required)</span>}
            </label>
            {TEMPLATE_KEYS.includes(k) && tpl?.sections[k] && (
              <button type="button" className={btnCls.ghost} onClick={() => insertNormal(k)} title={`Insert the standard ${LABELS[k].toLowerCase()} text from “${tpl.name}”`}>
                Insert normal text
              </button>
            )}
          </div>
          <textarea id={`sec-${k}`} rows={ROWS[k]} value={s[k]} onChange={(e) => set(k, e.target.value)}
            className={cx(inputCls, "font-[inherit] leading-relaxed", k === "findings" && "min-h-40")} />
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
        <button type="button" className={btnCls.primary} disabled={saving || pending || !!error?.conflict} onClick={() => void doSave(true)}>
          {saving || pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Save className="h-4 w-4" aria-hidden />}Save draft
        </button>
        <button type="button" className={btnCls.secondary} disabled={saving || !!error?.conflict} onClick={async () => {
          const w = window.open("about:blank", "_blank");
          const ok = await doSave(false);
          if (w) w.location.href = printHref; else if (ok) window.location.href = printHref;
        }}><Eye className="h-4 w-4" aria-hidden />Preview</button>
        {missing && <span className="text-xs text-warn">Findings and Impression are required before submitting or signing.</span>}
      </div>
    </div>
  );
}

/** Blocks workflow forms (submit, sign) while the editor holds unsaved text, so the signed text is what was saved. */
export function UnsavedGuard({ children }: { children: React.ReactNode }) {
  return (
    <div onSubmitCapture={(e) => {
      if ((window as unknown as { __radEditorDirty?: boolean }).__radEditorDirty) {
        e.preventDefault();
        e.stopPropagation();
        window.alert("The report has unsaved changes. Click “Save draft” first so the saved text is what gets submitted or signed.");
      }
    }}>{children}</div>
  );
}
