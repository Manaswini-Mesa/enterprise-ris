"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  BarChart3, Bell, CalendarClock, ChevronLeft, ChevronRight, LayoutDashboard, LogOut, Menu, ScanLine, Search, Settings, ShieldCheck, Users, X,
} from "lucide-react";
import type { NavItem } from "@/lib/nav";
import { cx, inputCls } from "./ui";

const ICONS = { BarChart3, Bell, CalendarClock, LayoutDashboard, ScanLine, Settings, ShieldCheck, Users } as const;
const MODULE_ACCENT = { ma: "bg-ma", rad: "bg-rad", peer: "bg-peer", qa: "bg-qa" } as const;

export function Sidebar({ items, unread }: { items: NavItem[]; unread: number }) {
  const path = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const isActive = (href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(href + "/"));

  const content = (
    <nav aria-label="Main" className="flex h-full flex-col">
      <div className="flex h-14 items-center gap-2 border-b border-white/10 px-4">
        <div className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-white/10 text-sm font-bold text-white" aria-hidden>R</div>
        {!collapsed && <div className="leading-tight"><div className="text-sm font-semibold text-white">Northgate RIS</div><div className="text-[11px] text-white/60">Radiology Information System</div></div>}
      </div>
      <ul className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {items.map((it) => {
          const Icon = ICONS[it.icon as keyof typeof ICONS] ?? LayoutDashboard;
          const active = isActive(it.href);
          return (
            <li key={it.key}>
              <Link href={it.href} onClick={() => setMobileOpen(false)} title={collapsed ? it.label : undefined}
                aria-current={active && path === it.href ? "page" : undefined}
                className={cx("relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm",
                  active ? "bg-white/12 font-medium text-white" : "text-white/75 hover:bg-white/8 hover:text-white")}>
                {active && it.module && <span className={cx("absolute left-0 top-1.5 h-6 w-1 rounded-r", MODULE_ACCENT[it.module])} aria-hidden />}
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                {!collapsed && <span className="flex-1 truncate">{it.label}</span>}
                {it.key === "notifications" && unread > 0 && (
                  <span className={cx("rounded-full bg-crit px-1.5 text-[11px] font-semibold text-white", collapsed && "absolute right-1 top-1")}>{unread > 99 ? "99+" : unread}</span>
                )}
              </Link>
              {!collapsed && active && it.children && it.children.length > 1 && (
                <ul className="mb-1 ml-6 mt-0.5 space-y-0.5 border-l border-white/10 pl-2">
                  {it.children.map((ch) => (
                    <li key={ch.href}>
                      <Link href={ch.href} onClick={() => setMobileOpen(false)} aria-current={path === ch.href ? "page" : undefined}
                        className={cx("block rounded px-2 py-1 text-[13px]", path === ch.href || (ch.href !== it.href && path.startsWith(ch.href + "/")) ? "bg-white/10 text-white" : "text-white/65 hover:text-white")}>
                        {ch.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" onClick={() => setCollapsed((c) => !c)} className="hidden items-center gap-2 border-t border-white/10 px-4 py-2.5 text-xs text-white/60 hover:text-white lg:flex">
        {collapsed ? <ChevronRight className="h-4 w-4" /> : <><ChevronLeft className="h-4 w-4" /> Collapse</>}
      </button>
    </nav>
  );

  return (
    <>
      <button type="button" aria-label="Open navigation" onClick={() => setMobileOpen(true)} className="no-print fixed left-3 top-3 z-40 rounded-md bg-sidebar p-2 text-white lg:hidden">
        <Menu className="h-4 w-4" />
      </button>
      {mobileOpen && <div className="fixed inset-0 z-40 bg-black/30 lg:hidden" onClick={() => setMobileOpen(false)} aria-hidden />}
      <aside className={cx("no-print fixed inset-y-0 left-0 z-50 bg-sidebar transition-all lg:sticky lg:top-0 lg:h-screen lg:translate-x-0",
        collapsed ? "w-16" : "w-60", mobileOpen ? "translate-x-0" : "-translate-x-full")}>
        <button type="button" aria-label="Close navigation" onClick={() => setMobileOpen(false)} className="absolute right-2 top-4 text-white/70 lg:hidden"><X className="h-4 w-4" /></button>
        {content}
      </aside>
    </>
  );
}

export function Topbar({ user, roles, activeRole, roleLabels, switchRole, logout, unread, demoNote, viewAs }: {
  user: string; roles: string[]; activeRole: string; roleLabels: Record<string, string>; unread: number; demoNote?: string | null;
  /** Open demo: show a prominent "View as <role>" switch instead of login-based roles. */
  viewAs?: boolean;
  switchRole: (role: string) => Promise<unknown>; logout: () => Promise<void>;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <header className="no-print sticky top-0 z-30 border-b border-line bg-surface/95 backdrop-blur">
      {demoNote && <div className="bg-warn-soft px-4 py-1 text-center text-xs text-warn">{demoNote}</div>}
      <div className="flex h-14 items-center gap-3 pl-14 pr-4 lg:pl-6">
        <form action="/search" className="relative max-w-md flex-1" role="search">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-muted" aria-hidden />
          <input name="q" aria-label="Global search" placeholder="Search patient, MRN, phone, order, accession, report, doctor…" className={cx(inputCls, "pl-8")} />
        </form>
        <div className="ml-auto flex items-center gap-3">
          <Link href="/notifications" className="relative rounded-md p-1.5 text-muted hover:bg-canvas hover:text-navy" aria-label={`Notifications, ${unread} unread`}>
            <Bell className="h-5 w-5" />
            {unread > 0 && <span className="absolute -right-0.5 -top-0.5 rounded-full bg-crit px-1 text-[10px] font-semibold text-white">{unread > 99 ? "99+" : unread}</span>}
          </Link>
          {viewAs ? (
            <label className="flex items-center gap-2 text-xs text-muted">
              <span className="hidden sm:inline">View as</span>
              <select aria-label="View the application as role" disabled={pending} value={activeRole}
                className="rounded-md border border-brand/50 bg-brand-soft px-2 py-1.5 text-sm font-medium text-navy focus:outline-none focus:ring-2 focus:ring-brand/30"
                onChange={(e) => start(async () => { await switchRole(e.target.value); router.push("/"); router.refresh(); })}>
                {roles.map((r) => <option key={r} value={r}>{roleLabels[r]}</option>)}
              </select>
            </label>
          ) : null}
          <div className="hidden text-right sm:block">
            <div className="text-sm font-medium text-navy">{user}</div>
            {!viewAs && roles.length > 1 ? (
              <select aria-label="Active role" disabled={pending} value={activeRole} className="rounded border-0 bg-transparent p-0 text-xs text-muted"
                onChange={(e) => start(async () => { await switchRole(e.target.value); router.push("/"); router.refresh(); })}>
                {roles.map((r) => <option key={r} value={r}>{roleLabels[r]}</option>)}
              </select>
            ) : <div className="text-xs text-muted">{roleLabels[activeRole]}</div>}
          </div>
          <button type="button" aria-label="Sign out" title="Sign out" className="rounded-md p-1.5 text-muted hover:bg-canvas hover:text-navy"
            onClick={() => start(async () => { await logout(); router.push("/login"); })}>
            <LogOut className="h-5 w-5" />
          </button>
        </div>
      </div>
    </header>
  );
}
