/** 登录只接续候补定位和公开商品选择。本人、空间与商品可见性仍在登录后读取。 */
import type { PublicCatalogResponse, WaitlistDemand } from "@rental-os/rental-core/clients/website";
import { clientQuoteTimeRange } from "../features/ai-native/client-quote-time";

export const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,190}$/.test(value);

export function waitlistLoginParams(params: URLSearchParams, toLogin: boolean) {
  const target = new URLSearchParams({ section: "waitlist" });
  const view = params.get(toLogin ? "view" : "waitlistView");
  const keyForView = toLogin ? "waitlistView" : "view";
  const service = params.get("service");
  if (params.getAll("service").length === 1 && validId(service)) target.set("service", service);
  const opportunity = params.get("opportunityId"), intent = params.get("intentId");
  const quote = params.get("quoteId");
  if (validId(opportunity)) target.set("opportunityId", opportunity);
  else if (validId(intent)) {
    target.set("intentId", intent);
    if (view === "again") target.set(keyForView, "again");
    const order = params.get("fromOrder");
    if (params.getAll("fromOrder").length === 1 && validId(order)) target.set("fromOrder", order);
  } else if (["quote", "new"].includes(view ?? "") && params.getAll("quoteId").length === 1 && validId(quote)) {
    target.set(keyForView, view!); target.set("quoteId", quote);
  } else if (view === "again" && params.getAll("fromOrder").length === 1 && validId(params.get("fromOrder"))) {
    target.set(keyForView, "again");
    target.set("fromOrder", params.get("fromOrder")!);
  } else if (view === "new") {
    target.set(keyForView, "new");
    for (const key of ["item", "qty", "start", "end", "fulfillment", "pickup", "return"]) {
      const value = params.get(key);
      if (validId(value)) target.set(key, value);
    }
  } else if (view === "grants") target.set(keyForView, "grants");
  return target;
}

export function productSeed(params: URLSearchParams, catalog: PublicCatalogResponse): Partial<WaitlistDemand> | undefined {
  const item = params.get("item");
  if (!item) return;
  const quantity = Number(params.get("qty")), pickup = params.get("pickup"), back = params.get("return");
  const method = params.get("fulfillment");
  if (params.get("service") !== catalog.workspace.workspaceCode || !catalog.items.some(row => row.id === item)
    || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 100000
    || (pickup && !catalog.locations.some(location => location.id === pickup))
    || (back && !catalog.locations.some(location => location.id === back)) || (method !== "delivery" && method !== "pickup"))
    throw new Error("waitlist_product_changed");
  const times = clientQuoteTimeRange(params.get("start") ?? "", params.get("end") ?? "", catalog.timeZone);
  const choices = catalog.fulfillment.enabledModes.filter(value => value.endsWith("pickup_return") === (method === "pickup"));
  return { ...times, lines: [{ lineId: crypto.randomUUID(), itemGroupId: item, quantity }],
    fulfillmentMode: choices.length === 1 ? choices[0] : undefined, fulfillmentLocationId: pickup ?? undefined,
    returnLocationId: method === "pickup" && back ? back : undefined };
}
