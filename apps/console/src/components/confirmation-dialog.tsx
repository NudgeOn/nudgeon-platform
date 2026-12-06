"use client";

import { useEffect, useId, useRef } from "react";
import { useTranslations } from "next-intl";
import { Button } from "./ui/button";

type Props = {
  action: string;
  message: string;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

export function ConfirmationDialog({ action, message, destructive, onCancel, onConfirm }: Props) {
  const t = useTranslations("app");
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} aria-labelledby={id} aria-describedby={id + "-description"}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      className="m-auto w-[min(26rem,90vw)] rounded-lg border border-border bg-card p-5 text-card-foreground shadow-lg backdrop:bg-black/40">
      <h2 id={id} className="font-semibold">{action}</h2>
      <p id={id + "-description"} className="my-4 text-sm">{message}</p>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>{t("cancel")}</Button>
        <Button variant={destructive ? "outline" : "primary"}
          className={destructive ? "border-destructive text-destructive" : undefined} onClick={onConfirm}>{action}</Button>
      </div>
    </dialog>
  );
}
