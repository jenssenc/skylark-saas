/** 预约仅带入同一会话下的选项。必须明确选择一次找货或保存，编辑不静默删掉附件和服务。 */
import { useState, type FormEvent } from "react";
import { clientGoalTimeOptions, RENTAL_CURRENCY_CODES, type ClientDeliveryAddressView } from "@rental-os/shared";
import type { PublicCatalogResponse, WaitlistDetail, WaitlistDemand, WaitlistFields, WaitlistLine } from "@rental-os/rental-core/clients/website";
import { originalBookingModeLabel, originalBookingUnitLabel } from "../features/ai-native/booking-handoff";
import { useSite } from "../SiteContext";

type Draft = Partial<WaitlistDemand>;
type Place = NonNullable<WaitlistDemand["alternativeLocations"]>[number];
type Service = NonNullable<WaitlistDemand["services"]>[number];
const serviceRow = (service: Service) => ({ ...service, key: crypto.randomUUID() });
const emptyLine = (): WaitlistLine => ({ lineId: crypto.randomUUID(), itemGroupId: "", quantity: 1 });
const requiresDelivery = (place: Partial<Place>) => place.fulfillmentMode === "delivery" || place.fulfillmentMode === "onsite_delivery";
export function wallTime(value: string | undefined, timeZone: string) {
  if (!value) return "";
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(format.formatToParts(new Date(value)).map(x => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute + ":" + p.second;
}
export function readTime(value: string, timeZone: string, original?: string) {
  if (original && wallTime(original, timeZone) === (value.length === 16 ? value + ":00" : value)) return original;
  const times = clientGoalTimeOptions(value, timeZone);
  if (times.length !== 1) throw new Error("time");
  return times[0].value;
}

export function DemandEditor({ catalog, addresses, initial, detail, disabled, busy, onChange, onSearch, onSave }: {
  catalog: PublicCatalogResponse; addresses: ClientDeliveryAddressView[]; initial?: Draft; detail?: WaitlistDetail;
  disabled: boolean; busy: boolean; onChange(): void; onSearch(demand: WaitlistDemand): void; onSave(fields: WaitlistFields): void;
}) {
  const { language } = useSite(), en = language === "en";
  const previous = detail?.fields;
  const draft: Draft = previous?.demand ?? initial ?? {};
  const zone = draft.timeZone ?? catalog.timeZone;
  const [lines, setLines] = useState(() => draft.lines ?? [emptyLine()]);
  const [services, setServices] = useState(() => (draft.services ?? []).map(serviceRow));
  const serviceOptions = catalog.services.filter(item => item.enabled);
  const serviceIds = services.map(row => row.serviceId).filter(Boolean);
  const duplicateServices = new Set(serviceIds).size !== serviceIds.length;
  const [places, setPlaces] = useState<Partial<Place>[]>(() => [draft, ...draft.alternativeLocations ?? []]);
  const [sms, setSms] = useState(!!previous?.consent?.sms);
  const [error, setError] = useState("");
  const productLabel = (id: string) => {
    const item = catalog.items.find(row => row.id === id);
    return item ? item.name + " · " + (item.code?.trim() || id)
      : (en ? "Product details unverified" : "商品资料待核") + " · " + id;
  };
  const needsAddress = catalog.fulfillment.deliveryDestination === "customer_address" && places.some(requiresDelivery);
  const pickupOptions = (place: Partial<Place>) => catalog.locations.filter(item =>
    !item.capabilities || item.capabilities.includes(requiresDelivery(place) ? "delivery" : "pickup"));
  const returnOptions = (place: Partial<Place>) => catalog.locations.filter(item =>
    (catalog.fulfillment.allowDifferentReturnLocation || item.id === place.fulfillmentLocationId)
    && (!item.capabilities || item.capabilities.includes("return")));
  const update = (line: WaitlistLine, patch: Partial<WaitlistLine>) => {
    onChange();
    setLines(rows => rows.map(item => item.lineId === line.lineId ? { ...item, ...patch } : item));
  };
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const save = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "save";
    if (busy || (save && disabled)) return;
    const value = (name: string) => String(form.get(name) ?? "");
    const time = (name: string, original?: string) => readTime(value(name), zone, original);
    setError("");
    if (duplicateServices) return setError(en
      ? "Each service ID can appear only once in a quote. Review its times and location, remove duplicate rows and use quantity for multiple units."
      : "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。");
    if (lines.some(line => !catalog.items.some(item => item.id === line.itemGroupId)
      || (line.pricingGroupId && !catalog.pricingGroups.some(group => group.enabled && group.id === line.pricingGroupId && group.memberItemGroupIds.includes(line.itemGroupId)))))
      return setError(en ? "A product or rental option changed. Review the item selection." : "商品或租赁选项已变化，请重新选择对应行。");
    if (lines.some(line => line.pricingUnit && !catalog.pricingUnits.some(unit => unit.code === line.pricingUnit)
      || line.pricingUnit === "usage" && line.usageQuantity == null
      || line.usageQuantity != null && !(line.usageQuantity > 0 && line.usageQuantity <= 10000000)))
      return setError(en ? "Check the pricing unit and enter a positive usage amount." : "请核对计价单位，按使用量计价时须填写正数用量。");
    if (places.some(place => !place.fulfillmentMode || !catalog.fulfillment.enabledModes.includes(place.fulfillmentMode)
      || !pickupOptions(place).some(item => item.id === place.fulfillmentLocationId)
      || !returnOptions(place).some(item => item.id === (place.returnLocationId ?? place.fulfillmentLocationId))))
      return setError(en ? "Check each fulfillment method and both locations." : "请逐项核对履约方式、履约地点和归还地点。");
    if (services.some(service => !serviceOptions.some(row => row.id === service.serviceId)))
      return setError(en ? "An extra service changed. Review your service selection." : "增值服务已变化，请重新选择对应服务。");
    if (needsAddress && !addresses.some(address => address.id === value("address")))
      return setError(en ? "Choose a current saved address." : "配送地址已变化，请重新选择本人地址。");
    try {
      const startAt = time("startAt", draft.startAt), endAt = time("endAt", draft.endAt);
      const earliestStartAt = value("earliest") ? time("earliest", draft.earliestStartAt) : undefined;
      const latestStartAt = value("latest") ? time("latest", draft.latestStartAt) : undefined;
      if (Date.parse(startAt) >= Date.parse(endAt) || Date.parse(earliestStartAt ?? startAt) > Date.parse(startAt)
        || Date.parse(latestStartAt ?? startAt) < Date.parse(startAt) || Date.parse(latestStartAt ?? startAt) - Date.parse(earliestStartAt ?? startAt) > 90 * 86400000)
        throw new Error("time");
      const [primary, ...alternatives] = places.map(place => {
        if (!place.fulfillmentMode || !place.fulfillmentLocationId) throw new Error("place");
        return { fulfillmentMode: place.fulfillmentMode, fulfillmentLocationId: place.fulfillmentLocationId,
          ...(place.returnLocationId && { returnLocationId: place.returnLocationId }) };
      });
      const currency = RENTAL_CURRENCY_CODES.find(code => code === value("currency"));
      if (value("amount") && !currency) return setError(en ? "Select the budget currency." : "请选择预算币种。");
      const budget = value("amount") && currency ? { amount: Number(value("amount")), currency } : undefined;
      const selections = services.map((row): Service => {
        const start = row.key + "-start", end = row.key + "-end";
        const scheduledStartAt = value(start) ? time(start, row.scheduledStartAt) : undefined;
        const scheduledEndAt = value(end) ? time(end, row.scheduledEndAt) : undefined;
        if ((scheduledStartAt || scheduledEndAt) && (!scheduledStartAt || !scheduledEndAt || Date.parse(scheduledStartAt) >= Date.parse(scheduledEndAt)))
          throw new Error("service_time");
        return { serviceId: row.serviceId, quantity: row.quantity, scheduledStartAt, scheduledEndAt, serviceLocationId: row.serviceLocationId };
      });
      const demand: WaitlistDemand = { ...primary, startAt, endAt, timeZone: zone, lines, earliestStartAt, latestStartAt, budget,
        alternativeLocations: alternatives.length ? alternatives : undefined, services: selections.length ? selections : undefined,
        deliveryAddressId: needsAddress ? value("address") : undefined };
      if (!save) return onSearch(demand);
      const expiresAt = value("expires") ? time("expires", previous?.expiresAt) : undefined;
      onSave({ demand, expiresAt, consent: { sms, ...(sms && value("hours") && { intervalHours: Number(value("hours")) }) } });
    } catch (failure) {
      const serviceError = failure instanceof Error && failure.message === "service_time";
      setError(serviceError
        ? (en ? "Enter both service times in order or clear both." : "请按先后顺序填写服务起止时间，或同时清空。")
        : (en ? "Check your rental dates and local times. Flexible start must include your preferred start and span at most 90 days." : "请核对营业时区、取还时间和弹性区间。弹性区间须包含起租时间，最长 90 天。"));
    }
  }
  const clock = (name: string, label: string, iso?: string, required = false) => <label>{label}
    <input type="datetime-local" step="1" name={name} required={required} defaultValue={wallTime(iso, zone)} /></label>;
  return <form className="wait-form" onChange={() => { setError(""); onChange(); }} onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>{en ? "Required together" : "整单必需品"}</legend>
      {lines.map((line, index) => {
        const product = catalog.items.find(item => item.id === line.itemGroupId);
        const children = lines.some(item => item.parentLineId === line.lineId);
        const parents = lines.filter(parent => parent !== line && (!parent.parentLineId || parent.lineId === line.parentLineId));
        const specs = Object.entries({ ...product?.attributes, ...line.requirements }).filter(([key, v]) =>
          ["string", "number", "boolean"].includes(typeof v) && key.trim() && key.length <= 64 && String(v).trim() && String(v).length <= 128
          && !["__proto__", "constructor", "prototype"].includes(key));
        const pricing = catalog.pricingGroups.filter(group => group.enabled && group.memberItemGroupIds.includes(line.itemGroupId));
        return <section className="wait-item" key={line.lineId}>
          <p>{en ? "Request line" : "需求行"} · {line.lineId}</p>
          <div className="wait-grid">
            <label>{en ? "Product" : "商品"} {index + 1}
              <select required value={product?.id ?? ""} onChange={e => update(line, { itemGroupId: e.target.value, requirements: undefined,
                alternativeItemGroupIds: undefined, pricingGroupId: undefined, pricingUnit: undefined, usageQuantity: undefined })}>
                <option value="">{line.itemGroupId || (en ? "Select an item" : "请选择商品")}</option>
                {catalog.items.map(item => <option value={item.id} key={item.id}>{productLabel(item.id)}</option>)}
              </select>
            </label>
            <label>{en ? "Total units" : "总数量"}<input type="number" required min={1} max={100000} step={1} value={line.quantity || ""}
              onChange={e => update(line, { quantity: Number(e.target.value) })} /></label>
            {(pricing.length > 0 || line.pricingGroupId) && <label>{en ? "Rental option" : "租赁选项"}
              <select value={line.pricingGroupId ?? ""} onChange={event => update(line, { pricingGroupId: event.target.value || undefined })}>
                <option value="">{en ? "No preference" : "不指定"}</option>
                {line.pricingGroupId && !pricing.some(group => group.id === line.pricingGroupId) &&
                  <option disabled value={line.pricingGroupId}>{line.pricingGroupId} · {en ? "Check original" : "待核实"}</option>}
                {pricing.map(group => <option value={group.id} key={group.id}>{group.name}</option>)}
              </select></label>}
            {(catalog.pricingUnits.length > 0 || line.pricingUnit) && <label>{en ? "Pricing unit" : "计价单位"}
              <select value={line.pricingUnit ?? ""} onChange={e => {
                const pricingUnit = catalog.pricingUnits.find(unit => unit.code === e.target.value)?.code;
                update(line, { pricingUnit, usageQuantity: pricingUnit === "usage" ? line.usageQuantity : undefined });
              }}>
                <option value="">{en ? "Automatic" : "自动"}</option>
                {line.pricingUnit && !catalog.pricingUnits.some(unit => unit.code === line.pricingUnit) &&
                  <option disabled value={line.pricingUnit}>{line.pricingUnit} · {en ? "Unavailable" : "暂不可用"}</option>}
                {catalog.pricingUnits.map(unit => <option key={unit.code} value={unit.code}>{en ? originalBookingUnitLabel(unit.code, true) : unit.label}</option>)}
              </select></label>}
            {(line.pricingUnit === "usage" || line.usageQuantity != null) && <label>{en ? "Usage" : catalog.terminology.usageMetricLabel || "使用量"}
              <input type="number" min={0} max={10000000} step="any" required={line.pricingUnit === "usage"} value={line.usageQuantity ?? ""}
                onChange={event => update(line, { usageQuantity: event.target.value ? Number(event.target.value) : undefined })} />
            </label>}
            {(lines.length > 1 || !!line.parentLineId) && <label>{en ? "Required accessory for" : "必带附件所属商品"}
              <select disabled={children} value={line.parentLineId ?? ""} onChange={e => update(line, { parentLineId: e.target.value || undefined })}>
                <option value="">{en ? "Standalone" : "独立商品"}</option>
                {line.parentLineId && !parents.some(parent => parent.lineId === line.parentLineId) && <option disabled value={line.parentLineId}>
                  {en ? "Line allocation unverified" : "行归属待核实"} · {line.parentLineId}</option>}
                {parents.map(parent => <option key={parent.lineId} value={parent.lineId}>
                  {lines.indexOf(parent) + 1} · {productLabel(parent.itemGroupId)} · {parent.lineId}</option>)}
              </select></label>}
          </div>
          {product && <details><summary>{en ? "Required specifications and permitted alternatives" : "必需规格及允许替代的型号"}</summary>
            {specs.map(([key, val]) => <label className="wait-check" key={key}><input type="checkbox" checked={line.requirements?.[key] === String(val)}
              onChange={e => { const requirements = { ...line.requirements }; if (e.target.checked) requirements[key] = String(val); else delete requirements[key];
                update(line, { requirements: Object.keys(requirements).length ? requirements : undefined }); }} />
              {product.attributeLabels?.[key] ?? key} · {String(val)}</label>)}
            <label>{en ? "Alternatives (up to 12)" : "允许的备选型号（最多 12 种）"}
              <select multiple size={4} value={line.alternativeItemGroupIds ?? []} onChange={e => {
                const options = Array.from(e.target.selectedOptions, item => item.value);
                if (options.length <= 12) update(line, { alternativeItemGroupIds: options.length ? options : undefined });
              }}>{catalog.items.filter(item => item.id !== product.id).map(item => <option value={item.id} key={item.id}>{productLabel(item.id)}</option>)}</select>
            </label>
          </details>}
          {lines.length > 1 && !children && <button type="button" className="button button-outline" onClick={() => {
            onChange(); setLines(lines.filter(item => item.lineId !== line.lineId));
          }}>{en ? "Remove" : "移除商品"}</button>}
        </section>;
      })}
      <button type="button" className="button button-outline" disabled={lines.length >= 100} onClick={() => { onChange(); setLines([...lines, emptyLine()]); }}>
        {en ? "Add another item" : "添加商品或必带附件"}</button>
      {(services.length > 0 || serviceOptions.length > 0) && <>
        <h3>{en ? "Required add-ons" : "随单增值服务"} · {zone}</h3>
        {duplicateServices && <p role="alert">{en
          ? "Each service ID can appear only once in a quote. Review its times and location, remove duplicate rows and use quantity for multiple units."
          : "同一增值服务在一次报价中只能出现一行，请核对时段与地点，移除重复行并用数量表达多份。"}</p>}
        {services.map(row => {
          const edit = (patch: Partial<Service>) => {
            onChange(); setError("");
            setServices(rows => rows.map(item => item.key === row.key ? { ...item, ...patch } : item));
          };
          return <section key={row.key} className="wait-item">
            <div className="wait-grid">
              <label>{en ? "Service" : "增值服务"}<select required value={row.serviceId} onChange={e => edit({ serviceId: e.target.value })}>
                <option value="">—</option>
                {row.serviceId && !serviceOptions.some(service => service.id === row.serviceId) && <option value={row.serviceId} disabled>{row.serviceId} · {en ? "Unavailable" : "暂不可用"}</option>}
                {serviceOptions.map(option => <option value={option.id} key={option.id}>{option.name} · {option.id}</option>)}
              </select></label>
              <label>{en ? "Quantity" : "服务数量"}<input type="number" min={1} max={100000} step={1} required value={row.quantity || ""} onChange={e => edit({ quantity: Number(e.target.value) })} /></label>
              <label>{en ? "Service location" : "服务地点"}<select value={row.serviceLocationId ?? ""} onChange={e => edit({ serviceLocationId: e.target.value || undefined })}>
                <option value="">{en ? "No preference" : "不指定"}</option>
                {row.serviceLocationId && !catalog.locations.some(place => place.id === row.serviceLocationId) && <option disabled value={row.serviceLocationId}>{row.serviceLocationId}</option>}
                {catalog.locations.map(place => <option key={place.id} value={place.id}>{place.name}</option>)}
              </select></label>
              {clock(row.key + "-start", en ? "Service starts" : "服务开始", row.scheduledStartAt)}
              {clock(row.key + "-end", en ? "Service ends" : "服务结束", row.scheduledEndAt)}
            </div>
            <button type="button" className="button button-outline" onClick={() => {
              onChange(); setError(""); setServices(services.filter(item => item.key !== row.key));
            }}>{en ? "Remove service" : "移除服务"}</button>
          </section>;
        })}
        {serviceOptions.length > 0 && <button type="button" className="button button-outline" disabled={services.length >= 50} onClick={() => {
          onChange(); setServices([...services, serviceRow({ serviceId: "", quantity: 1 })]);
        }}>{en ? "Add a service" : "添加增值服务"}</button>}
      </>}
      <h3>{en ? "Dates and locations" : "取还时间与地点"} · {zone}</h3>
      <div className="wait-grid">
        {clock("startAt", en ? "Start" : "起租时间", draft.startAt, true)}{clock("endAt", en ? "End" : "结束时间", draft.endAt, true)}
        {clock("earliest", en ? "Earliest start" : "最早起租", draft.earliestStartAt)}{clock("latest", en ? "Latest start" : "最晚起租", draft.latestStartAt)}
      </div>
      {places.map((place, index) => {
        const edit = (patch: Partial<Place>) => setPlaces(places.map((row, i) => index === i ? { ...row, ...patch } : row));
        const returns = returnOptions(place);
        return <div className="wait-grid" key={index}>
          <label>{index ? (en ? "Alternative method" : "允许的备选方式") : (en ? "Fulfillment" : "履约方式")}
            <select required value={place.fulfillmentMode ?? ""} onChange={e => edit({ fulfillmentMode: catalog.fulfillment.enabledModes.find(m => m === e.target.value),
              fulfillmentLocationId: undefined, returnLocationId: undefined })}>
              <option value="">—</option>{catalog.fulfillment.enabledModes.map(mode => <option key={mode} value={mode}>{originalBookingModeLabel(mode, en)}</option>)}
            </select>
          </label>
          <label>{en ? "Location" : "履约地点"}<select required value={place.fulfillmentLocationId ?? ""} onChange={e => edit({ fulfillmentLocationId: e.target.value, returnLocationId: undefined })}>
            <option value="">—</option>{pickupOptions(place)
              .map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          {place.fulfillmentLocationId && <label>{en ? "Return" : "归还地点"}<select required value={place.returnLocationId ?? place.fulfillmentLocationId}
            onChange={e => edit({ returnLocationId: e.target.value })}>
            <option value="">—</option>{returns.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
          </select></label>}
          {!!index && <button type="button" className="button button-outline" onClick={() => { onChange(); setPlaces(places.filter((_, i) => i !== index)); }}>{en ? "Remove" : "移除"}</button>}
        </div>;
      })}
      <button type="button" className="button button-outline" disabled={places.length >= 9} onClick={() => { onChange(); setPlaces([...places, {}]); }}>
        {en ? "Allow another location or method" : "添加可接受的地点或方式"}</button>
      {needsAddress && !addresses.length && <p role="alert">{en ? "No saved address is available. Check your addresses before requesting delivery." : "暂无可用的本人配送地址，请先核对地址簿。"}</p>}
      {needsAddress && <label>{en ? "Delivery address" : "配送地址"}<select name="address" required defaultValue={draft.deliveryAddressId ?? ""}>
        <option value="">—</option>{addresses.map(row => <option key={row.id} value={row.id}>{row.city} · {row.detail} · {row.phoneMasked}</option>)}
      </select></label>}
      <div className="wait-grid">
        <label>{en ? "Preferred budget" : "偏好预算"}<input name="amount" type="number" min={0} max={9999999999.99} step="0.01" defaultValue={draft.budget?.amount} /></label>
        <label>{en ? "Currency" : "币种"}<select name="currency" defaultValue={draft.budget?.currency ?? ""}>
          <option value="">—</option>{RENTAL_CURRENCY_CODES.map(code => <option key={code} value={code}>{code}</option>)}
        </select></label>
        {clock("expires", en ? "Wait until" : "候补截止时间", previous?.expiresAt)}
      </div>
      <label className="wait-check"><input type="checkbox" checked={sms} onChange={e => setSms(e.target.checked)} />
        {en ? "Allow SMS alerts for this request" : "同意接收本次候补的到货短信"}</label>
      {sms && <label>{en ? "Minimum hours between alerts" : "提醒最短间隔（小时）"}<input type="number" name="hours" min={24} max={8760} step={1} defaultValue={previous?.consent?.intervalHours} /></label>}
      {error && <p role="alert">{error}</p>}
      <div className="wait-actions">
        {!detail && <button type="submit" value="search" className="button button-dark">{en ? "Check all items now" : "立即整单查货"}</button>}
        <button type="submit" value="save" disabled={disabled} className="button button-outline">{detail ? (en ? "Save changes" : "保存修订") : (en ? "Join waitlist" : "登记候补")}</button>
      </div>
      <small>{en ? "A search does not reserve stock or register you. Changes to required items may reset your queue time." : "查货不会锁库存或自动登记。修改需求条件可能重新排队。"}</small>
    </fieldset>
  </form>;
}
