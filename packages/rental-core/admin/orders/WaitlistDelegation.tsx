/** 客户选择来自原受权目录。仅在原委托的单地点内登记、变更或查货，选择报价与建单留给本人。 */
import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UnsavedChangesGuard } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, Checkbox, Drawer, Form, Input, RecordFacts, SaveButton, Select } from "@rental-os/platform-admin/ui";
import { RENTAL_PRICING_UNIT_LABELS, type RentalFulfillmentLocation, type WaitlistDemand,
  type WaitlistReceipt } from "@rental-os/rental-core";
import { DEFAULT_BUSINESS_TIME_ZONE, isValidTimeZone } from "@rental-os/rental-core/business-day";
import { createRentalMembershipApi } from "../membership/client";
import { rentalRecordRead, useRentalOrderContext } from "./page-context";
import { useOrderEditor } from "./useOrderEditor";
import { delegatedActions, useWaitlistOperation, waitlistResponseStatus, type DelegatedAction } from "./useWaitlistOperation";
import { planLabels, type WaitlistClient, type WaitlistDetail } from "./WaitlistOrderSource";
import { generalMatchReasons, InventoryStatus, PoolRecoveryBasis } from "./WaitlistInventoryImpact";
import { waitlistMatchLabels, waitlistReason } from "./waitlist-messages";
import { duplicateServiceIds, WaitlistComparison } from "./WaitlistComparison";
import { delegatedDemand, inputLine, newLine, WaitlistDemandFields, type DelegatedFields, type PickOption } from "./WaitlistDemandFields";

type Props = {
  scope: string; client: WaitlistClient; row?: WaitlistDetail; detail: boolean; go(intentId: string): void;
  canManage: boolean; items: PickOption[]; places: RentalFulfillmentLocation[]; customerFilter?: string;
  booking?: { demand: WaitlistDemand; dismiss(): void };
};
type Edit = { action: "register" } | { action: Exclude<DelegatedAction, "register"> | "search"; original: WaitlistDetail };
class OtherWaitlistCustomer extends Error {}
// 订单可能先于候补转单修订落账，旧的等待状态不能继续用于代办。
const active = (row: WaitlistDetail) => !row.orderId && !row.associationPending && row.quoteStage !== "consumed"
  && row.orderState !== "unknown" && row.orderState !== "observed" && Date.parse(row.expiresAt) > Date.now()
  && (row.status === "active" || row.status === "paused");
function singleLocation(row: WaitlistDetail) {
  const demand = row.fields.demand, id = demand.fulfillmentLocationId;
  return [demand, ...demand.alternativeLocations ?? []].every(place => place.fulfillmentLocationId === id && (!place.returnLocationId || place.returnLocationId === id))
    && !demand.services?.some(service => service.serviceLocationId && service.serviceLocationId !== id);
}

function sameTarget(edit: Edit, row?: WaitlistDetail) {
  if (edit.action === "register") return true;
  return !!row && row.intentId === edit.original.intentId && row.revision === edit.original.revision
    && !!row.customerId && row.customerId === edit.original.customerId && row.status === edit.original.status
    && active(row) && singleLocation(row) && (edit.action !== "search" || row.status === "active");
}

export function WaitlistDelegation(props: Props) {
  const { t } = useLocale(), { message } = App.useApp(), cache = useQueryClient();
  const { client, scope, row, canManage, detail, go } = props;
  const [edit, setEdit] = useState<Edit | undefined>(() => props.booking ? { action: "register" } : undefined);
  const close = () => {
    setEdit(undefined);
    props.booking?.dismiss();
    if (edit?.action === "search") {
      // 原清单查货会更新最近观察，关抽屉时重新核读，避免刷新详情中断当前查货。
      void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "detail", edit.original.intentId] });
      void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "list"] });
    }
  };
  const operation = useWaitlistOperation(scope, client, "manage");
  const { busy, pending, blocked } = operation;
  const current = useRef({ edit, row, canManage });
  current.current = { edit, row, canManage };
  const check = () => {
    operation.check();
    const live = current.current;
    if (!edit || live.edit !== edit || !live.canManage || !sameTarget(edit, live.row))
      throw new Error(t("候补范围已变化"));
  };
  const complete = (receipt: WaitlistReceipt) => {
    operation.check();
    close();
    message.success([t(receipt.duplicate ? "已有相同候补，保留原排队时间" : "已登记本次办理"), receipt.intentId,
      t("修订") + " " + receipt.revision, receipt.expiresAt && t("原收据候补截止") + " " + receipt.expiresAt,
      receipt.reserved === false && t("候补不锁库存")].filter(Boolean).join(" · "));
    void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "list"] });
    void cache.invalidateQueries({ queryKey: ["rental-core", "waitlist", scope, "detail", receipt.intentId] });
    if (receipt.intentId && row?.intentId !== receipt.intentId) go(receipt.intentId);
  };
  // 经办人跨客户共用一个待核引用。只有原意向确认归属后，才可回填当前客户的新单或候补详情。
  const verifyCustomer = async (receipt: WaitlistReceipt) => {
    const customerId = props.customerFilter ?? row?.customerId;
    if (!customerId && !detail) return;
    if (!customerId || !receipt.intentId) throw new OtherWaitlistCustomer();
    const original = await client.detail(receipt.intentId, { page: 1, pageSize: 1 });
    operation.check();
    if (!current.current.canManage || original.intentId !== receipt.intentId || original.customerId !== customerId
      || detail && current.current.row?.customerId !== customerId) throw new OtherWaitlistCustomer();
  };
  const recover = pending && <Alert type="warning" title={t("办理结果待核，请查询原操作")} description={pending.operationId}
    action={<ActionButton label={t("核对原操作")} disabled={blocked || detail && !row} pending={busy} onAction={async () => complete(await operation.run(undefined, verifyCustomer))}
      onActionError={error => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (error instanceof OtherWaitlistCustomer) {
          message.warning(t("原操作与当前客户未能对应，请从缺货候补总清单核对原操作。"));
          return;
        }
        const status = waitlistResponseStatus(error);
        message.error(t(status === 401 || status === 403 ? "请重新核对客户、委托与当前权限" : "办理结果待核，请查询原操作"));
      }} />} />;
  const unchanged = edit && sameTarget(edit, row);
  const mutable = row && active(row) && row.customerId;
  const disabled = busy || blocked || !!pending;
  if (!canManage) return null;
  return <>
    {blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
    {(!edit || !unchanged) && recover}
    {!detail && !props.booking && <div><Button disabled={disabled} onClick={() => setEdit({ action: "register" })}>{t("受托登记")}</Button></div>}
    {row && mutable && (singleLocation(row) ? <div>
      {row.status === "active" && <Button disabled={disabled} onClick={() => setEdit({ action: "search", original: row })}>{t("按原清单查货")}</Button>}
      <Button disabled={disabled} onClick={() => setEdit({ action: "revise", original: row })}>{t("受托修订")}</Button>
      <Button disabled={disabled} onClick={() => setEdit({ action: row.status === "active" ? "pause" : "resume", original: row })}>
        {t(row.status === "active" ? "暂停候补" : "恢复候补")}</Button>
      <Button disabled={disabled} onClick={() => setEdit({ action: "cancel", original: row })}>{t("取消候补")}</Button>
    </div> : <Alert type="info" title={t("跨地点需求请由客户本人办理")} />)}
    {edit && unchanged && <Editor key={edit.action} {...props} edit={edit} check={check} operation={operation} complete={complete} close={close}>{recover}</Editor>}
    {edit && !unchanged && <Alert type="warning" title={t("候补范围已变化")} action={<Button onClick={close}>{t("关闭")}</Button>} />}
  </>;
}

function Editor({ scope, edit, client, items, places, check, operation, close, complete, children, customerFilter, booking }: Props & {
  edit: Edit; check(): void; operation: ReturnType<typeof useWaitlistOperation>; close(): void;
  complete(receipt: WaitlistReceipt): void; children: React.ReactNode;
}) {
  const { t, locale } = useLocale(), { modal, message } = App.useApp();
  const { session, requestOriginal, api } = useRentalOrderContext();
  const { action } = edit;
  const originalSearch = action === "search";
  const title = t(originalSearch ? "按原清单查货" : delegatedActions[action]);
  const row = edit.action === "register" ? undefined : edit.original;
  const previous = row?.fields.demand ?? booking?.demand, editing = action === "register" || action === "revise";
  const [form] = Form.useForm<DelegatedFields>();
  const [result, setResult] = useState<Awaited<ReturnType<WaitlistClient["search"]>>>();
  const [comparedDemand, setComparedDemand] = useState<WaitlistDemand>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef(0);
  const memberAccess = session.hasTenantMembershipPermission?.("rental-os:member:view") || session.hasTenantMembershipPermission?.("rental-os:member:manage");
  const canBook = session.hasPermission("rental-os:order:create");
  const members = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "member-options"],
    enabled: !row && (memberAccess || canBook), queryFn: async () => {
      check();
      const list = await (memberAccess ? createRentalMembershipApi(requestOriginal).personalOptions() : api.bookingMembers());
      check();
      return list.filter(item => item.membershipStatus === "active").map(item => ({ label: item.name + " · " + item.phoneMasked, value: item.customerId }));
    } });
  const customers = members.isSuccess && !members.isPlaceholderData && members.fetchStatus === "idle"
    ? members.data.filter(member => !customerFilter || member.value === customerFilter) : [];
  const selected = Form.useWatch("customerId", form);
  const customerId = row?.customerId ?? customers.find(customer => customer.value === selected)?.value;
  const place = Form.useWatch("fulfillmentLocationId", form);
  const mode = Form.useWatch("fulfillmentMode", form);
  const selectedPlace = places.find(p => p.id === place);
  const zone = previous?.timeZone ?? (selectedPlace ? selectedPlace.timezone || DEFAULT_BUSINESS_TIME_ZONE : "");
  const delivery = mode === "delivery" || mode === "onsite_delivery" || previous?.alternativeLocations?.some(place =>
    place.fulfillmentMode === "delivery" || place.fulfillmentMode === "onsite_delivery") === true;
  const mayReadSettings = canBook || session.hasPermission("rental-os:order:view") || session.hasPermission("rental-os:price:manage")
    || session.hasPermission("rental-os:rules:manage");
  const settings = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "business-settings"],
    enabled: editing && mayReadSettings, queryFn: ({ signal }) => api.businessSettings({ signal }) });
  const activeSettings = mayReadSettings && settings.isSuccess && !settings.isPlaceholderData ? settings.data : undefined;
  const pricing = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "pricing-groups"],
    enabled: editing && (canBook || session.hasPermission("rental-os:order:view") || session.hasPermission("rental-os:price:manage")),
    queryFn: ({ signal }) => api.pricingGroups({ signal }) });
  const services = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "services"],
    enabled: editing && session.hasPermission("rental-os:service:manage"), queryFn: ({ signal }) => api.valueAddedServices({ signal }) });
  const groups = pricing.isSuccess && !pricing.isPlaceholderData ? pricing.data.filter(group => group.status === "enabled") : [];
  const serviceOptions = services.isSuccess && !services.isPlaceholderData ? services.data.filter(service =>
    service.status === "enabled" && service.customerScope !== "corporate" && (!service.applicableLocationIds.length || service.applicableLocationIds.includes(place))
      && (!service.applicableFulfillmentModes.length || service.applicableFulfillmentModes.includes(mode))) : [];
  const at = (value: string) => isValidTimeZone(zone) && Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString(locale, { timeZone: zone }) : t("待核实");
  const product = (id?: string) => items.find(item => item.value === id)?.label ?? (id ? t("商品资料待核") + " · " + id : undefined);
  const location = (id: string) => places.find(place => place.id === id)?.name ?? id;
  const addresses = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "waitlist", scope, "addresses", customerId],
    enabled: editing && delivery && !!customerId && canBook, queryFn: async () => {
      check();
      const list = await api.bookingDeliveryAddresses(customerId!);
      check();
      return list.map(address => ({ value: address.id, label: [address.recipient, address.phoneMasked, address.city].join(" · ") }));
    } });
  const locations = addresses.isSuccess && !addresses.isPlaceholderData && addresses.fetchStatus === "idle" ? addresses.data : [];
  const grant = (values: DelegatedFields) => {
    check();
    const id = row?.customerId ?? customers.find(customer => customer.value === values.customerId)?.value;
    const delegationId = values.delegationId?.trim();
    if (!id || !/^[A-Za-z0-9_.:-]{1,191}$/u.test(delegationId ?? "")) throw new Error(t("请核对客户及委托编号"));
    return { customerId: id, delegationId };
  };
  const fields = (values: DelegatedFields) => {
    if (previous && previous.fulfillmentLocationId !== values.fulfillmentLocationId || !zone || !isValidTimeZone(zone)) throw new Error(t("候补范围已变化"));
    if (values.lines?.some(line => line.pricingGroupId && !line.itemGroupId)) throw new Error(t("请在定价分组中明确选择每行的预约型号"));
    if (activeSettings && (!activeSettings.fulfillment.enabledModes.includes(values.fulfillmentMode)
      || values.lines?.some(line => line.pricingUnit && !activeSettings.pricing.enabledUnits.includes(line.pricingUnit))))
      throw new Error(t("请重新选择已启用的履约方式和计价单位"));
    if (delivery && values.deliveryAddressId && values.deliveryAddressId !== previous?.deliveryAddressId && !locations.some(address => address.value === values.deliveryAddressId))
      throw new Error(t("请核对本人收货地址"));
    return delegatedDemand(values, zone, previous, t);
  };
  const handleError = (failure: unknown, lookup = originalSearch) => {
    if (failure && typeof failure === "object" && ("errorFields" in failure || "name" in failure && failure.name === "AbortError")) return;
    const status = waitlistResponseStatus(failure);
    setResult(undefined);
    if (status === 401 || status === 403 || status === 404) {
      close();
      message.error(t("请重新核对客户、委托与当前权限"));
    } else if (status === 409) setError(t("候补条件或修订已变化，请重新核对"));
    else setError(failure instanceof Error ? failure.message : t(lookup ? "暂时无法核对库存，请重新查货" : "办理结果待核，请查询原操作"));
  };
  const disabled = !!operation.pending || operation.blocked || operation.busy || searching;
  const editor = useOrderEditor({ form, identity: JSON.stringify([scope, action, row?.intentId, row?.revision]), disabled,
    onError: handleError, onSave: async () => {
      // Form.List 内未登记输入框的原行号、附件关系和计价条件也必须带回。
      const values = form.getFieldsValue(true);
      if (action === "search") {
        // 传原意向及修订，服务端按原委托复核整单。传 demand 会另计一次即时找货。
        setResult(undefined);
        setError("");
        const version = attempt.current;
        if (duplicateServiceIds(edit.original.fields.demand.services).length) throw new Error(t("同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。"));
        const match = await client.search({ ...grant(values), intentId: edit.original.intentId, expectedRevision: edit.original.revision });
        check();
        if (version === attempt.current) { setComparedDemand(edit.original.fields.demand); setResult(match); }
        return;
      }
      if (!values.confirmed) throw new Error(t("请先确认委托和办理内容"));
      const operationId = crypto.randomUUID();
      const base = { ...grant(values), operationId, confirmed: true as const, reason: values.reason?.trim() || undefined };
      const reference = action === "register" ? { operationId, action } : {
        operationId, action, intentId: edit.original.intentId, revision: edit.original.revision };
      const request = editing ? fields(values) : undefined;
      const version = attempt.current;
      setError("");
      const receipt = await operation.run({ reference, check: () => {
        check();
        if (version !== attempt.current) throw new Error(t("候补条件或修订已变化，请重新核对"));
      }, send: () => {
        if (action === "register") return client.register({ ...base, fields: request! });
        const target = { ...base, intentId: edit.original.intentId, expectedRevision: edit.original.revision };
        if (action === "revise") return client.revise({ ...target, fields: request! });
        return client.control({ ...target, action });
      } });
      complete(receipt);
    } });
  const saveForm = useMemo(() => ({ ...form, validateFields: editor.validate }), [form, editor.key]);
  const search = async () => {
    const token = ++attempt.current;
    setResult(undefined); setError(""); setSearching(true);
    try {
      await editor.validate();
      if (token !== attempt.current || !editor.isCurrent()) return;
      const values = form.getFieldsValue(true);
      const demand = fields(values).demand;
      const match = await client.search({ ...grant(values), demand });
      check();
      if (token === attempt.current && editor.isCurrent()) { setComparedDemand(demand); setResult(match); }
    } catch (failure) {
      if (token === attempt.current && editor.isCurrent()) handleError(failure, true);
      throw failure;
    } finally { if (editor.isCurrent()) setSearching(false); }
  };
  const dismiss = () => editor.dismiss(() => {
    if (originalSearch || !editor.dirty) return close();
    modal.confirm({ title: t("放弃本次编辑？"), okText: t("放弃"), cancelText: t("继续编辑"), onOk: () => editor.dismiss(close) });
  });
  const [initial] = useState(() => ({ ...previous, customerId: customerFilter, lines: previous?.lines.map(inputLine) ?? [newLine()], expiresAt: row?.fields.expiresAt }));
  return <Drawer open title={title} onClose={dismiss} footer={originalSearch
    ? <ActionButton label={title} pending={editor.busy} disabled={disabled} onAction={editor.confirm} onActionError={editor.onActionError} />
    : <SaveButton label={title} form={saveForm} pending={editor.busy} disabled={disabled} onSave={editor.submit} onActionError={editor.onActionError} />}>
    <UnsavedChangesGuard dirty={!originalSearch && editor.dirty} busy={editor.busy} />
    {children}
    <RecordFacts items={[
      { key: "staff", label: t("受托员工编号"), value: session.user?.id },
      ...(row ? [{ key: "customer", label: t("客户编号"), value: row.customerId }, { key: "id", label: t("候补编号"), value: row.intentId },
        { key: "revision", label: t("原修订"), value: row.revision }, { key: "place", label: t("委托地点"), value: location(row.fields.demand.fulfillmentLocationId) }] : []),
      ...(originalSearch && previous ? [
        { key: "items", label: t("候补原清单"), value: previous.lines.map(line => product(line.itemGroupId) + " × " + line.quantity).join("、"), wide: true },
        { key: "period", label: t("原候补租期"), value: at(previous.startAt) + " — " + at(previous.endAt) + " · " + zone, wide: true }
      ] : [])
    ]} />
    {error && <Alert type="error" title={error} />}
    {action === "resume" && <Alert type="info" title={t("恢复后将按本次恢复时间重新排队。")}/>}
    {booking && <Alert type="info" title={t("已带入本单租期、地点和清单。请核对准确型号，优惠及金额以客户本人新报价为准。")}/>}
    <Form layout="vertical" form={form} {...editor.formProps} initialValues={initial} disabled={disabled || editor.busy}
      onValuesChange={(changed, values) => {
        editor.formProps.onValuesChange?.(changed, values);
        if ("confirmed" in changed) return;
        attempt.current++;
        setError(""); setResult(undefined); form.setFieldValue("confirmed", false);
        if ("customerId" in changed) { form.setFieldValue("delegationId", undefined); form.setFieldValue("deliveryAddressId", undefined); }
      }}>
      {!row && <Form.Item name="customerId" label={t("个人会员")} rules={[{ required: true }]}>
        <Select options={customers} disabled={!!customerFilter} showSearch={{ optionFilterProp: "label" }} loading={members.isFetching} />
      </Form.Item>}
      {!row && (!memberAccess && !canBook || members.isError || customerFilter && members.isSuccess && !customers.length)
        && <Alert type="warning" title={t("本人会员目录读取受限")} />}
      <Form.Item name="delegationId" label={t("客户签发的委托编号")} rules={[{ required: true, whitespace: true }]}>
        <Input autoComplete="off" maxLength={191} />
      </Form.Item>
      {editing && <WaitlistDemandFields items={items} places={places} initial={row?.fields ?? booking} zone={zone} addresses={locations}
        groups={groups} services={serviceOptions} modes={activeSettings?.fulfillment.enabledModes} units={activeSettings?.pricing.enabledUnits} />}
      {editing && delivery && addresses.isError && <Alert type="warning" title={t("请核对本人收货地址")} />}
      {editing && <ActionButton label={t(action === "revise" ? "按草稿查货" : "整单查货")} variant="secondary" pending={searching} disabled={disabled || editor.busy} onAction={search} />}
      {result && <Alert type="info" title={t(waitlistMatchLabels[result.status])} description={<>
        {!result.complete && <p>{t("本次核对及展示范围受限，请核对原原因。")}</p>}
        <p>{at(result.observedAt)} · {zone} · {t("查货不锁货，须客户本人重新报价并确认下单。")}</p>
        {generalMatchReasons(result).map(reason => <p key={reason}>{t(waitlistReason(reason))}</p>)}
        {!!comparedDemand?.lines.length && <>
          <strong>{t("原清单库存")}</strong>
          {comparedDemand.lines.map((line, index) => {
            const rows = result.originalInventory?.filter(row => row.lineId === line.lineId) ?? [];
            const observed = rows.length === 1 && rows[0].itemGroupId === line.itemGroupId && rows[0].quantity === line.quantity
              ? rows[0] : undefined;
            return <p key={line.lineId + ":" + index}>{product(line.itemGroupId)} × {line.quantity} {observed?.unit?.trim() || t("单位待核")} {" "}
              <InventoryStatus status={observed?.status ?? "unknown"} /> · {t("需求行")} {index + 1} · {line.lineId}
            </p>;
          })}
          <p>{t("逐行状态只反映当时的库存。整单可租性和客户资格须在下单时重新核对。")}</p>
        </>}
        {result.shortages.map(pool => <section key={pool.itemGroupId}>
          <strong>{product(pool.itemGroupId)} · {t("整池缺量")} {pool.missingQuantity ?? t("待核实")}</strong>
          <div>{t(pool.reason)}</div>
          <div>{t("涉及需求行")} · {pool.lineIds?.length ? pool.lineIds.join(" · ") : t("待核实")}</div>
          <PoolRecoveryBasis pool={pool} />
        </section>)}
        {result.candidates.map(candidate => {
          const { request, kind, candidateId, differences, basis } = candidate;
          return <section key={candidateId}>
          <strong>{t(planLabels[kind])}</strong>
          {comparedDemand && <WaitlistComparison demand={comparedDemand} candidate={candidate}
            product={id => product(id) ?? id} place={location} at={at} />}
          <p>{request.lines.map(line => [product(line.itemGroupId) + " × " + line.quantity,
            groups.find(group => group.id === line.pricingGroupId)?.name ?? line.pricingGroupId, line.usageQuantity,
            line.pricingUnit && t(RENTAL_PRICING_UNIT_LABELS[line.pricingUnit])]
            .filter(value => value != null).join(" ")).join("、")}</p>
          {request.services?.map((service, i) => <p key={i}>{serviceOptions.find(item => item.id === service.serviceId)?.name ?? service.serviceId}
            {" × " + service.quantity}{service.serviceLocationId && " · " + location(service.serviceLocationId)}
            {service.scheduledStartAt && service.scheduledEndAt && " · " + at(service.scheduledStartAt) + " — " + at(service.scheduledEndAt)}</p>)}
          <p>{differences.map(text => t(text)).join(" · ")}</p>
          <p>{t("可租与兼容依据")} · {basis.map(text => t(text)).join(" · ")}</p>
        </section>; })}
      </>} />}
      {!originalSearch && <>
        <Form.Item name="reason" label={t("办理原因")}><Input.TextArea maxLength={240} /></Form.Item>
        <Form.Item name="confirmed" valuePropName="checked"><Checkbox>{t("已核对客户委托、办理内容与地点")}</Checkbox></Form.Item>
      </>}
    </Form>
  </Drawer>;
}
