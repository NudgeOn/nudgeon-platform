"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "@/lib/api";
import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type KeyAction = { kind: "create" } | { kind: "rotate" | "revoke"; id: string };

export function ApiKeysCard({ appId }: { appId: string }) {
  const t = useTranslations("apiKeys");
  const qc = useQueryClient();
  const queryKey = ["keys", appId];
  const keys = useQuery({ queryKey, queryFn: () => api.apps.keys(appId) });
  const [pending, setPending] = useState<{ kind: "rotate" | "revoke"; id: string; prefix: string } | null>(null);
  const [secret, setSecret] = useState("");
  const action = useMutation({
    mutationFn: async (command: KeyAction) => {
      if (command.kind === "create") return (await api.apps.createServerKey(appId)).server_key;
      if (command.kind === "rotate") return (await api.apps.rotateSdkKey(appId, command.id)).sdk_key;
      await api.apps.revokeKey(appId, command.id);
      return "";
    },
    gcTime: 0,
    onError: () => { void qc.invalidateQueries({ queryKey }); },
    onSuccess: (value, command) => {
      if (command.kind === "revoke") {
        qc.setQueryData<Awaited<ReturnType<typeof api.apps.keys>>>(queryKey, (old) => old && ({
          ...old, keys: old.keys.map(key => key.id === command.id ? { ...key, status: "revoked" } : key),
        }));
      }
      setSecret(value);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const busy = action.isPending || !!secret;
  return <Card>
    <CardHeader><CardTitle>{t("title")}</CardTitle></CardHeader>
    <CardContent className="space-y-4 text-sm">
      <p>{t("serverHint")}</p>
      <Button variant="outline" disabled={busy} onClick={() => action.mutate({ kind: "create" })}>{t("create")}</Button>
      {keys.isPending && <p role="status">{t("loading")}</p>}
      {keys.isError && <p role="alert">{t("listError")} <button className="underline" onClick={() => void keys.refetch()}>{t("retry")}</button></p>}
      <ul className="divide-y divide-border">
        {keys.data?.keys.map((key) => <li key={key.id} className="flex flex-wrap items-center gap-2 py-2">
          <span>{key.kind === "sdk" ? "SDK Key" : "Server Key"}</span>
          <code>{key.prefix}…</code><span>{t("status." + key.status)}</span>
          {key.kind === "sdk" && key.status === "active" && <Button variant="outline" disabled={busy}
            onClick={() => setPending({ kind: "rotate", id: key.id, prefix: key.prefix })}>{t("rotate")}</Button>}
          {key.status !== "revoked" && <Button variant="outline" disabled={busy}
            onClick={() => setPending({ kind: "revoke", id: key.id, prefix: key.prefix })}>{t("revoke")}</Button>}
        </li>)}
      </ul>
      {pending && <ConfirmationDialog action={t(pending.kind)} destructive={pending.kind === "revoke"}
        message={pending.kind === "rotate" ? t("confirmRotate") : t("confirmRevoke", { prefix: pending.prefix })}
        onCancel={() => setPending(null)} onConfirm={() => {
          action.mutate({ kind: pending.kind, id: pending.id });
          setPending(null);
        }} />}
      {secret && <div className="space-y-2 rounded border border-border p-3">
        <p role="status">{t("once")}</p><code className="block select-all break-all">{secret}</code>
        <Button onClick={() => { setSecret(""); action.reset(); }}>{t("done")}</Button>
      </div>}
      {action.isError && <p role="alert" className="text-destructive">{t("error")}</p>}
    </CardContent>
  </Card>;
}
