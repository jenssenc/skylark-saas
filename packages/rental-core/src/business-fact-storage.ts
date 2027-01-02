/** Rental报价、券、奖励及通知的私有PostgreSQL视图；当前范围和原事件由宿主提供，公共Core合同不携带生成模型。 */
import type { Prisma } from "@prisma/client";
import type { RentalQuoteInventoryReader } from "./quote-inventory-basis";
import type { RentalQuoteConfigurationReader } from "./quote-configuration";
import type { RentalQuoteCapabilityTransaction } from "./postgres-quote-capabilities";
import type { RentalQuoteInventoryBasis, RentalQuoteSnapshotV1 } from "./contracts";
import type { WaitlistNoticeReason } from "./waitlist";

export interface RentalBusinessFactTransaction extends RentalQuoteCapabilityTransaction {
  $queryRaw: Prisma.TransactionClient["$queryRaw"];
  $executeRaw: Prisma.TransactionClient["$executeRaw"];
  businessWorkspace: Pick<Prisma.TransactionClient["businessWorkspace"], "findFirst" | "findMany">;
  rentalOrder: Pick<Prisma.TransactionClient["rentalOrder"], "findFirst">;
  rentalQuote: Pick<Prisma.TransactionClient["rentalQuote"], "findFirst" | "findMany" | "findUnique" | "create" | "update" | "updateMany">;
  rentalCustomerCoupon: Pick<Prisma.TransactionClient["rentalCustomerCoupon"], "count" | "findFirst" | "findMany" | "findUnique" | "create" | "update" | "updateMany">;
  rentalRewardLedgerEntry: Pick<Prisma.TransactionClient["rentalRewardLedgerEntry"], "findMany" | "findUnique" | "create" | "update">;
  rentalBenefitAccount: Pick<Prisma.TransactionClient["rentalBenefitAccount"], "findMany" | "upsert">;
  rentalReferral: Pick<Prisma.TransactionClient["rentalReferral"], "findMany" | "upsert">;
  rentalNotificationLog: Pick<Prisma.TransactionClient["rentalNotificationLog"], "findFirst" | "findMany" | "create" | "createMany" | "updateMany">;
  rentalNotificationRateBucket: Pick<Prisma.TransactionClient["rentalNotificationRateBucket"], "createMany" | "updateMany">;
}

/** 根数据源与调用方事务使用同一表视图，通知观察者存在时保留原事务提交方式。 */
export type RentalBusinessFactStorage<TTransaction extends RentalBusinessFactTransaction> = TTransaction & {
  $transaction<T>(
    run: (transaction: TTransaction) => Promise<T>,
    options?: { isolationLevel: "ReadCommitted" }
  ): Promise<T>;
};

/** 仅在派发事务和随后一次运输调用之间传递，不落日志，不携带配置内容。 */
export interface NotificationDispatchTemplate {
  providerTemplateCode: string; variableKeys: string[];
  channel: { id: string; provider: "aliyun_sms" | "tencent_sms"; updatedAt: Date; expiresAt: Date };
}
export type WaitlistDispatchTemplate = NotificationDispatchTemplate;

export interface RentalBusinessFactContacts<TTransaction extends RentalBusinessFactTransaction> {
  /** 只在原发送认领事务中执行。拒绝会关闭本条候补提醒，不触发新发送。 */
  waitlistDispatch?(tx: TTransaction, log: Prisma.RentalNotificationLogGetPayload<object>): Promise<WaitlistNoticeReason | WaitlistDispatchTemplate>;
  /** 原异常通知只在原发送认领事务复核。收件人明文仅在当前调用栈，禁止写入来源或收据。 */
  dispatchIncident?(tx: TTransaction, log: Prisma.RentalNotificationLogGetPayload<object>, recipient?: string): Promise<string | NotificationDispatchTemplate>;
  resolveWorkspaceId(client: RentalBusinessFactTransaction, tenantId: string): PromiseLike<string>;
  /** 每次从原服务端身份生成，前后读取不缓存旧权限。 */
  orderVisibilityWhere(): Prisma.RentalOrderWhereInput;
  quoteConfiguration: RentalQuoteInventoryReader<TTransaction>;
  /** 缺少该组合读口时只拒绝新报价，已存报价和原收据继续沿历史依据。 */
  quoteConfigurationBasis?: RentalQuoteConfigurationReader<TTransaction>;
  /** 新报价持有空间锁后复核原供给，历史消费和原号读取不重新签发授权。 */
  assertPartnerQuoteSupply?(tx: TTransaction, workspaceId: string, quote: RentalQuoteSnapshotV1,
    groups: RentalQuoteInventoryBasis["groups"]): Promise<void>;
  events?: {
    /** 原事实与事件在同一事务提交；外部短信执行仍由原通知服务负责。 */
    notification(transaction: TTransaction, scope: { tenantId: string; workspaceId: string }, id: string): PromiseLike<unknown>;
  };
}
