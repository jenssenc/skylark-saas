/** 从受权的原订单或成本记录进入同一经营月，禁止从成本单号推断资产或批次。 */
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Button } from "@rental-os/platform-admin/ui";
import { assetPeriodTarget, type AssetPeriodMetric, type AssetPeriodTarget } from "@rental-os/rental-core";
import { assetPeriodLocation } from "./pages";

type RentSubject = { assetId: string; lotId?: string };

/** 现金和月报可只返回带命名空间的原编号。两种批次标识同时存在时需一致。 */
export function rentSubject({ assetId, lotId }: RentSubject): AssetPeriodTarget | undefined {
  const encoded = assetId.startsWith("lot:") ? assetId.slice(4) : undefined;
  if (encoded !== undefined && lotId !== undefined && encoded !== lotId) return;
  const batch = lotId ?? encoded;
  const value = assetPeriodTarget.safeParse(batch === undefined ? { kind: "asset", id: assetId } : { kind: "lot", id: batch });
  return value.success ? value.data : undefined;
}

type PeriodLinkProps = { month: string; check(): void } & ({ assetId: string } | { subject: RentSubject }) & (
  | { payments: true; basis?: never; metric?: never; origin?: never }
  | { payments?: false; basis?: "current" | "recorded"; metric?: AssetPeriodMetric; origin?: { orderId: string; key?: string; serviceMonth?: string } }
);

export function AssetPeriodLink(props: PeriodLinkProps) {
  const { t } = useLocale(), host = useCorePageHost();
  const { month, payments, basis, metric, origin, check } = props;
  const subject = rentSubject("subject" in props ? props.subject : props);
  const monthLabel = basis ? month : null;
  if (!subject) return monthLabel;
  const target = assetPeriodLocation(subject.kind, subject.id);
  const canRead = () => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    return !!page && host.canAccess(target.coreId, page.definition.permissions);
  };
  if (!canRead()) return monthLabel;
  const tab = payments ? "payments" : basis === "recorded" ? "recorded" : "preview";
  const label = t(payments ? "成本与支出" : "经营核对");
  const calendar = basis === "recorded" ? "登记月份" : metric === "rent" ? "服务月份" : "资金发生月";
  return <Button type="link" title={basis ? label + " · " + t(calendar) : undefined} onClick={() => {
    check();
    if (!canRead()) return;
    const params = new URLSearchParams({ month, type: subject.kind, tab });
    if (metric) params.set("metric", metric);
    if (origin) {
      params.set("fromOrder", origin.orderId);
      if (origin.key) params.set("entry", origin.key);
      // 同一报价行的多个服务月可以在一个月登记，分录键本身只标识报价行。
      if (basis === "recorded" && origin.serviceMonth) params.set("serviceMonth", origin.serviceMonth);
    }
    host.navigate(resolveCorePageLocation(host.pages, target) + "?" + params.toString());
  }}>{monthLabel ?? label}</Button>;
}
