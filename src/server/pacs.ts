import "server-only";

/**
 * Open-source Web PACS adapter (DICOMweb QIDO-RS) + DICOM viewer links.
 *
 * Default: the public Orthanc demo server operated by UCLouvain, which serves de-identified sample studies
 * and hosts the open-source OHIF and Stone Web viewers. Override with DICOMWEB_BASE_URL / PACS_VIEWER_BASE
 * to point at your own Orthanc (or any DICOMweb PACS).
 *
 * Demo patients in MRis are synthetic, so they have no images on that server. The study page therefore shows a
 * public *reference* study of the same modality, clearly labelled as not belonging to the patient.
 */
export const PACS_DICOMWEB = (process.env.DICOMWEB_BASE_URL ?? "https://orthanc.uclouvain.be/demo/dicom-web").replace(/\/$/, "");
export const PACS_VIEWER = (process.env.PACS_VIEWER_BASE ?? "https://orthanc.uclouvain.be/demo").replace(/\/$/, "");
export const PACS_NAME = process.env.PACS_NAME ?? "Orthanc demo PACS (UCLouvain, public sample data)";

const DICOM_MODALITY: Record<string, string[]> = {
  MR: ["MR"], CT: ["CT"], XR: ["CR", "DX"], US: ["US"], MG: ["MG"], PET: ["PT"], FL: ["RF", "XA"], DEXA: ["DX", "CR"],
};

type Ref = { uid: string; description: string; modality: string };
const cache = new Map<string, { at: number; ref: Ref | null }>();

async function qido(modality: string): Promise<Ref | null> {
  const res = await fetch(`${PACS_DICOMWEB}/studies?ModalitiesInStudy=${encodeURIComponent(modality)}&limit=3&includefield=00081030`, {
    headers: { Accept: "application/dicom+json" }, signal: AbortSignal.timeout(5000), cache: "no-store",
  });
  if (!res.ok) throw new Error(`QIDO-RS responded ${res.status}`);
  const json = (await res.json()) as Record<string, { Value?: unknown[] }>[];
  const s = json.find((x) => x["0020000D"]?.Value?.[0]);
  if (!s) return null;
  return { uid: String(s["0020000D"].Value![0]), description: String(s["00081030"]?.Value?.[0] ?? `${modality} study`), modality };
}

/** A public reference study for a modality (cached 1 h). Returns null when the PACS is unreachable. */
export async function referenceStudy(modalityId: string): Promise<(Ref & { ohif: string; stone: string }) | null> {
  const hit = cache.get(modalityId);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.ref ? withViewers(hit.ref) : null;
  let ref: Ref | null = null;
  try {
    for (const m of [...(DICOM_MODALITY[modalityId] ?? []), "CT"]) {
      ref = await qido(m);
      if (ref) break;
    }
  } catch (e) {
    console.error("[pacs] QIDO failed", e);
    ref = null;
  }
  cache.set(modalityId, { at: Date.now(), ref });
  return ref ? withViewers(ref) : null;
}

const withViewers = (r: Ref) => ({
  ...r,
  ohif: `${PACS_VIEWER}/ohif/viewer?StudyInstanceUIDs=${encodeURIComponent(r.uid)}`,
  stone: `${PACS_VIEWER}/stone-webviewer/index.html?study=${encodeURIComponent(r.uid)}`,
});

/** Live connectivity check used by Settings → Integrations. */
export async function pingPacs(): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`${PACS_DICOMWEB}/studies?limit=1`, { headers: { Accept: "application/dicom+json" }, signal: AbortSignal.timeout(5000), cache: "no-store" });
    return { ok: res.ok, message: `${PACS_NAME}: QIDO-RS responded ${res.status}.` };
  } catch (e) {
    return { ok: false, message: `${PACS_NAME}: connection failed (${e instanceof Error ? e.message : "unknown error"}).` };
  }
}
