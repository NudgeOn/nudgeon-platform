"use client";

import { PRODUCT_NAME } from "@/lib/brand";
import Link from "next/link";
import { usePathname, useRouter, useSelectedLayoutSegment } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ApiError } from "@nudgeon/api-client";
import { LocaleSwitcher } from "@/components/locale-switcher";
import { api } from "@/lib/api";

const pages: ReadonlyArray<readonly [string, string, string?]> = [
  ["/", "shell.dashboard"], ["/onboarding", "dashboard.openOnboarding"],
  ["/journeys", "dashboard.nav.journeys"], ["/segments", "dashboard.nav.segments"],
  ["/logs", "dashboard.nav.logs"], ["/users", "dashboard.nav.users"], ["/data", "dashboard.nav.data"],
  ["/in-app", "dashboard.nav.inApp", "journeys:read"], ["/email-templates", "dashboard.nav.emailTemplates", "journeys:read"],
  ["/channels/alimtalk", "dashboard.nav.alimtalk", "journeys:read"], ["/settings", "dashboard.nav.settings"],
  ["/team", "dashboard.nav.team", "team:read"], ["/audit", "dashboard.nav.audit", "team:read"],
];

export function ConsoleShell({ children }: { children: ReactNode }) {
  const segment = useSelectedLayoutSegment();
  if (segment === "login" || segment === "signup" || segment === "/_not-found") return children;
  return <SessionShell>{children}</SessionShell>;
}

function SessionShell({ children }: { children: ReactNode }) {
  const t = useTranslations();
  const router = useRouter();
  const pathname = usePathname();
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.auth.me(), retry: false });
  const logout = useMutation({
    mutationFn: () => api.auth.logout(),
    onSuccess: (result) => window.location.replace(result.redirect ?? "/login"),
  });
  const signedOut = me.error instanceof ApiError && me.error.status === 401;
  useEffect(() => {
    if (signedOut) {
      const { pathname, search, hash } = window.location;
      window.location.replace("/login?return_to=" + encodeURIComponent(pathname + search + hash));
    }
  }, [signedOut]);
  if (signedOut || me.isPending) return <p role="status" className="p-6">{t("dashboard.loading")}</p>;
  if (me.isError) return <div role="alert" className="p-6">{t("shell.sessionError")}{" "}
    <button className="underline" onClick={() => void me.refetch()}>{t("welcome.retry")}</button></div>;

  const available = pages.filter((page) => !page[2] || me.data.permissions?.includes(page[2]));
  const current = available.find(([url]) => pathname === url || pathname.startsWith(url + "/"));
  return <>
    <header className="border-b border-border bg-card">
      <nav className="mx-auto flex min-h-14 max-w-[78rem] flex-wrap items-center gap-3 py-2 px-4 sm:px-8" aria-label={t("shell.navigation")}>
        <Link href="/" className="font-bold text-primary">{PRODUCT_NAME}</Link>
        <select aria-label={t("shell.navigation")} value={current?.[0] ?? ""} onChange={(e) => { if (window.dispatchEvent(new Event("console-navigation", { cancelable: true }))) router.push(e.target.value); }}
          className="min-w-0 max-w-full rounded border border-border bg-background px-2 py-1 text-sm">
          {!current && <option value="">{t("shell.navigation")}</option>}
          {available.map(([url, label]) => <option key={url} value={url}>{t(label)}</option>)}
        </select>
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-3 text-sm">
          <span className="break-all" title={me.data.email}>{me.data.name || me.data.email} · {t("team.roles." + me.data.role)}</span>
          <button type="button" className="underline" disabled={logout.isPending} onClick={() => logout.mutate()}>{t("dashboard.logout")}</button>
          <LocaleSwitcher />
        </div>
        {logout.isError && <p role="alert">{t("shell.logoutError")}</p>}
      </nav>
    </header>
    <div className="console-content">{children}</div>
  </>;
}
