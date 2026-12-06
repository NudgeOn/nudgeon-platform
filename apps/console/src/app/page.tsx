"use client";

import { useQuery, useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "@/lib/api";
import { useAppId } from "./use-app-id";
import { useState } from "react";
import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export default function DashboardPage() {
  const t = useTranslations("dashboard");
  const router = useRouter();
  const me = useQuery({ queryKey: ["me"], queryFn: () => api.auth.me(), retry: false });
  const appId = useAppId();
  const dashboard = useQuery({
    queryKey: ["dashboard", appId],
    queryFn: () => api.analytics.dashboard(appId!),
    enabled: !!appId,
  });
  const usage = useQuery({
    queryKey: ["usage", appId],
    queryFn: () => api.analytics.usage(appId!),
    enabled: !!appId,
  });
  const uninstalls = useQuery({
    queryKey: ["uninstalls", appId],
    queryFn: () => api.analytics.uninstalls(appId!, 30),
    enabled: !!appId,
  });
  const [confirmSweep, setConfirmSweep] = useState(false);
  const sweep = useMutation({
    mutationFn: () => api.analytics.uninstallSweep(appId!),
    onSuccess: () => uninstalls.refetch(),
  });

  if (me.isPending || me.isError) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <p className="text-sm text-muted-foreground">{t("loading")}</p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-4xl p-8">
      <header className="mb-8 flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 break-words">
          <h1 className="text-2xl font-bold">{t("title")}</h1>
        </div>
      </header>

      {/* today metrics (PRD-07) */}
      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label={t("stat.sentToday")} value={dashboard.data?.today.sent ?? 0} />
        <Stat label={t("stat.failedToday")} value={dashboard.data?.today.failed ?? 0} accent={(dashboard.data?.today.failed ?? 0) > 0} />
        <Stat label={t("stat.skippedToday")} value={dashboard.data?.today.skipped ?? 0} />
        <Stat label={t("stat.activeJourneys")} value={dashboard.data?.active_journeys ?? 0} />
      </div>
      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-3">
        <Stat label={t("stat.dau")} value={usage.data?.dau_today ?? 0} />
        <Stat label={t("stat.mau")} value={usage.data?.mau_30d ?? 0} />
        <Stat
          label={t("stat.uninstalls", { count: uninstalls.data?.uninstalls ?? 0 })}
          value={uninstalls.data ? ((uninstalls.data.uninstall_rate ?? 0) * 100).toFixed(2) + "%" : "—"}
          accent={(uninstalls.data?.uninstalls ?? 0) > 0}
        />
        <Stat
          label={t("stat.sends30d")}
          value={usage.data?.sends_30d.reduce((a, b) => a + b.sent, 0) ?? 0}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("getStarted")}</CardTitle>
          <CardDescription>
            {t("getStartedDescription")}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2 [&>button]:shrink-0 [&>button]:whitespace-nowrap">
          <Button onClick={() => router.push("/onboarding")}>{t("openOnboarding")}</Button>
          <Button variant="outline" onClick={() => router.push("/segments")}>
            {t("nav.segments")}
          </Button>
          <Button variant="outline" onClick={() => router.push("/journeys")}>
            {t("nav.journeys")}
          </Button>
          <Button variant="outline" onClick={() => router.push("/logs")}>
            {t("nav.logs")}
          </Button>
          <Button variant="outline" onClick={() => router.push("/users")}>
            {t("nav.users")}
          </Button>
          <Button variant="outline" onClick={() => router.push("/data")}>
            {t("nav.data")}
          </Button>
          <Button variant="outline" onClick={() => router.push("/settings")}>
            {t("nav.settings")}
          </Button>
          {me.data.permissions?.includes("journeys:read") && (
            <>
              <Button variant="outline" onClick={() => router.push("/in-app")}>{t("nav.inApp")}</Button>
              <Button variant="outline" onClick={() => router.push("/email-templates")}>
                {t("nav.emailTemplates")}
              </Button>
              <Button variant="outline" onClick={() => router.push("/channels/alimtalk")}>
                {t("nav.alimtalk")}
              </Button>
            </>
          )}
          {me.data.permissions?.includes("journeys:activate") && (
            <Button variant="outline" disabled={!appId || sweep.isPending || sweep.isSuccess} onClick={() => setConfirmSweep(true)}>
              {sweep.isPending ? t("nav.sweeping") : t("nav.sweep")}
            </Button>
          )}
          {me.data.permissions?.includes("team:read") && (
            <>
              <Button variant="outline" onClick={() => router.push("/team")}>
                {t("nav.team")}
              </Button>
              <Button variant="outline" onClick={() => router.push("/audit")}>
                {t("nav.audit")}
              </Button>
            </>
          )}
        </CardContent>
        {confirmSweep && <ConfirmationDialog action={t("nav.sweep")} message={t("sweepConfirm")}
          onCancel={() => setConfirmSweep(false)} onConfirm={() => { setConfirmSweep(false); sweep.mutate(); }} />}
        {sweep.isSuccess && <p role="status" className="px-6 pb-4 text-sm">{t("sweepQueued", { count: sweep.data.queued })}</p>}
        {sweep.isError && <p role="alert" className="px-6 pb-4 text-sm text-destructive">{t("sweepFailed")}</p>}
      </Card>
    </main>
  );
}

function Stat({ label, value, accent }: { label: string; value: number | string; accent?: boolean }) {
  return (
    <Card className="p-5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`mt-2 text-2xl font-bold ${accent ? "text-destructive" : ""}`}>
        {value.toLocaleString()}
      </p>
    </Card>
  );
}
