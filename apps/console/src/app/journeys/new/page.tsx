"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@nudgeon/api-client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { useTranslations } from "next-intl";
import { api } from "@/lib/api";
import { JourneyAppGate } from "../JourneyAppGate";
import { JourneyEditor } from "../JourneyEditor";
import { JourneyIcon, JourneyState, JourneyTopbar } from "../journey-ui";
import { createJourneyTemplate, isJourneyTemplate } from "../journey-templates";

export default function NewJourneyPage() {
  return <JourneyAppGate>{(appId) => <Suspense fallback={null}><NewJourneyView key={appId} appId={appId} /></Suspense>}</JourneyAppGate>;
}

function NewJourneyView({ appId }: { appId: string }) {
  const t = useTranslations("journeyEditor");
  const starter = useTranslations("journeys.starters");
  const params = useSearchParams();
  const template = params.get("template");
  const mode = params.get("mode");
  const server = useQuery({ queryKey: ["journeys", appId], queryFn: () => api.journeys.list(appId) });
  if (server.isPending) return <JourneyState title={t("new.preparingTitle")} description={t("new.preparingBody")} />;
  if (server.isError) {
    const login = server.error instanceof ApiError && server.error.status === 401;
    return <JourneyState error title={login ? t("gate.loginTitle") : t("new.errorTitle")}
      description={login ? t("new.loginBody") : t("new.errorBody")}
      action={login ? <Link href="/login" className="j-button j-button-primary">{t("gate.login")}</Link>
        : <button type="button" className="j-button" onClick={() => { void server.refetch(); }}>{t("gate.retry")}</button>} />;
  }
  if (!server.data.capabilities?.graph_v2) return <JourneyState title={t("new.unsupportedTitle")}
    description={t("new.unsupportedBody")}
    action={<Link href="/journeys" className="j-button">{t("new.backToList")}</Link>} />;
  const selected = isJourneyTemplate(template) ? template : null;
  if (!selected && mode !== "batch" && mode !== "event" && mode !== "custom") return <>
    <JourneyTopbar actions={<Link className="j-button" href="/journeys">
      <JourneyIcon name="arrow-left" size={16} />{t("new.backToList")}
    </Link>} />
    <main className="mx-auto max-w-3xl px-5 py-12 sm:py-16">
      <h1 className="text-2xl font-bold tracking-tight">{t("new.chooseMode")}</h1>
      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        {(["batch", "event"] as const).map(option => (
          <Link key={option} href={`/journeys/new?mode=${option}`}
            className="rounded-xl border border-[var(--j-border)] p-5 text-[var(--j-text)] hover:border-[var(--j-accent)]">
            <JourneyIcon name={option === "batch" ? "users" : "trigger"} size={24} />
            <h2 className="mt-4 text-lg font-semibold">{t(`new.${option}Title`)}</h2>
            <p className="mt-1 text-sm leading-relaxed text-[var(--j-muted)]">{t(`new.${option}Body`)}</p>
          </Link>
        ))}
      </div>
      <Link href="/journeys/new?mode=custom" className="mt-6 inline-block text-sm text-[var(--j-accent)] underline">
        {t("new.customJourney")}
      </Link>
    </main>
  </>;
  return <JourneyEditor key={selected ?? mode} appId={appId} capabilities={server.data.capabilities}
    initialEntryType={mode === "event" ? "trigger" : "blast"}
    initialName={selected ? starter(`${selected}.name`) : undefined}
    initialDef={selected ? createJourneyTemplate(selected, {
      title: starter(`${selected}.pushTitle`), body: starter(`${selected}.pushBody`),
    }) : undefined} />;
}
