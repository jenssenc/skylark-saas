/**
 * 固定组合批量历史利用率适配：复用同事务 GET /rental/v1/fixed-compositions/:id/utilization 接口，
 * 统一观察时间、营业时区、成员版本与权限范围，绝不逐成员分拆查询或平均推算整套可用率。
 * 保留维修/管控区间并集、>100% 原始异常比值与数量批次重叠不确定性。
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  ActionButton,
  Alert,
  DataTableStatus,
  DataTableText,
  RecordDetailStack,
  RecordFacts,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  analyzeCompositionIntervalEfficiency,
  diagnoseCompositionBottlenecks,
  type AssetUtilizationView,
  type CompositionAccountingView,
  type CompositionBottleneckFinding,
  type CompositionIntervalEfficiency,
  type CompositionMemberEfficiency,
  type CompositionUtilizationView,
} from "@rental-os/rental-core";
import type { RentalCatalogPageContext } from "./page-context";
import {
  canReadUtilization,
  useUtilizationDuration,
  UtilizationDetails,
  utilizationIssues,
  utilizationRate,
  utilizationStates,
} from "./UtilizationPanel";

export type BatchMemberUtilizationState =
  | { status: "forbidden" }
  | { status: "not_started" }
  | { status: "outside_interval" }
  | { status: "loading" }
  | { status: "error"; error: unknown; retry: () => Promise<unknown> }
  | { status: "blocked"; reason: "partial_quantity" | "source_changed"; efficiency?: CompositionMemberEfficiency }
  | {
      status: "ready";
      data: AssetUtilizationView;
      efficiency?: CompositionMemberEfficiency;
      retry: () => Promise<unknown>;
    };

export interface CompositionBatchUtilizationResult {
  allowed: boolean;
  status: "forbidden" | "not_started" | "loading" | "error" | "ready";
  error?: unknown;
  retry: () => Promise<unknown>;
  raw?: CompositionUtilizationView;
  interval: CompositionUtilizationView["intervals"][number] | null;
  efficiency: CompositionIntervalEfficiency | null;
  findings: CompositionBottleneckFinding[];
  byMember: Map<string, BatchMemberUtilizationState>;
}

const STATUS_TONE: Record<AssetUtilizationView["status"], DataTableStatusTone> = {
  complete: "success",
  partial: "warning",
  missing: "neutral",
  conflict: "error",
  not_applicable: "neutral",
};

function clippedMonthWindow(view: CompositionAccountingView | undefined): { startAt: string; endAt: string } | null {
  if (!view) return null;
  const start = Date.parse(view.startAt);
  const end = Math.min(Date.parse(view.endAt), Date.parse(view.observedAt));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return null;
  return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() };
}

export function useCompositionBatchUtilization(
  context: RentalCatalogPageContext,
  view: CompositionAccountingView | undefined,
  enabled: boolean,
): CompositionBatchUtilizationResult {
  const host = useCorePageHost();
  const { t } = useLocale();
  const canRead = () => Boolean(context.scopeKey && context.currentScopeKey() === context.scopeKey && canReadUtilization(host));
  const allowed = canRead();
  const windowRange = clippedMonthWindow(view);

  const query = useQuery({
    queryKey: [
      "rental-core",
      "composition-utilization-batch",
      context.scopeKey,
      view?.id,
      view?.headRevision,
      view?.revision,
      view?.month,
      windowRange?.startAt,
      windowRange?.endAt,
    ],
    enabled: Boolean(enabled && allowed && view && windowRange),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!canRead() || !view || !windowRange) throw new Error(t("利用率读取受限"));
      const result = await context.api.compositionUtilization(view.id, windowRange, { signal });
      if (
        signal.aborted
        || !canRead()
        || result.compositionId !== view.id
        || result.headRevision !== view.headRevision
        || result.timeZone !== view.timeZone
        || Date.parse(result.window.startAt) !== Date.parse(windowRange.startAt)
        || Date.parse(result.window.endAt) !== Date.parse(windowRange.endAt)
      ) {
        throw new Error(t("经营范围或成员区间已变化，请重新读取"));
      }
      return result;
    },
  });

  const retry = () => query.refetch({ throwOnError: true });
  const raw =
    allowed && enabled && view && windowRange && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle"
      ? query.data
      : undefined;

  return useMemo<CompositionBatchUtilizationResult>(() => {
    const byMember = new Map<string, BatchMemberUtilizationState>();
    const memberMeta = new Map(
      (view?.members ?? []).map(m => [
        `${m.source.kind}:${m.source.id}`,
        { itemGroupId: m.source.itemGroupId, locationId: m.source.locationId },
      ]),
    );

    if (!allowed) {
      for (const m of view?.members ?? []) byMember.set(`${m.source.kind}:${m.source.id}`, { status: "forbidden" });
      return {
        allowed: false,
        status: "forbidden",
        retry,
        interval: null,
        efficiency: null,
        findings: view ? diagnoseCompositionBottlenecks(view, null, null) : [],
        byMember,
      };
    }

    if (view && !windowRange) {
      for (const m of view.members) byMember.set(`${m.source.kind}:${m.source.id}`, { status: "not_started" });
      return {
        allowed: true,
        status: "not_started",
        retry,
        interval: null,
        efficiency: null,
        findings: diagnoseCompositionBottlenecks(view, null, null),
        byMember,
      };
    }

    if (query.isError) {
      for (const m of view?.members ?? []) byMember.set(`${m.source.kind}:${m.source.id}`, { status: "error", error: query.error, retry });
      return {
        allowed: true,
        status: "error",
        error: query.error,
        retry,
        interval: null,
        efficiency: null,
        findings: view ? diagnoseCompositionBottlenecks(view, null, null) : [],
        byMember,
      };
    }

    if (!raw || !view) {
      for (const m of view?.members ?? []) byMember.set(`${m.source.kind}:${m.source.id}`, { status: "loading" });
      return {
        allowed: true,
        status: "loading",
        retry,
        interval: null,
        efficiency: null,
        findings: view ? diagnoseCompositionBottlenecks(view, null, null) : [],
        byMember,
      };
    }

    const interval = raw.intervals.find(item => item.revision === view.revision) ?? null;
    const efficiency = interval ? analyzeCompositionIntervalEfficiency(interval, memberMeta) : null;
    const effByKey = new Map((efficiency?.members ?? []).map(item => [`${item.kind}:${item.id}`, item]));
    const intervalMemberByKey = new Map((interval?.members ?? []).map(item => [`${item.kind}:${item.id}`, item]));

    for (const member of view.members) {
      const key = `${member.source.kind}:${member.source.id}`;
      const matched = intervalMemberByKey.get(key);
      const eff = effByKey.get(key);
      if (!interval || !matched) {
        byMember.set(key, { status: "outside_interval" });
      } else if (matched.gap) {
        byMember.set(key, { status: "blocked", reason: matched.gap, efficiency: eff });
      } else if (matched.result) {
        byMember.set(key, {
          status: "ready",
          data: { ...matched.result, timeZone: raw.timeZone },
          efficiency: eff,
          retry,
        });
      } else {
        byMember.set(key, { status: "outside_interval" });
      }
    }

    return {
      allowed: true,
      status: "ready",
      retry,
      raw,
      interval,
      efficiency,
      findings: diagnoseCompositionBottlenecks(view, efficiency, interval),
      byMember,
    };
  }, [allowed, query.error, query.isError, raw, view, windowRange]);
}

function blockedLabel(reason: "partial_quantity" | "source_changed") {
  return reason === "partial_quantity" ? "部分数量入组，不拆算批次利用率" : "成员来源已变化，利用率待核";
}

export function CompositionMemberUtilizationCell({ state }: { state?: BatchMemberUtilizationState }) {
  const { t } = useLocale();
  const duration = useUtilizationDuration();
  if (!state || state.status === "forbidden") {
    return <DataTableText primary={t("利用率读取受限")} secondary={t("需资产、订单与收益查看权限")} />;
  }
  if (state.status === "not_started") {
    return <DataTableStatus tone="neutral">{t("成员区间尚未开始")}</DataTableStatus>;
  }
  if (state.status === "outside_interval") {
    return <DataTableStatus tone="neutral">{t("本月不在成员有效期内")}</DataTableStatus>;
  }
  if (state.status === "blocked") {
    return <DataTableStatus tone="warning">{t(blockedLabel(state.reason))}</DataTableStatus>;
  }
  if (state.status === "loading") {
    return <DataTableText primary={t("正在核对原覆盖")} />;
  }
  if (state.status === "error") {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <DataTableStatus tone="error">{t("利用率读取失败")}</DataTableStatus>
        <ActionButton variant="secondary" label={t("重试")} onAction={state.retry} />
      </div>
    );
  }
  const { data, efficiency } = state;
  const rate = utilizationRate(data);
  const rented = duration(data.quantityMillis.rented);
  const idle = duration(data.quantityMillis.idle);
  const maint = duration(data.quantityMillis.maintenance);
  const control = duration(data.quantityMillis.control);
  const hasMaint = data.quantityMillis.maintenance !== "0";
  const hasControl = data.quantityMillis.control !== "0";
  const soleBlock = efficiency && efficiency.soleBlockingMillis !== "0" ? duration(efficiency.soleBlockingMillis) : null;
  const coIdleBlock = efficiency && efficiency.blockedWhileOthersIdleMillis !== "0" ? duration(efficiency.blockedWhileOthersIdleMillis) : null;
  const summaryParts = [
    `${t("出租")} ${rented}`,
    `${t("可证闲置")} ${idle}`,
    ...(hasMaint ? [`${t("养护")} ${maint}`] : []),
    ...(hasControl ? [`${t("管控")} ${control}`] : []),
  ];
  const secondaryParts = [
    ...(efficiency?.overCapacityAnomaly && efficiency.rawPercent != null
      ? [t("原始比值超限 {raw}%", { raw: efficiency.rawPercent })]
      : []),
    ...(soleBlock ? [`${t("唯一阻断成套")} ${soleBlock}`] : coIdleBlock ? [`${t("阻断且他件闲置")} ${coIdleBlock}`] : []),
    ...(efficiency?.hasOverlappingBlockers
      ? [
          efficiency.maintenanceOrControlUnionMillis != null
            ? `${t("养护管控并集")} ${duration(efficiency.maintenanceOrControlUnionMillis)}`
            : t("养护与管控存在重叠，批次重合份额待核"),
        ]
      : []),
    ...[...new Set(data.gaps.map(g => t(utilizationIssues[g.reason])))].slice(0, 2),
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <DataTableStatus tone={efficiency?.overCapacityAnomaly ? "error" : STATUS_TONE[data.status]}>
          {t(utilizationStates[data.status])}{rate ? ` · ${rate}` : ""}
        </DataTableStatus>
      </div>
      <DataTableText primary={summaryParts.join(" · ")} secondary={secondaryParts.join(" · ") || undefined} />
    </div>
  );
}

export function CompositionMemberUtilizationDetail({
  state,
  canRead,
}: {
  state?: BatchMemberUtilizationState;
  canRead: () => boolean;
}) {
  const { t, locale } = useLocale();
  const duration = useUtilizationDuration();
  const sep = locale === "en-US" ? ", " : "、";
  if (!state || state.status === "forbidden" || !canRead()) {
    return (
      <Alert
        type="info"
        showIcon
        title={t("利用率读取受限")}
        description={t("核对成员历史覆盖与闲置/养护时长需要当前资产、订单及资产收益读取权限。")}
      />
    );
  }
  if (state.status === "not_started") {
    return <Alert type="info" showIcon title={t("成员区间尚未开始")} description={t("所选营业月晚于当前观察时点，暂无已发生的覆盖记录。")} />;
  }
  if (state.status === "outside_interval") {
    return <Alert type="info" showIcon title={t("本月不在成员有效期内")} description={t("所选版本成员在查询月份内无有效半开交集。")} />;
  }
  if (state.status === "blocked") {
    return (
      <Alert
        type="warning"
        showIcon
        title={t(blockedLabel(state.reason))}
        description={t("部分批次没有逐件映射时不能按比例拆分出租或闲置时长，请进入原经营批次或同地点库存池核对。")}
      />
    );
  }
  if (state.status === "loading" || state.status === "error") {
    return (
      <QueryState
        loading={state.status === "loading"}
        error={state.status === "error" ? state.error : undefined}
        onRetry={state.status === "error" ? state.retry : undefined}
      >
        <div />
      </QueryState>
    );
  }
  const eff = state.efficiency;
  return (
    <RecordDetailStack>
      <Alert
        type="info"
        showIcon
        title={t("同一受权事务批量读取的成员原始覆盖")}
        description={t("以下时长与切片统一采用本次组合批量查询的观察时点与营业时区，仅代表该成员自身已核事实，不与其他成员合并相加。")}
      />
      {eff?.overCapacityAnomaly && (
        <Alert
          type="error"
          showIcon
          title={t("检测到利用率原始比值异常超过 100%（{raw}%）", { raw: eff.rawPercent ?? 0 })}
          description={t("系统保留原始异常比值与冲突切片，不截断或补零，请核对原订单重叠出租或超量配货记录。")}
        />
      )}
      {eff && (
        <RecordFacts
          items={[
            { key: "blocking", label: t("影响组合完整性总时长"), value: duration(eff.blockingMillis) },
            { key: "soleBlocking", label: t("唯一阻断成套时长"), value: duration(eff.soleBlockingMillis) },
            { key: "coIdle", label: t("伴随他件闲置阻断时长"), value: duration(eff.blockedWhileOthersIdleMillis) },
            {
              key: "idleShare",
              label: t("可证闲置占比"),
              value: eff.idleSharePercent != null ? `${eff.idleSharePercent}%` : t("待核实"),
            },
            {
              key: "maintUnion",
              label: t("养护与管控并集时长"),
              value:
                eff.maintenanceOrControlUnionMillis != null
                  ? duration(eff.maintenanceOrControlUnionMillis)
                  : t("批次存在重叠限制，重合份额待核"),
            },
            {
              key: "maintShare",
              label: t("养护与管控并集占比"),
              value: eff.maintenanceOrControlSharePercent != null ? `${eff.maintenanceOrControlSharePercent}%` : t("待核实"),
            },
            ...(eff.coIdlePartners.length
              ? [
                  {
                    key: "partners",
                    label: t("伴随闲置成员与时长"),
                    value: eff.coIdlePartners.map(p => `${p.label}（${duration(p.coIdleMillis)}）`).join(sep),
                    wide: true,
                  },
                ]
              : []),
          ]}
        />
      )}
      <UtilizationDetails data={state.data} canRead={canRead} />
    </RecordDetailStack>
  );
}
