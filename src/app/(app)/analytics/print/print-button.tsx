"use client";

import { btnCls } from "@/components/ui";

export function PrintButton() {
  return <button type="button" className={btnCls.primary} onClick={() => window.print()}>Print / Save as PDF</button>;
}
