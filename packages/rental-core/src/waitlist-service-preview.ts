/** 原候选的服务安排只读投影。保留顺序和缺省，不补服务、不解析文案；正式报价仍是唯一安排依据。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { RentalQuoteSnapshotV1 } from "./contracts";
import type { WaitlistCandidate } from "./waitlist";
import { waitServiceIdsUnique } from "./waitlist-validation";

type Preview = NonNullable<WaitlistCandidate["servicePreview"]>;
const id = z.string().min(1).max(191).regex(/^[A-Za-z0-9_.:-]+$/u);
const instant = z.string().datetime().refine(value => Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value);
const previewSchema = z.array(z.object({ serviceId:id,quantity:z.number().int().positive().max(100000),
  scheduledStartAt:instant,scheduledEndAt:instant,serviceLocationId:id
}).strict().refine(row => row.scheduledStartAt < row.scheduledEndAt)).max(50);

/** 只核结构并返回五个原字段，不在历史读取时合并或去重。旧件不填默认地点/租期，损坏值不能伪装成缺省。
 * 新候选保存、选择和继续办理另外核服务 ID 唯一性；不能凭本结构投影取得办理资格。 */
export function readWaitServicePreview(candidate: Pick<WaitlistCandidate,"servicePreview">): Preview | undefined {
  if (candidate.servicePreview === undefined) return;
  const parsed = previewSchema.safeParse(candidate.servicePreview);
  if (!parsed.success) throw new ServiceUnavailableException("原候选服务安排暂不可核实，请保留原选择核对");
  return parsed.data;
}

/** 有新字段的原选择在定向复查时不能丢项、换序或改时地；旧件仍由原完整候选号/报价判定。 */
export function waitServicePreviewUnchanged(original: WaitlistCandidate, current: WaitlistCandidate) {
  const before = readWaitServicePreview(original),after = readWaitServicePreview(current);
  if (!waitServiceIdsUnique(original.request.services) || !waitServiceIdsUnique(current.request.services)
    || !waitServiceIdsUnique(before) || !waitServiceIdsUnique(after)) return false;
  return before === undefined || after !== undefined && requestFingerprint(before) === requestFingerprint(after);
}

/** 只与该份获权原报价的冻结快照比较。返回 false 可逐报价隔离坏原件，不阻断同页其他证明。
 * 此处核原账一致性，不用新办理的服务唯一性抹去旧收据；继续办理和选择投影另核重复服务。 */
export function waitServicePreviewMatchesQuote(candidate: Pick<WaitlistCandidate,"servicePreview">,
  quote: Pick<RentalQuoteSnapshotV1,"serviceSnapshots">) {
  if (candidate.servicePreview === undefined) return true;
  const preview = previewSchema.safeParse(candidate.servicePreview);
  if (!preview.success || !Array.isArray(quote.serviceSnapshots)) return false;
  const snapshots = previewSchema.safeParse(quote.serviceSnapshots.map(row => row && ({ serviceId:row.serviceId,quantity:row.quantity,
    scheduledStartAt:row.scheduledStartAt,scheduledEndAt:row.scheduledEndAt,serviceLocationId:row.serviceLocationId })));
  return snapshots.success && requestFingerprint(preview.data) === requestFingerprint(snapshots.data);
}
