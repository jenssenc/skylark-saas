/** 只拆分一笔已冻结的原净租金，不求新价格。自然周期按经营当地日界；锚定周期始终从原起租日推算。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { businessDateKeyFromIndex, businessDayIndex, businessInstantsFromLocal, businessLocalDateTime, isValidTimeZone } from "./business-day";
import { apportionAssetRent } from "./order-asset-rent";
import { sumMoney } from "./money";
import { rentalPricingStrategy } from "./pricing";
import type { RentalPricingRate } from "./contracts";
import type { RentalCycleTerms, RentalCyclePeriod } from "./recurring-rental";

function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a; }
function monthDate(year: number, month: number, anchor: number) {
  const lastDay = new Date(Date.UTC(year,month + 1,0)).getUTCDate();
  return new Date(Date.UTC(year,month,Math.min(anchor,lastDay))).toISOString().slice(0,10);
}

export function rentalCyclePeriods(terms: RentalCycleTerms, startAt: string, endAt: string, timeZone: string,
  rent: number, anchorAt = startAt, rates?: readonly Pick<RentalPricingRate,"unit">[]): RentalCyclePeriod[] {
  if (!isValidTimeZone(timeZone) || !(Date.parse(anchorAt) <= Date.parse(startAt) && Date.parse(startAt) < Date.parse(endAt))
    || Date.parse(startAt) % 1000 !== 0 || Date.parse(endAt) % 1000 !== 0)
    throw new ConflictException("原报价缺少可核的经营时区或整秒租期");
  const { cadence, issueLeadDays, dueLeadDays } = terms;
  const from = businessLocalDateTime(startAt,timeZone), until = businessLocalDateTime(endAt,timeZone);
  const origin = businessLocalDateTime(anchorAt,timeZone);
  const [year,month,anchor] = origin.slice(0,10).split("-").map(Number);
  const time = origin.slice(10), day = businessDayIndex(anchorAt,timeZone);
  const calendar = cadence.unit === "calendar_month" || cadence.unit === "calendar_quarter";
  // 自然日按占用日期计费。仅原报价每行都用该策略时，首尾不足一日才能沿原进位；
  // 720 小时的 month、固定 24 小时和混合计价均不能当成自然日或自然月单价。
  const calendarDays = calendar && rates?.length && rates.every(rate=>rate.unit==="calendar_day")
    ? rentalPricingStrategy("calendar_day") : undefined;
  if (!calendarDays && (time !== from.slice(10) || time !== until.slice(10) || calendar && time !== "T00:00:00"))
    throw new BadRequestException("日折算需完整营业日，非整日租期须先核原计费单位与进位规则");
  const local = new Map<string,string>();
  function instant(date: string, clock = calendar ? "T00:00:00" : time) {
    const key=date+clock;
    const cached = local.get(key);
    if (cached) return cached;
    const matches = businessInstantsFromLocal(key,timeZone);
    if (matches.length !== 1) throw new BadRequestException("经营当地时刻不存在或对应两个瞬间，请调整账期或租期");
    local.set(key,matches[0]); return matches[0];
  }
  if (instant(from.slice(0,10),from.slice(10)) !== startAt || instant(until.slice(0,10),until.slice(10)) !== endAt)
    throw new ConflictException("原报价租期与当地日界不一致");
  const boundary = (index: number) => {
    if (cadence.unit === "fixed_days") return instant(businessDateKeyFromIndex(day + index * cadence.days));
    const stride = cadence.unit === "calendar_quarter" ? 3 : cadence.unit === "yearly_anniversary" ? 12 : 1;
    const startMonth = cadence.unit === "calendar_quarter" ? Math.floor((month-1)/3)*3 : month-1;
    return instant(monthDate(year,startMonth + index * stride,calendar ? 1 : anchor));
  };
  const periods: Omit<RentalCyclePeriod,"amount" | "roundingCent">[] = [];
  // 续期保持首次起租的月末/闰日锚点；首段落在短月末不代表后续月份也改到 28 日。
  let start = startAt, index = 0;
  while (index < 366 && boundary(index+1) <= startAt) index++;
  for (; start < endAt; index++) {
    if (index >= 366) throw new BadRequestException("单份协议最多支持 366 期，请按有限租期分段确认");
    const periodStartAt = boundary(index), periodEndAt = boundary(index + 1);
    const end = periodEndAt < endAt ? periodEndAt : endAt;
    const first = businessDayIndex(start,timeZone), firstTime = businessLocalDateTime(start,timeZone).slice(10);
    const days = calendarDays?.billableUnits(start,end,{timeZone}) ?? businessDayIndex(end,timeZone) - first;
    const periodDays = businessDayIndex(periodEndAt,timeZone) - businessDayIndex(periodStartAt,timeZone);
    if (start < periodStartAt || start >= end || days <= 0 || days > periodDays) throw new ConflictException("原计费日无法完整覆盖租期");
    periods.push({ sequence: periods.length+1, startAt: start, endAt: end, periodStartAt, periodEndAt, days, periodDays,
      issueAt: instant(businessDateKeyFromIndex(first - issueLeadDays),firstTime),
      dueAt: instant(businessDateKeyFromIndex(first - dueLeadDays),firstTime) });
    start = end;
  }
  if (calendarDays && periods.reduce((count,p)=>count+p.days,0)!==calendarDays.billableUnits(startAt,endAt,{timeZone}))
    throw new ConflictException("分期天数与原报价占用日期不一致");
  if (terms.pricing === "per_cycle" && periods.length !== 1)
    throw new BadRequestException("逐期租金须按本期取得独立报价，不能以首期报价承诺后续供给");
  const amounts=apportionRentalCycleAmount(terms.proration,rent,periods);
  return periods.map((p,index)=>({...p,...amounts[index]}));
}

/** 将一笔已核金额按冻结账期折算分配。它不查询价格、不核销资金，也不生成新费用。 */
export function apportionRentalCycleAmount(proration:RentalCycleTerms["proration"],rent:number,
  periods:readonly Pick<RentalCyclePeriod,"sequence"|"days"|"periodDays">[]) {
  if (!["actual_days","whole_period"].includes(proration) || !periods.length || periods.length>366 || new Set(periods.map(p=>p.sequence)).size!==periods.length
    || periods.some(p=>!Number.isSafeInteger(p.sequence) || p.sequence<1 || !Number.isSafeInteger(p.days)
      || !Number.isSafeInteger(p.periodDays) || p.days<=0 || p.days>p.periodDays))
    throw new ConflictException("原租金分期依据不可核");
  // 同一类周期的分母只有对应的自然天数。通分后应用原租金分摊的最大余数法，等余数按期号稳定分配。
  const common = periods.reduce((n,p) => n / gcd(n,p.periodDays) * p.periodDays,1);
  const weights = periods.map(p => ({ assetId: String(p.sequence).padStart(3,"0"),
    weightMillis: proration === "whole_period" ? 1 : (common / p.periodDays) * p.days }));
  const allocation = apportionAssetRent(rent, weights);
  if (!allocation || sumMoney([...allocation.values()].map(x => x.amount)) !== rent) throw new ConflictException("原租金分期依据不可核");
  return weights.map(weight=>{
    const amount=allocation.get(weight.assetId);
    if (!amount) throw new ConflictException("原租金分期依据不可核");
    return amount;
  });
}
