/** 原费用凭证行及稳定来源键。供工单、运输和客户端复用，分摊计算留在各服务端原办理。 */
import { z } from "zod";
import { acquisitionMoney } from "./asset-acquisitions";

const reference = z.string().trim().min(1).max(191);
export const WorkCostSourceLine = z.object({
  issuer: reference, document: reference, line: reference,
  amount: acquisitionMoney, includedTax: acquisitionMoney.nullable()
}).strict().refine(row => row.includedTax === null || row.includedTax <= row.amount, "其中税额不可超过原行金额");
export type ActualCostSourceLine = z.infer<typeof WorkCostSourceLine>;
export const workCostSourceKey = (row: ActualCostSourceLine) =>
  JSON.stringify([row.issuer, row.document, row.line].map(value => value.normalize("NFKC").trim().toLowerCase()));
