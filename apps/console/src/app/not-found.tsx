import { PRODUCT_NAME } from "@/lib/brand";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

export default async function NotFound() {
  const t = await getTranslations("shell");
  return <><header className="border-b px-8 py-4"><Link className="font-bold text-primary" href="/">{PRODUCT_NAME}</Link></header>
    <main className="mx-auto max-w-xl p-8">
    <h1 className="break-keep text-2xl font-bold">404 · {t("notFound")}</h1>
    <Link href="/" className="mt-4 inline-block text-primary underline">{t("dashboard")}</Link>
  </main></>;
}
