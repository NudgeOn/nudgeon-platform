"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import Link from "next/link";
import type { AuditEntry } from "@nudgeon/api-client";
import { api } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/** 감사 로그 조회 (R-16, DEV-sub-07 T-9). team:read 권한 필요. */
export default function AuditPage() {
  const t = useTranslations("audit");
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.auth.me(), retry: false });
  const canRead = (me.data?.permissions ?? []).includes("team:read");
  const audit = useQuery({
    queryKey: ["audit"],
    queryFn: () => api.audit.list(200),
    enabled: canRead,
  });

  function actionLabel(action: string) {
    const key = "actions." + action;
    if (t.has(key)) return t(key);
    if (action.startsWith("mcp.tool.")) return t("tool", { name: action.slice("mcp.tool.".length) });
    return action;
  }

  if (me.isPending) return <Shell><p className="text-sm text-muted-foreground">{t("loading")}</p></Shell>;
  if (!canRead) return <Shell><p className="text-sm text-destructive">{t("noPermission")}</p></Shell>;

  return (
    <Shell>
      <Card>
        <CardHeader className="p-4">
          <CardTitle className="text-sm">{t("recent", { count: audit.data?.entries.length ?? 0 })}</CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="p-3">{t("col.time")}</th>
                  <th className="p-3">{t("col.actor")}</th>
                  <th className="p-3">{t("col.action")}</th>
                  <th className="p-3">{t("col.target")}</th>
                  <th className="p-3">IP</th>
                  <th className="p-3">{t("col.detail")}</th>
                </tr>
              </thead>
              <tbody>
                {audit.data?.entries.map((e: AuditEntry) => (
                  <tr key={e.id} className="border-b border-border/50 align-top">
                    <td className="p-3 whitespace-nowrap font-mono text-xs">
                      {new Date(e.created_at).toISOString().replace("T", " ").slice(0, 19)}
                    </td>
                    <td className="p-3">{e.actor_email ?? "—"}</td>
                    <td className="p-3"><span className="font-medium">{actionLabel(e.action)}</span></td>
                    <td className="p-3 text-xs">
                      {e.target_type ? `${e.target_type}` : "—"}
                      {e.target_id ? <span className="block font-mono text-muted-foreground">{e.target_id.slice(0, 8)}…</span> : null}
                    </td>
                    <td className="p-3 font-mono text-xs">{e.ip ?? "—"}</td>
                    <td className="p-3 text-xs">
                      {e.detail && Object.keys(e.detail).length > 0 ? (
                        <Detail value={e.detail} />
                      ) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {audit.isPending && <p className="p-4 text-sm text-muted-foreground">{t("loadingEntries")}</p>}
          {audit.data?.entries.length === 0 && <p className="p-4 text-sm text-muted-foreground">{t("empty")}</p>}
        </CardContent>
      </Card>
      <p className="mt-4 text-xs text-muted-foreground">
        {t("footnote")}
      </p>
    </Shell>
  );
}

function Detail({ value }: { value: unknown }) {
  const t = useTranslations("audit");
  if (value == null) return <>—</>;
  if (Array.isArray(value)) return <ul className="list-inside list-disc">
    {value.map((item, index) => <li key={index}><Detail value={item} /></li>)}
  </ul>;
  if (typeof value === "object") return <dl className="grid gap-1">
    {Object.entries(value).map(([key, item]) => <div key={key}>
      <dt className="font-medium">{t.has("fields." + key) ? t("fields." + key) : key.replaceAll("_", " ")}</dt>
      <dd className="break-words"><Detail value={item} /></dd>
    </div>)}
  </dl>;
  const label = String(value);
  return <>{t.has("values." + label) ? t("values." + label) : label}</>;
}

function Shell({ children }: { children: React.ReactNode }) {
  const t = useTranslations("audit");
  return (
    <main className="mx-auto max-w-5xl p-8">
      <header className="mb-6">
        <p className="text-sm text-muted-foreground"><Link href="/" className="underline">{t("backToDashboard")}</Link></p>
        <h1 className="mt-2 text-2xl font-bold">{t("title")}</h1>
      </header>
      {children}
    </main>
  );
}
