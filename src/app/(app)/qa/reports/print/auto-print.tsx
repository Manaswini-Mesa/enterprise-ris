"use client";

import { useEffect } from "react";
import { btnCls } from "@/components/ui";

/** Opens the browser print dialog once the page has rendered (choose "Save as PDF"). */
export function AutoPrint() {
  useEffect(() => {
    const t = setTimeout(() => window.print(), 300);
    return () => clearTimeout(t);
  }, []);
  return <button type="button" className={btnCls.secondary + " print:hidden"} onClick={() => window.print()}>Print / save as PDF</button>;
}
