/** 权属接续由经办人选择已签退原件和新取得。记住选择时的原件修订，重读发生变化须重新选择。 */
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, Form, Input, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { PARTNER_MANAGE, type OperatingLotList, type PartnerAgreement, type PartnerAssetList, type PartnerHandover, type PartnerOwnershipChange } from "@rental-os/rental-core";
import { rentalRecordRead } from "../orders/page-context";
import { PartnerInstant } from "./PartnerTerms";
import type { PartnerWork } from "./usePartnerOperation";

const read = { ...rentalRecordRead, refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false } };
const text = [{ required: true, whitespace: true }];
type Proof = Pick<PartnerOwnershipChange, "basis" | "target">;
export type OwnershipFields = {
  exits?: string[];
  succession?: Record<string, { proof?: Proof; effectiveAt: string; confirmation: string; reference: string }>;
};

export function ownershipPayload(view: PartnerAgreement, fields: OwnershipFields) {
  if (!fields.exits?.length) return {};
  return { ownershipChanges: fields.exits.map(id => {
    const exit = view.handovers.find(row => row.exitId === id), values = fields.succession?.[id];
    return { exitId: id, exitRevision: exit?.exitRevision, quantity: exit?.quantity, ...values?.proof,
      effectiveAt: values?.effectiveAt, counterpartyConfirmation: values?.confirmation, evidenceReference: values?.reference };
  }) };
}

async function purchase(work: PartnerWork, kind: "lot" | "asset", id: string) {
  const api = work.context.catalog.api;
  let revision: number;
  let links: { acquisitionId: string; claimId: string }[];
  if (kind === "asset") {
    const view = await api.assetOperatingProfile(id);
    if (view.assetId !== id || view.profile?.ownerKind !== "tenant" || view.profile.source !== "purchased"
      || view.registration.status !== "recorded") return;
    revision = view.profile.revision;
    const event = view.registration.eventId;
    const docs = await api.acquisitions({ sourceType: "asset_onboarding", sourceId: event });
    links = docs.rows.flatMap(doc => doc.links.filter(link => link.status === "active" && link.source.assetId === id
      && link.source.id === event).map(link => ({ acquisitionId: doc.id, claimId: link.id })));
    if (docs.hasMore || links.length !== 1) return;
  } else {
    const { record, roots } = await api.operatingLot(id);
    if (record.id !== id || record.owner.kind !== "tenant" || record.effectiveTo) return;
    revision = record.revision;
    links = roots.filter(root => record.portions.some(part => part.rootId === root.id)).map(root => root.source);
    if (record.portions.length !== links.length) return;
  }
  const claims = new Map<string, number>(), labels: string[] = [];
  for (const docId of new Set(links.map(row => row.acquisitionId))) {
    const { record } = await api.acquisition(docId);
    if (record.id !== docId || record.status !== "confirmed" || record.fields.source !== "purchased") return;
    labels.push(record.fields.sourceReference + " · " + record.revision);
    for (const row of links.filter(link => link.acquisitionId === docId)) {
      if (!record.links.some(link => link.status === "active" && link.id === row.claimId)) return;
      claims.set(row.claimId, record.revision);
    }
  }
  if (!claims.size) return;
  return { label: labels.join(" / "), proof: { target: { kind, id, revision }, basis: { type: "purchase",
    claims: Array.from(claims, ([claimId, revision]) => ({ claimId, revision })) } } satisfies Proof };
}

function ConfirmProof({ value, onChange, current, label }: { value?: Proof; onChange?: (proof: Proof) => void;
  current?: Proof; label?: string }) {
  const { t } = useLocale();
  const matches = current && JSON.stringify(value) === JSON.stringify(current);
  return <Select value={matches ? "verified" : undefined} disabled={!current} onChange={() => current && onChange?.(current)}
    options={current ? [{ value: "verified", label: [label, current.target.id, t("修订") + " " + current.target.revision].join(" · ") }] : []}
    placeholder={t("核对后选择本次依据")} />;
}

type Props = { view: PartnerAgreement; work: PartnerWork; zone?: string };
function OwnershipSource({ view, work, zone, exit }: Props & { exit: PartnerHandover }) {
  const { t } = useLocale(), form = Form.useFormInstance();
  const name = (field: string) => ["succession", exit.exitId, field];
  const mode = Form.useWatch(name("mode"), form), selected = Form.useWatch(name("selected"), form);
  const receipt = view.receipts.find(row => row.id === exit.receiptId)!;
  const kind = receipt.target.kind, serial = kind === "asset";
  const reentry = view.history.find(row => row.action === "reenter" && row.exitId === exit.exitId);
  const key = ["rental-core", "partner-succession", work.context.catalog.scopeKey, view.id, view.revision, exit.exitId];
  const same = useQuery({ ...read, queryKey: [...key, "assets"], enabled: mode === "purchase" && serial,
    queryFn: () => work.protect(async () => (await work.context.catalog.api.assets()).filter(row => !row.exit && row.id !== receipt.target.id
      && row.itemGroupId === view.itemGroupId && (!reentry || row.id === reentry.reenteredAssetId))
      .map(row => ({ value: row.id, label: row.assetNo + " · " + row.id }))) });
  const batches = useInfiniteQuery({ ...read, queryKey: [...key, "lots"], enabled: mode === "purchase" && !serial,
    initialPageParam: undefined as string | undefined, getNextPageParam: (page: OperatingLotList) => page.nextAfter ?? undefined,
    queryFn: ({ pageParam }) => work.protect(() => work.context.catalog.api.operatingLots({ after: pageParam })) });
  const other = useInfiniteQuery({ ...read, queryKey: [...key, "partners"], enabled: mode === "transfer",
    initialPageParam: undefined as string | undefined, getNextPageParam: (page: PartnerAssetList) => page.nextAfter ?? undefined,
    queryFn: ({ pageParam }) => work.protect(() => work.api.assets({ itemGroupId: view.itemGroupId, after: pageParam })) });
  const rows = other.data?.pages.flatMap(page => page.rows).filter(row => row.agreementId !== view.id && row.target.kind === kind
    && row.remainingQuantity === exit.quantity && row.quantity === exit.quantity && row.status === "held"
    && (!reentry || row.target.id === reentry.reenteredAssetId)
    && (row.operatorId !== view.operatorId || row.ownerName !== view.ownerName)) ?? [];
  const options = mode === "transfer" ? rows.map(row => ({ value: row.receiptId, label: [row.agreementNo, row.ownerName, row.target.id].join(" · ") }))
    : serial ? same.data ?? [] : batches.data?.pages.flatMap(page => page.rows).filter(row => !row.effectiveTo && row.owner.kind === "tenant"
      && row.itemGroupId === view.itemGroupId && row.quantity === exit.quantity && row.id !== receipt.target.id)
      .map(row => ({ value: row.id, label: row.label + " · " + row.id })) ?? [];
  const list = mode === "transfer" ? other : serial ? same : batches;
  const valid = list.isSuccess && options.some(option => option.value === selected);
  const lookup = useQuery({ ...read, enabled: valid, queryKey: [...key, mode, selected],
    queryFn: () => work.protect(async () => {
      if (mode === "purchase") return await purchase(work, kind, selected) ?? null;
      const row = rows.find(item => item.receiptId === selected);
      if (!row) return null;
      const next = await work.api.detail(row.agreementId);
      const signed = next.receipts.find(item => item.id === selected);
      if (next.status !== "active" || !signed?.acceptedAt || signed.replacesReceiptId || signed.target.id !== row.target.id) return null;
      const target = { ...signed.target };
      if (serial) {
        const profile = await work.context.catalog.api.assetOperatingProfile(target.id);
        if (!profile.profile || profile.assetId !== target.id) return null;
        target.revision = profile.profile.revision;
      }
      return { label: next.agreementNo + " · " + next.revision, proof: { target, basis: { type: "transfer", agreementId: next.id,
        agreementRevision: next.revision, receiptId: signed.id } } satisfies Proof };
    }) });
  const current = valid && lookup.isSuccess && !lookup.isFetching ? lookup.data : null;
  const more = mode === "transfer" ? other : !serial ? batches : undefined;
  return <>
    <RecordFacts items={[{ key: "from", label: t("原处置交接"), value: exit.exitId, wide: true },
      { key: "qty", label: t("实际交接数量"), value: exit.quantity }, { key: "at", label: t("交接时间"), value: exit.handedOverAt }]} />
    <Form.Item name={name("mode")} label={t("权属变更方式")} rules={text} preserve={false}>
      <Select options={[{ value: "purchase", label: t("转为自购") }, { value: "transfer", label: t("转入另一份合作协议") }]}
        onChange={() => { form.setFieldValue(name("selected"), undefined); form.setFieldValue(name("proof"), undefined); }} />
    </Form.Item>
    {mode && <>
      <Form.Item name={name("selected")} label={t(mode === "purchase" ? "新取得的实物" : "后继协议的已验收实物")} rules={text} preserve={false}>
        <Select showSearch optionFilterProp="label" loading={list.isFetching} options={list.isError ? [] : options}
          onChange={() => form.setFieldValue(name("proof"), undefined)} />
      </Form.Item>
      {more?.hasNextPage && <Button disabled={more.isFetching} onClick={() => void more.fetchNextPage()}>{t("加载更多")}</Button>}
      {(list.isError || lookup.isError) && <Alert type="warning" title={t("合作原件读取失败")} />}
      {valid && lookup.isSuccess && !lookup.data && <Alert type="warning" title={t("请先核定新档案的经营资料和取得凭证")} />}
    </>}
    <Form.Item name={name("proof")} label={t("后继依据与修订")} preserve={false} rules={[{ required: true }, { validator: async (_, value) => {
      if (!current || JSON.stringify(value) !== JSON.stringify(current.proof)) throw new Error(t("请核对后继原件及修订"));
    } }]}><ConfirmProof current={current?.proof} label={current?.label} /></Form.Item>
    <PartnerInstant name={name("effectiveAt")} label="权属生效时间" zone={zone} />
    <Form.Item name={name("confirmation")} label={t("双方确认依据")} rules={text} preserve={false}><Input.TextArea maxLength={1000} /></Form.Item>
    <Form.Item name={name("reference")} label={t("权属变更凭证")} rules={text} preserve={false}><Input.TextArea maxLength={1000} /></Form.Item>
  </>;
}

export function PartnerOwnership({ view, work, zone, signing }: Props & { signing?: PartnerHandover }) {
  const { t } = useLocale(), form = Form.useFormInstance();
  const ids: string[] = Form.useWatch("exits", form) ?? [];
  if (!work.has(PARTNER_MANAGE) || !view.ownershipChanges) return null;
  const exits = (signing ? [signing] : view.handovers).filter(exit => exit.type === "return_to_owner"
    && (signing || !exit.awaitingAcknowledgement) && !view.ownershipChanges!.some(row => row.exitId === exit.exitId)
    && view.receipts.some(row => row.id === exit.receiptId) && !view.receipts.some(row => row.replacesReceiptId === exit.receiptId));
  if (!exits.length) return null;
  const required = view.history.flatMap(row => row.action === "reenter" && row.exitId && exits.some(exit => exit.exitId === row.exitId) ? [row.exitId] : []);
  return <>
    <Form.Item name="exits" label={t("需接续权属的交接")} initialValue={required} rules={[{ validator: async (_, values: string[]) => {
      if (required.some(id => !values?.includes(id))) throw new Error(t("再次入库的实物须逐件接续权属"));
    } }]}>
      <Select mode="multiple" maxCount={100} placeholder={t("仅退回时留空")} options={exits.map(row => ({ value: row.exitId,
        label: [view.receipts.find(receipt => receipt.id === row.receiptId)?.target.id, row.quantity, row.handedOverAt].join(" · ") }))} />
    </Form.Item>
    {exits.filter(exit => ids.includes(exit.exitId)).map(exit => <OwnershipSource key={exit.exitId} exit={exit} view={view} work={work} zone={zone} />)}
  </>;
}
