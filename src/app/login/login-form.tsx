"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Loader2 } from "lucide-react";
import { btnCls, cx, inputCls } from "@/components/ui";
import { loginAction } from "../actions";

export function LoginForm() {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const email = useRef<HTMLInputElement>(null);
  const pw = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const h = (e: MouseEvent) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".demo-fill");
      if (b && email.current && pw.current) {
        email.current.value = b.dataset.fill!;
        pw.current.value = "Demo@1234";
        pw.current.focus();
      }
    };
    document.addEventListener("click", h);
    return () => document.removeEventListener("click", h);
  }, []);
  return (
    <form
      className="mt-5 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        start(async () => {
          const r = await loginAction(fd);
          if (r.ok) router.push(String(r.data ?? "/"));
          else setError(r.error);
        });
      }}
    >
      <label className="block text-xs font-medium">
        Email
        <input ref={email} name="email" type="email" autoComplete="username" required className={cx(inputCls, "mt-1")} />
      </label>
      <label className="block text-xs font-medium">
        Password
        <input ref={pw} name="password" type="password" autoComplete="current-password" required className={cx(inputCls, "mt-1")} />
      </label>
      {error && <div role="alert" className="rounded-md bg-crit-soft px-3 py-2 text-sm text-crit">{error}</div>}
      <button type="submit" disabled={pending} className={cx(btnCls.primary, "w-full py-2")}>
        {pending && <Loader2 className="h-4 w-4 animate-spin" />}Sign in
      </button>
    </form>
  );
}
