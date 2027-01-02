/** 周期核账与资产归属只复核换货时已入账的租金、服务及完整计价段。原变更和原收据不作改写。 */
import { sqltag as sql } from "@prisma/client/runtime/library";

export function exchangeRentDiff(diff: ReturnType<typeof sql>) {
  // 旧凭据的摘要覆盖原 diff，已能读取的历史必须逐字保留。超限时才剔除与核价无关的
  // 取还模板、后续逾期计费依据等。服务缺项保留为 null，由原核价规则拒绝。
  return sql`CASE WHEN octet_length(${diff}::text)<=262144 THEN ${diff}
    WHEN jsonb_typeof(${diff}#>'{exchange,executionBasis,linePricing}')='object' THEN (
      SELECT evidence FROM (SELECT jsonb_build_object(
        'differenceAmount',${diff}->'differenceAmount',
        'addedServices',${diff}->'addedServices','cancelledServices',${diff}->'cancelledServices',
        'exchange',jsonb_build_object('orderLineId',${diff}#>'{exchange,orderLineId}',
          'originalAmount',${diff}#>'{exchange,originalAmount}','replacementAmount',${diff}#>'{exchange,replacementAmount}',
          'executionBasis',jsonb_build_object('effectiveFrom',${diff}#>'{exchange,executionBasis,effectiveFrom}',
            'linePricing',(${diff}#>'{exchange,executionBasis,linePricing}')-'overdueBasis'))
      ) AS evidence) projected WHERE octet_length(evidence::text)<=262144
    ) END`;
}
