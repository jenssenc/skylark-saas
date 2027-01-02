/** 原候选只读试算金额。仅校验和投影原值，不计算新价、不解析文案、不补齐旧候选。
 * 新字段有值时须完整、同币种并保留原分精度；正式交易与历史回读另核原报价和来源。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { sumMoney } from "./money";
import type { WaitlistCandidate } from "./waitlist";

type Preview = NonNullable<WaitlistCandidate["pricePreview"]>;
const amount = z.number().finite().nonnegative().refine(value => {
  try { return sumMoney([value]) === value; }
  catch { return false; }
});
const currency = z.string().refine((value): value is Preview["currency"] => RENTAL_CURRENCY_CODES.some(code => code === value));
const previewSchema = z.object({ currency,payableAmount:amount,depositAmount:amount,preAuthAmount:amount }).strict();
/** 返回新投影以免把存储对象或额外字段带出；缺省始终保留缺省，损坏值不伪装成旧数据。 */
export function readWaitPricePreview(candidate: Pick<WaitlistCandidate,"pricePreview">): Preview | undefined {
  if (candidate.pricePreview === undefined) return;
  const parsed = previewSchema.safeParse(candidate.pricePreview);
  if (!parsed.success) throw new ServiceUnavailableException("原候选试算金额暂不可核实，请保留原选择核对");
  return parsed.data;
}
/** 新选择不得在定向复查时丢掉或更换金额。旧选择缺省时仍由原候选号/报价约束比较，不回填新字段。 */
export function waitPricePreviewUnchanged(original: WaitlistCandidate, current: WaitlistCandidate) {
  const before = readWaitPricePreview(original), after = readWaitPricePreview(current);
  return before === undefined || after !== undefined && requestFingerprint(before) === requestFingerprint(after);
}
