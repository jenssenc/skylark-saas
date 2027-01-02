/** 只从当前岗位能读取的原协议中挑选已签收退回的实物。提交时沿选中修订复核，不能自动换到新版。 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, Form, Select } from "@rental-os/platform-admin/ui";
import type { PartnerAgreement, PartnerList } from "@rental-os/rental-core";
import { rentalRecordRead } from "../orders/page-context";
import { isAgreementId, type PartnerWork } from "./usePartnerOperation";

const read = { ...rentalRecordRead, refetchOnReconnect: false, refetchOnWindowFocus: false, meta: { liveRefresh: false } };

export function PartnerReplacement({ work, view }: { work: PartnerWork; view: PartnerAgreement }) {
  const { t } = useLocale();
  const form = Form.useFormInstance();
  const mode = Form.useWatch("replacementMode", form), id = Form.useWatch("priorAgreementId", form);
  const kind = Form.useWatch("targetKind", form), quantity = Form.useWatch("quantity", form);
  const at = Form.useWatch("receivedAt", form);
  const cross = mode === "other" && work.allowed("receive");
  const scope = [work.context.catalog.scopeKey, view.id, view.revision];
  const list = useInfiniteQuery({ ...read, enabled: cross, queryKey: ["rental-core", "partner-replacement-list", ...scope],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: PartnerList) => page.nextAfter ?? undefined,
    queryFn: ({ pageParam }) => work.protect(async () => {
      const page = await work.api.list({ operatorId: view.operatorId, ownerName: view.ownerName, after: pageParam });
      if (page.nextAfter && (!isAgreementId(page.nextAfter) || pageParam && page.nextAfter <= pageParam))
        throw new Error(t("合作原件读取失败"));
      return page;
    }) });
  const choices = list.isSuccess ? list.data.pages.flatMap(page => page.rows).filter(row => isAgreementId(row.id)
    && row.id !== view.id && row.operatorId === view.operatorId && row.ownerName === view.ownerName && row.returnedQuantity > 0) : [];
  const selected = cross && choices.some(row => row.id === id);
  const original = useQuery({ ...read, enabled: selected, queryKey: ["rental-core", "partner-replacement", ...scope, id],
    queryFn: () => work.protect(async () => {
      const prior = await work.api.detail(id);
      if (prior.id !== id || prior.operatorId !== view.operatorId || prior.ownerName !== view.ownerName
        || prior.terms.source !== view.terms.source) throw new Error(t("合作原件读取失败"));
      return prior;
    }) });
  const source = mode === "same" ? view : selected && original.isSuccess && !original.isFetching ? original.data : undefined;
  const options = source?.receipts.flatMap(row => {
    const exits = source.handovers.filter(item => item.receiptId === row.id);
    if (row.target.kind !== kind || row.quantity !== quantity || !exits.length || !Number.isFinite(Date.parse(at))
      || source.receipts.some(other => other.replacesReceiptId === row.id)
      || source.history.some(event => event.action === "reenter" && event.receiptId === row.id)
      || source.ownershipChanges?.some(change => exits.some(exit => change.exitId === exit.exitId))
      || exits.some(exit => exit.type !== "return_to_owner" || exit.awaitingAcknowledgement || !(Date.parse(exit.handedOverAt) <= Date.parse(at)))
      || exits.reduce((n, exit) => n + exit.quantity, 0) !== quantity) return [];
    return [{ value: source.revision + ":" + row.id, label: [row.target.id + " × " + row.quantity, row.id,
      t("修订") + " " + source.revision].join(" · ") }];
  }) ?? [];
  return <>
    <Form.Item name="replacementMode" label={t("接收性质")} rules={[{ required: true }]}><Select options={[
      { value: "new", label: t("新增接收") }, { value: "same", label: t("替换本协议实物") },
      { value: "other", label: t("替换另一份协议的实物") }]} /></Form.Item>
    {cross && <>
      <Form.Item name="priorAgreementId" label={t("原合作协议")} rules={[{ required: true }]}>
        <Select showSearch optionFilterProp="label" loading={list.isFetching} options={choices.map(row => ({ value: row.id,
          label: [row.agreementNo, row.itemGroupId, row.locationId].join(" · ") }))} />
      </Form.Item>
      {list.hasNextPage && <Button disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>{t("加载更多协议")}</Button>}
      {(list.isError || selected && original.isError) && <Alert type="warning" title={t("合作原件读取失败")} />}
    </>}
    {(mode === "same" || mode === "other") && <Form.Item name="replacement" label={t("替换的原接收")} rules={[
      { required: true }, { validator: async (_, value) => {
        if (!source || !options.some(row => row.value === value)) throw new Error(t("请重新核对已签收退回的原件"));
      } }]}>
      <Select showSearch optionFilterProp="label" loading={selected && original.isFetching} options={options}
        placeholder={t("先填经营对象、数量和到货时间，再选同量已签退的原件")} />
    </Form.Item>}
  </>;
}
