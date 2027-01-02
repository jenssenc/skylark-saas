/** 同一次原清单查货的行与库存池。只读联合核对快照，库存缺量、报价和成交各沿原记录计一次。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import type { WaitlistClient, WaitlistDetail } from "./WaitlistOrderSource";

type Demand = Awaited<ReturnType<WaitlistClient["insight"]>>["demands"][number];
type Line = Demand["requestedLines"][number];
type Pool = Demand["inventoryPools"][number];
type Props = { demand: Demand; product(id: string): string };

function requestLines(demand: Demand) {
  const rows = demand.requestedLines;
  if (!Array.isArray(rows) || !rows.length || rows.length !== demand.lines
    || rows.some(row => !row?.lineId || !row.itemGroupId || !Number.isSafeInteger(row.quantity) || row.quantity < 1)
    || new Set(rows.map(row => row.lineId)).size !== rows.length) return [];
  return rows;
}

/** 附件行的数量已经是实需总数。单位缺失时按原型号分列，不用当前商品资料补历史单位。 */
export function RequestedQuantities({ demand, product }: Props) {
  const { t, locale } = useLocale();
  const totals = new Map<string, number>();
  const pending = new Map<string, number>();
  const rows = requestLines(demand);
  if (!rows.length) return <>{t("待核实")}</>;
  for (const row of rows) {
    const unit = row.unit?.trim();
    const group = unit ? totals : pending;
    const key = unit || row.itemGroupId;
    group.set(key, (group.get(key) ?? 0) + row.quantity);
  }
  return <>{[...Array.from(totals, ([unit, quantity]) => quantity.toLocaleString(locale) + " " + unit),
    ...Array.from(pending, ([id, quantity]) => product(id) + " × " + quantity.toLocaleString(locale) + " · " + t("单位待核"))
  ].join(" / ")}</>;
}

const statuses = { satisfied: "库存已满足", blocked: "缺件受阻", unknown: "待核实" };
const tones = { satisfied: "success", blocked: "warning", unknown: "neutral" } as const;

export function InventoryStatus({ status }: { status: Line["status"] }) {
  const { t } = useLocale();
  const key = Object.hasOwn(statuses, status) ? status : "unknown";
  return <DataTableStatus variant="soft" tone={tones[key]}>{t(statuses[key])}</DataTableStatus>;
}

// 匹配结果也汇入了各池的限制。整单只列其余说明，旧观察缺少逐池依据时沿用原说明。
export function generalMatchReasons(observation: NonNullable<WaitlistDetail["lastObservation"]>) {
  const perPool = new Set(observation.shortages.flatMap(pool => pool.recoveryReasons ?? []));
  return observation.reasons.filter(reason => !perPool.has(reason));
}

/** 只描述原样查货当时该池的限制。其他方案及当前库存均不能作为该池的历史恢复依据。 */
export function PoolRecoveryBasis({ pool }: { pool: Pick<Pool, "recoveryReasons"> }) {
  const { t } = useLocale();
  const reasons = new Set(pool.recoveryReasons?.map(reason => reason.trim()).filter(Boolean));
  if (!reasons.size) return <>{t("缺少预计恢复依据")}</>;
  return <>{Array.from(reasons, reason => <div key={reason}>{t(reason)}</div>)}</>;
}

export function WaitlistInventoryImpact({ demand, product, at, asOf, recovery, compact }: Props & {
  at(time: string): string; asOf: string; compact: boolean;
  recovery(recoveredAt: string | null, shortageAt: string | null): string;
}) {
  const { t, locale } = useLocale();
  const { inventoryAt, inventoryRevision, inventoryComplete } = demand;
  const rows = requestLines(demand);
  const pending = t("待核实");
  if (!rows.length) return <p className="muted">{t("原需求行与库存记录待核实")}</p>;
  const byId = new Map(rows.map(row => [row.lineId, row]));
  const observed = !!inventoryAt && Date.parse(inventoryAt) >= Date.parse(demand.requestedAt) && Date.parse(inventoryAt) <= Date.parse(asOf)
    && inventoryRevision != null && Number.isSafeInteger(inventoryRevision) && inventoryRevision > 0 && inventoryRevision <= demand.revision;
  const pools = observed && Array.isArray(demand.inventoryPools) ? demand.inventoryPools : [];
  // 同一意向可能先恢复、再缺货。只引用本次观察后该池记录的原样恢复，不能沿用整单的首次恢复。
  const latest = new Map(demand.shortages.filter(row => row.lastMissingAt === inventoryAt).map(row => [row.itemGroupId, row]));
  const recoveryAfter = (pool: Pool) => {
    const row = latest.get(pool.itemGroupId);
    return row ? recovery(row.recoveredAt, row.lastMissingAt) : pending;
  };
  const poolsByLine = new Map<string, string[]>();
  for (const pool of pools) {
    for (const id of pool.lineIds) {
      const matches = poolsByLine.get(id) ?? [];
      matches.push(pool.itemGroupId);
      poolsByLine.set(id, matches);
    }
  }
  // 旧记录只保留缺量或首行。共用池只表示受影响，不能由此分配各行的缺量或推断其余行有货。
  const hasEvidence = typeof inventoryComplete === "boolean" && pools.length > 0 && pools.every(pool => pool.lineIds.length > 0);
  const status = (line: Line) => {
    if (!hasEvidence) return "unknown";
    if (line.status === "blocked" && poolsByLine.has(line.lineId)) return "blocked";
    if (line.status === "satisfied" && !poolsByLine.has(line.lineId)) return "satisfied";
    return "unknown";
  };
  const counts = { satisfied: 0, blocked: 0, unknown: 0 };
  for (const row of rows) counts[status(row)]++;
  const badge = (line: Line) => <InventoryStatus status={status(line)} />;
  const reference = (id: string) => {
    const line = byId.get(id);
    return line ? product(line.itemGroupId) + " · " + id : pending;
  };
  const affected = (pool: Pool) => pool.lineIds.length ? pool.lineIds.map(id => <div key={id}>{reference(id)}</div>) : pending;
  const shortage = (pool: Pool) => pool.missingQuantity?.toLocaleString(locale) ?? pending;
  const quantity = (line: Line) => line.quantity.toLocaleString(locale) + " " + (line.unit?.trim() || t("单位待核"));
  const parent = (line: Line) => line.parentLineId ? reference(line.parentLineId) : "—";
  const related = (line: Line) => poolsByLine.get(line.lineId)?.map(product).join(" · ") || (status(line) === "unknown" ? pending : "—");
  const state = hasEvidence ? t(inventoryComplete ? "已查全" : "尚未查全") : pending;
  return <ListSection title={t("最近一次缺件对整单的影响")}>
    <RecordDetailStack>
      {observed ? <RecordFacts items={[
        { key: "at", label: t("缺件观察时间"), value: at(inventoryAt), wide: true },
        { key: "revision", label: t("观察时修订"), value: inventoryRevision },
        { key: "complete", label: t("查货范围"), value: state },
        { key: "satisfied", label: t("库存已满足行数"), value: hasEvidence ? counts.satisfied : pending },
        { key: "blocked", label: t("缺件受阻行数"), value: hasEvidence ? counts.blocked : pending },
        { key: "unknown", label: t("库存待核行数"), value: counts.unknown }
      ]} /> : <p className="muted">{t(inventoryAt !== null || demand.missingAt !== null
        ? "本次排队暂无可核对的缺件观察。" : demand.lastCheckedAt === null ? "尚无观察记录" : "本次排队尚未观察到原清单缺件。")}</p>}
      <p className="muted">{t("逐行状态只反映当时的库存。整单可租性和客户资格须在下单时重新核对。")}</p>
      <Table<Line> rowKey="lineId" dataSource={rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "item", label: t("商品"), value: product(row.itemGroupId), wide: true },
          { key: "quantity", label: t("需求数量"), value: quantity(row) }, { key: "stock", label: t("观察时库存"), value: badge(row) },
          { key: "id", label: t("需求行"), value: row.lineId, wide: true },
          ...(row.parentLineId ? [{ key: "parent", label: t("附件所属行"), value: parent(row), wide: true }] : []),
          { key: "pools", label: t("涉及缺件池"), value: related(row), wide: true }
        ]} /> : undefined} columns={[
          { title: t("需求行"), render: (_, row) => <DataTableText primary={product(row.itemGroupId)} secondary={row.lineId} /> },
          { title: t("需求数量"), render: (_, row) => quantity(row) }, { title: t("观察时库存"), render: (_, row) => badge(row) },
          { title: t("附件所属行"), render: (_, row) => parent(row) }, { title: t("涉及缺件池"), render: (_, row) => related(row) }
        ]} />
      {pools.length > 0 && <ListSection title={t("同次观察的缺件池")}>
        <p className="muted">{t("预计恢复依据仅反映当时各池的限制。实际恢复以首次观察到原清单可满足的时间为准。")}</p>
        <Table<Pool> rowKey="itemGroupId" dataSource={pools} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? pool => <RecordFacts items={[
            { key: "pool", label: t("缺件商品"), value: <DataTableText primary={product(pool.itemGroupId)} secondary={pool.itemGroupId} />, wide: true },
            { key: "missing", label: t("整池缺量"), value: shortage(pool) },
            { key: "basis", label: t("预计恢复依据"), value: <PoolRecoveryBasis pool={pool} />, wide: true },
            { key: "recovered", label: t("此后首次原样恢复"), value: recoveryAfter(pool), wide: true },
            { key: "affected", label: t("涉及需求行"), value: affected(pool), wide: true }
          ]} /> : undefined} columns={[
            { title: t("缺件商品"), render: (_, pool) => <DataTableText primary={product(pool.itemGroupId)} secondary={pool.itemGroupId} /> },
            { title: t("整池缺量"), render: (_, pool) => shortage(pool) },
            { title: t("预计恢复依据"), render: (_, pool) => <PoolRecoveryBasis pool={pool} /> },
            { title: t("此后首次原样恢复"), render: (_, pool) => recoveryAfter(pool) },
            { title: t("涉及需求行"), render: (_, pool) => affected(pool) }
          ]} />
      </ListSection>}
    </RecordDetailStack>
  </ListSection>;
}
