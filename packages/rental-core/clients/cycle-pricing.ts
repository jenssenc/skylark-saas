/** 只整理本次报价已冻结的计价依据。逐行原价、按组扣减以及非租金各列一次，不在端侧折算或分摊。 */
import { RENTAL_PRICING_UNIT_LABELS } from "../src/contracts";
import type { RentalCyclePlan } from "../src/recurring-rental";

export function cycleQuoteBreakdown(plan: RentalCyclePlan) {
  const source = plan.pricingBasis;
  if (!source || source.version !== "quote-rent-1" || typeof source.pricingPlanVersion !== "string" || !source.pricingPlanVersion.trim()
    || !Array.isArray(source.rates) || !Array.isArray(source.groups) || !source.groups.length) return null;
  const lines = new Set(plan.lines.map(line => line.quoteLine));
  const rates = new Map(source.rates.map(rate => [rate?.quoteLine, rate]));
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  if (lines.size !== plan.lines.length || rates.size !== lines.size || source.rates.length !== lines.size) return null;
  for (const line of lines) {
    const rate = rates.get(line);
    if (!Number.isInteger(line) || line < 1 || !rate || !Object.prototype.hasOwnProperty.call(RENTAL_PRICING_UNIT_LABELS, rate.unit)
      || ![rate.baseAmount, rate.minimumUnits, rate.gross].every(valid)
      || (rate.unit === "hour" ? !rate.hourGranularityMinutes || !valid(rate.hourGranularityMinutes) : rate.hourGranularityMinutes !== undefined)) return null;
  }
  // 同价组可能有多个原行。少一行、重复一行都不能据此说明每行净额。
  for (const group of source.groups) {
    if (!Array.isArray(group?.quoteLines) || !group.quoteLines.length || ![group.gross, group.marketing, group.coupon, group.membership, group.net].every(valid)) return null;
    for (const id of group.quoteLines) if (!lines.delete(id)) return null;
  }
  if (lines.size || ![source.service, source.fulfillment, source.nonRentDiscount, source.nonRentPayable].every(valid)) return null;
  return { ...source, byLine: rates };
}

/** 两个小程序复用行文与原单位名称，各端传入原币种的展示方法。 */
export function cycleQuoteText(plan: RentalCyclePlan, money: (amount: number) => string) {
  const basis = cycleQuoteBreakdown(plan);
  const pricing = plan.terms.pricing === "installments" ? "各期分配同一笔原净租金，优惠只扣一次。" : "本次只承诺当前报价覆盖的租期，下一期须另核报价。";
  const lines = plan.lines.map(line => {
    const rate = basis?.byLine.get(line.quoteLine);
    const label = "原报价行索引 " + line.quoteLine + " · " + line.itemGroupId + " · 数量 " + line.quantity;
    return { key: String(line.quoteLine), text: !rate ? label : [label,
      money(rate.baseAmount) + " / " + RENTAL_PRICING_UNIT_LABELS[rate.unit] + " · 最低计费单位数 " + rate.minimumUnits,
      rate.hourGranularityMinutes && "计费步长 " + rate.hourGranularityMinutes + " 分钟", "原行租金 " + money(rate.gross)].filter(Boolean).join("\n") };
  });
  const summary = !basis ? [pricing, "原计价明细待核，请查看原报价。"] : [pricing,
    "原计价方案版本 " + basis.pricingPlanVersion,
    ...basis.groups.map(group => ["报价行 " + group.quoteLines.join("、") + " · 原租金 " + money(group.gross),
      "营销扣减 " + money(group.marketing) + " · 会员扣减 " + money(group.membership) + " · 券扣减 " + money(group.coupon),
      "组内净租金 " + money(group.net)].join("\n")),
    "服务费 " + money(basis.service) + " · 履约费 " + money(basis.fulfillment),
    "非租金扣减 " + money(basis.nonRentDiscount) + " · 非租金应付 " + money(basis.nonRentPayable)];
  return { lines, summary: summary.join("\n") };
}
