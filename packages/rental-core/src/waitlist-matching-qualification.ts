/** 候选仅说明原报价的租用人资格条件。通过原供给事务后生成已核说明，会员、资格和实物证照各沿原裁定。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { RentalQuoteSnapshotV1 } from "./contracts";

type QualificationQuote = Pick<RentalQuoteSnapshotV1, "ruleSnapshot" | "membershipSnapshot" | "request">;

/** 只核快照依据完整性。实际审核状态及有效期由原会员动作校验，保留其临界时点和无到期日语义。 */
export function waitlistQuoteQualificationRule(quote: QualificationQuote) {
  const rule = quote.ruleSnapshot?.qualification;
  const qualifications = quote.membershipSnapshot?.qualifications;
  if (!rule || typeof rule.required !== "boolean" || rule.required
    && (!Number.isFinite(rule.minimumValidityDays) || rule.minimumValidityDays < 0
      || !Array.isArray(rule.documentTypes) || !rule.documentTypes.every(type => typeof type === "string")
      || !rule.documentTypes.some(type => type.trim().length > 0)
      || !Array.isArray(qualifications)
      || qualifications.some(row => !row || typeof row.id !== "string"
        || typeof row.qualificationType !== "string")))
    throw new ServiceUnavailableException("候补原报价的租用人资格依据尚不能完整核回");
  return rule;
}

/** 本次校验窗及规则均来自原报价，原样对照须另有完整原报价依据。 */
export function waitlistQualificationDifferences(quote: QualificationQuote): string[] {
  const rule = waitlistQuoteQualificationRule(quote);
  if (!rule.required) return ["本次租用人准入已按原会员身份和办理范围复核"];
  return ["本次租用人提交资格已在原供给观察中按报价规则复核通过",
    `本次资格最短剩余有效期为 ${rule.minimumValidityDays} 天，自起租 ${quote.request.startAt} 起算，且至少覆盖至 ${quote.request.endAt}（UTC）`];
}
