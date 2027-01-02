/** 员工经营页签只发起明确的读取。旧身份、地点、筛选和报表版本失效后立即撤去原详情。 */
import type { AssetPeriodView, AssetTimeReport, AssetUtilizationView } from "@rental-os/rental-core/clients/staff";
import { assetPeriod, assetTimeReport, assetTimeReportDetail } from "../../api/assets";
import { listItemGroups } from "../../api/context";
import { cachedContext, currentLocation } from "../../core/context";
import { describeError } from "../../core/errors";
import { buildUrl, navigate, ROUTES } from "../../core/ui";
import { can } from "../../core/session";
import { assetPageScopeKey, canReadExitCash, canViewExits, exitUuid } from "./exit-operation";
import { accountingTime, basisLabels, canReadPeriod, canReadTime, periodSnapshot, presentPeriod, presentTime, timeIssues, timeKinds, type PeriodBasis } from "./accounting-record";

type Kind = "asset" | "lot" | "stock";
export type AccountingNavigation = { scope: string; mode: "period" | "history"; kind: Kind; target: string;
  month: string; fromMonth: string; throughMonth: string; basis: PeriodBasis; modelId: string; placeId: string };
type State = { scope: string; period?: AssetPeriodView; report?: AssetTimeReport; detail?: AssetUtilizationView };
const state = new WeakMap<object, State>();
const initial = () => ({ busy: false, error: "", period: null as ReturnType<typeof presentPeriod> | null,
  groups: [] as Array<{ id: string; label: string; text: string; status: string; rate: string; rented: string; registered: string; idle: string; covered: string; exact: string }>,
  rows: [] as Array<{ id: string; index: number; label: string; text: string; status: string; rate: string; rented: string; registered: string; idle: string; covered: string; exact: string; canPeriod: boolean }>,
  reportText: "", page: 1, pages: 0, detailText: "", detailRows: [] as Array<{ id: string; text: string }>, detailPage: 1, detailPages: 0 });

Component({
  options: { addGlobalClass: true },
  properties: { assetId: { type: String, value: "" }, itemGroupId: { type: String, value: "" }, resume: { type: Object, value: null } },
  data: { ...initial(), mode: "period", kind: "asset" as Kind, kindIndex: 0, kinds: ["单件", "经营批次", "数量池"],
    basis: "current" as PeriodBasis, bases: Object.values(basisLabels), basisIndex: 0,
    target: "", month: "", fromMonth: "", throughMonth: "", modelIndex: 0, models: [{ id: "", name: "选择型号" }],
    placeIndex: 0, places: [{ id: "", name: "全部受权地点" }], canPeriod: false, canHistory: false, canExit: false,
    detailMode: "slices", detailModes: ["区间切片", "待核依据", "原始来源"], detailModeIndex: 0 },
  lifetimes: {
    attached() {
      const scope = assetPageScopeKey();
      if (!scope) return;
      state.set(this, { scope });
      const canPeriod = this.properties.assetId ? canReadPeriod("asset") : canReadPeriod("asset") || canReadPeriod("lot");
      const canHistory = this.properties.assetId ? canReadTime("asset") : canReadTime();
      const kind = this.properties.assetId || canReadPeriod("asset") || !canPeriod && canReadTime("asset") ? "asset"
        : canReadPeriod("lot") || canReadTime("lot") ? "lot" : "stock";
      this.setData({ canPeriod, canHistory, mode: canPeriod ? "period" : "history", kind, kindIndex: ["asset", "lot", "stock"].indexOf(kind), target: this.properties.assetId,
        kinds: canPeriod ? ["单件", "经营批次"] : ["单件", "经营批次", "数量池"],
        places: [{ id: "", name: "全部受权地点" }, ...(cachedContext()?.locations ?? []).map(row => ({ id: row.id, name: row.name }))] });
      const previous = this.properties.resume as AccountingNavigation | null;
      const resume = previous?.scope === scope && (previous.mode === "period" ? previous.kind !== "stock" && canReadPeriod(previous.kind) : canReadTime(previous.kind))
        && (!this.properties.assetId || previous.kind === "asset" && previous.target === this.properties.assetId) ? previous : undefined;
      if (resume) this.setData({ mode: resume.mode, kind: resume.kind, kindIndex: ["asset", "lot", "stock"].indexOf(resume.kind),
        kinds: resume.mode === "period" ? ["单件", "经营批次"] : ["单件", "经营批次", "数量池"],
        target: resume.target, month: resume.month, fromMonth: resume.fromMonth, throughMonth: resume.throughMonth,
        basis: resume.basis, basisIndex: ["current", "closed", "adjusted"].indexOf(resume.basis) });
      // 同一范围返回时恢复本人已选地点，空值保留“全部受权地点”。
      const placeId = resume?.placeId ?? currentLocation()?.id ?? "";
      this.setData({ placeIndex: Math.max(0, this.data.places.findIndex(row => row.id === placeId)) });
      void listItemGroups().then(rows => {
        if (!this.current()) return;
        const models = [{ id: "", name: "选择型号" }, ...rows.map(row => ({ id: row.id, name: row.name + " · " + (row.code?.trim() || row.id) }))];
        this.setData({ models, modelIndex: Math.max(0, models.findIndex(row => row.id === (resume?.modelId ?? this.properties.itemGroupId))) });
      }).catch(error => { if (this.current()) this.setData({ error: describeError(error).message }); });
    },
    detached() { state.delete(this); }
  },
  methods: {
    getNavigation(): AccountingNavigation | undefined {
      const own = state.get(this);
      if (!own || !this.current()) return;
      return { scope: own.scope, mode: this.data.mode === "period" ? "period" : "history", kind: this.data.kind, target: this.data.target,
        month: this.data.month, fromMonth: this.data.fromMonth, throughMonth: this.data.throughMonth, basis: this.data.basis,
        modelId: this.data.models[this.data.modelIndex]?.id ?? "", placeId: this.data.places[this.data.placeIndex]?.id ?? "" };
    },
    current() {
      const own = state.get(this);
      return !!own && own.scope === assetPageScopeKey() && (this.data.mode === "period"
        ? this.data.kind !== "stock" && canReadPeriod(this.data.kind) : canReadTime(this.data.kind));
    },
    withdraw() { state.delete(this); this.setData(initial()); },
    clear() {
      const own = state.get(this);
      if (own) state.set(this, { scope: own.scope });
      this.setData(initial());
    },
    onMode(event: WechatMiniprogram.TouchEvent) {
      const mode = event.currentTarget.dataset.mode;
      if (this.data.busy || mode === this.data.mode || !["period", "history"].includes(mode)
        || mode === "period" && !this.data.canPeriod || mode === "history" && !this.data.canHistory) return;
      const own = state.get(this);
      if (!own || own.scope !== assetPageScopeKey()) return this.withdraw();
      const kinds = this.properties.assetId ? ["asset"] as const : ["asset", "lot", "stock"] as const;
      const available = kinds.filter(kind => mode === "period" ? kind !== "stock" && canReadPeriod(kind) : canReadTime(kind));
      const kind = available.find(kind => kind === this.data.kind) ?? available[0];
      if (!kind) {
        this.clear(); this.setData({ error: "当前权限无法读取所选页签，请重新核对经营读取范围。" });
        return;
      }
      // 月账和历史时间分别核权，异类原编号不能随页签切换带入另一个对象读口。
      const target = kind === this.data.kind ? this.data.target : kind === "asset" ? this.properties.assetId : "";
      this.clear();
      this.setData({ mode, kind, target, kindIndex: ["asset", "lot", "stock"].indexOf(kind),
        kinds: mode === "period" ? ["单件", "经营批次"] : ["单件", "经营批次", "数量池"] });
    },
    onKind(event: WechatMiniprogram.PickerChange) {
      if (this.data.busy) return;
      const index = Number(event.detail.value), kind = (["asset", "lot", "stock"] as const)[index];
      if (!kind || this.data.mode === "period" && kind === "stock" || this.properties.assetId && kind !== "asset") return;
      const readable = this.data.mode === "period" ? kind !== "stock" && canReadPeriod(kind) : canReadTime(kind);
      if (!readable) {
        this.clear(); this.setData({ error: "当前权限无法读取所选粒度，请核对原对象和经营读取权限。" });
        return;
      }
      this.clear(); this.setData({ kind, kindIndex: index, target: kind === "asset" ? this.properties.assetId : "" });
    },
    onFilter(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
      if (this.data.busy) return;
      const field = String(event.currentTarget.dataset.field), value = String(event.detail.value);
      if (!["target", "month", "fromMonth", "throughMonth", "modelIndex", "placeIndex"].includes(field)) return;
      if (field === "target" && this.properties.assetId) return;
      const index = Number(value);
      if (field === "modelIndex" && (!Number.isSafeInteger(index) || !this.data.models[index])
        || field === "placeIndex" && (!Number.isSafeInteger(index) || !this.data.places[index])) return;
      this.clear();
      this.setData({ [field]: ["modelIndex", "placeIndex"].includes(field) ? Number(value) : value.trim() });
    },
    onBasis(event: WechatMiniprogram.PickerChange) {
      if (!this.current() || this.data.busy) return;
      const index = Number(event.detail.value), basis = (["current", "closed", "adjusted"] as const)[index], own = state.get(this);
      if (!basis) return;
      this.setData({ basis, basisIndex: index, period: own?.period ? presentPeriod(own.period, basis) : null });
    },
    onPeriodPage(event: WechatMiniprogram.TouchEvent) {
      const view = state.get(this)?.period, period = this.data.period, section = String(event.currentTarget.dataset.section), page = Number(event.currentTarget.dataset.page);
      if (!view || !period || this.data.busy || !this.current() || !Number.isSafeInteger(page) || page < 1) return;
      const pages = { entries: period.entryPage, costs: period.costPage, payments: period.paymentPage, handovers: period.handoverPage,
        policies: period.depreciation?.policyPage ?? 1, schedule: period.depreciation?.schedulePage ?? 1 };
      if (section === "entries" && page <= period.entryPages) pages.entries = page;
      else if (section === "costs" && page <= period.costPages) pages.costs = page;
      else if (section === "payments" && page <= period.paymentPages) pages.payments = page;
      else if (section === "handovers" && page <= period.handoverPages) pages.handovers = page;
      else if (section === "policies" && period.depreciation && page <= period.depreciation.policyPages) pages.policies = page;
      else if (section === "schedule" && period.depreciation && page <= period.depreciation.schedulePages) pages.schedule = page;
      else return;
      this.setData({ period: presentPeriod(view, this.data.basis, pages) });
    },
    fail(error: unknown, expected: State) {
      if (state.get(this) !== expected) return;
      if (!this.current()) return this.withdraw();
      this.clear();
      this.setData({ error: describeError(error).message + "。请按当前范围重新查询。" });
    },
    async onRun() {
      if (this.data.busy || !this.current()) return;
      this.clear();
      const own = state.get(this)!;
      this.setData({ busy: true });
      try {
        const { kind } = this.data;
        if (this.data.mode === "period") {
          if (kind === "stock" || !/^[A-Za-z0-9_.:-]{1,191}$/.test(this.data.target) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(this.data.month))
            throw new Error("请选择经营对象原编号和月份");
          const view = await assetPeriod({ kind, id: this.data.target }, this.data.month);
          if (state.get(this) !== own || !this.current()) return;
          if (currentLocation()?.id && view.locationId !== currentLocation()?.id) throw new Error("原经营对象已不在当前地点");
          own.period = view;
          this.setData({ period: presentPeriod(view, this.data.basis), canExit: canViewExits(kind) });
        } else {
          const itemGroupId = this.data.models[this.data.modelIndex]?.id, locationId = this.data.places[this.data.placeIndex]?.id;
          const { fromMonth, throughMonth } = this.data;
          if (!itemGroupId || !/^\d{4}-(0[1-9]|1[0-2])$/.test(fromMonth) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(throughMonth))
            throw new Error("请选择型号及起止月份");
          const months = (Number(throughMonth.slice(0, 4)) - Number(fromMonth.slice(0, 4))) * 12 + Number(throughMonth.slice(5)) - Number(fromMonth.slice(5)) + 1;
          if (months < 1 || months > 60) throw new Error("月份须包含首尾且一次最多六十个月");
          if (kind === "stock" && !locationId) throw new Error("数量池必须指定原地点");
          if (currentLocation()?.id && locationId !== currentLocation()?.id) throw new Error("请在当前地点内查询");
          const report = await assetTimeReport({ kind, itemGroupId, ...(locationId && { locationId }), fromMonth, throughMonth, page: 1, pageSize: 20 });
          if (state.get(this) !== own || !this.current()) return;
          own.report = report; this.renderReport(report);
        }
      } catch (error) { this.fail(error, own); }
      finally { if (state.get(this) === own && this.current()) this.setData({ busy: false }); }
    },
    renderReport(report: AssetTimeReport) {
      const at = (value: string) => accountingTime(value, report.timeZone);
      this.setData({ reportText: [report.filter.fromMonth + " 至 " + report.filter.throughMonth, report.timeZone,
        "截至 " + at(report.observedAt), "明细共 " + report.total + " 个对象月"].join(" · "),
        page: report.page, pages: Math.ceil(report.total / report.pageSize), detailText: "", detailRows: [],
        groups: report.groups.map((row, index) => ({ id: String(index), label: (row.month ?? "整段汇总") + " · " + row.unit,
          text: "对象 " + row.targets + " · 待核对象月 " + row.incomplete + " · " + row.issues.map(code => timeIssues[code] ?? code).join("、"), ...presentTime(row) })),
        rows: report.rows.map((row, index) => ({ id: String(index), index: index + 1, label: row.label + " · " + row.month,
          canPeriod: row.target.kind !== "stock" && canReadPeriod(row.target.kind),
          text: at(row.startAt) + " 至 " + at(row.endAt) + "（含起不含止） · " + row.issues.map(code => timeIssues[code] ?? code).join("、"), ...presentTime(row) })) });
    },
    async onPage(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), report = own?.report, page = Number(event.currentTarget.dataset.page);
      if (!own || !report || this.data.busy || !this.current() || !Number.isSafeInteger(page) || page < 1 || page > this.data.pages) return;
      delete own.detail;
      this.setData({ busy: true, detailText: "", detailRows: [], rows: [], groups: [] });
      try {
        const result = await assetTimeReport({ ...report.filter, page, pageSize: report.pageSize, observedAt: report.observedAt, previewToken: report.previewToken });
        if (state.get(this) !== own || !this.current()) return;
        if (result.total !== report.total || result.timeZone !== report.timeZone || result.startAt !== report.startAt || result.endAt !== report.endAt)
          throw new Error("历史报表的范围或来源已变化");
        own.report = result; this.renderReport(result);
      } catch (error) { this.fail(error, own); }
      finally { if (state.get(this) === own && this.current()) this.setData({ busy: false }); }
    },
    async onDetail(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), report = own?.report, row = Number(event.currentTarget.dataset.row);
      if (!own || !report || this.data.busy || !this.current()) return;
      delete own.detail;
      this.setData({ busy: true, detailText: "", detailRows: [] });
      try {
        const detail = await assetTimeReportDetail(report, row);
        if (state.get(this) !== own || !this.current() || own.report !== report) return;
        own.detail = detail; this.renderDetail();
      } catch (error) { this.fail(error, own); }
      finally { if (state.get(this) === own && this.current()) this.setData({ busy: false }); }
    },
    async onRowPeriod(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), index = Number(event.currentTarget.dataset.row), row = own?.report?.rows[index - 1];
      if (!row || this.data.busy || !this.current() || row.target.kind === "stock" || !canReadPeriod(row.target.kind)) return;
      const target = row.target.kind === "asset" ? row.target.assetId : row.target.lotId;
      if (this.properties.assetId && target !== this.properties.assetId) {
        // 型号汇总可以含其他获权单件。经原入口重读，当前原单件的表单和快照仍供返回核对。
        navigate(buildUrl(ROUTES.assetLedger, { tab: "accounting", targetKind: row.target.kind, targetId: target,
          month: row.month, itemGroupId: own!.report!.filter.itemGroupId }));
        return;
      }
      this.setData({ mode: "period", kind: row.target.kind, kindIndex: row.target.kind === "asset" ? 0 : 1,
        kinds: ["单件", "经营批次"], target, month: row.month, basis: "current", basisIndex: 0 });
      await this.onRun();
    },
    renderDetail(page = 1) {
      const detail = state.get(this)?.detail;
      if (!detail || !this.current()) return;
      const at = (value: string) => accountingTime(value, detail.timeZone);
      const rows = this.data.detailMode === "gaps" ? detail.gaps.map(row => [timeIssues[row.reason] ?? row.reason, at(row.startAt) + " 至 " + at(row.endAt), row.sourceId].filter(Boolean).join(" · "))
        : this.data.detailMode === "sources" ? detail.sources.map(row => [timeKinds[row.kind] ?? row.kind, "数量 " + row.quantity + " " + detail.unit,
          at(row.startAt) + " 至 " + at(row.endAt), "原来源 " + row.sourceId, row.locationId && "地点 " + row.locationId].filter(Boolean).join(" · "))
          : detail.slices.map(row => [at(row.startAt) + " 至 " + at(row.endAt),
            Object.entries(row.quantities).map(([kind, amount]) => (timeKinds[kind] ?? kind) + " " + amount + " " + detail.unit).join(" · "),
            "可证闲置 " + (row.idle == null ? "待核实" : row.idle + " " + detail.unit), row.overlap && "区间重叠",
            ...row.issues.map(code => timeIssues[code] ?? code)].filter(Boolean).join("\n"));
      const facts = presentTime({ ...detail, overlap: detail.slices.some(row => row.overlap) });
      this.setData({ detailText: ["同一已核快照区间", at(detail.window.startAt) + " 至 " + at(detail.window.endAt), detail.timeZone,
        "截至 " + at(detail.window.asOf), facts.status + " · 在册利用率 " + facts.rate, "实际出租数量时长 " + facts.rented,
        "历史覆盖 " + facts.covered, "可证闲置 " + facts.idle, facts.exact].join("\n"), detailPage: page, detailPages: Math.ceil(rows.length / 20),
        detailRows: rows.slice((page - 1) * 20, page * 20).map((text, index) => ({ id: String((page - 1) * 20 + index), text })) });
    },
    onDetailMode(event: WechatMiniprogram.PickerChange) {
      if (this.data.busy) return;
      const index = Number(event.detail.value), mode = ["slices", "gaps", "sources"][index];
      if (!mode) return;
      this.setData({ detailModeIndex: index, detailMode: mode }); this.renderDetail();
    },
    onDetailPage(event: WechatMiniprogram.TouchEvent) {
      const page = Number(event.currentTarget.dataset.page);
      if (this.data.busy || !Number.isSafeInteger(page) || page < 1 || page > this.data.detailPages) return;
      this.renderDetail(page);
    },
    onOrder(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), index = Number(event.currentTarget.dataset.index), view = own?.period;
      const entry = view && periodSnapshot(view, this.data.basis)?.entries[index];
      if (!entry || !this.current() || entry.source !== "order" || !can("rental-os:order:view")) return;
      navigate(buildUrl(ROUTES.order, { id: entry.sourceId }));
    },
    onCoverageMonth() {
      const view = state.get(this)?.period, date = view?.payback?.firstCoveredAt;
      if (!view || !date || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date)
        || this.data.busy || !this.current() || !canReadPeriod(view.target.kind)) return;
      // 经原入口另读该月，返回时由父页保留原对象、月份及读取口径。
      navigate(buildUrl(ROUTES.assetLedger, { tab: "accounting", targetKind: view.target.kind, targetId: view.target.id,
        month: date.slice(0, 7), itemGroupId: view.itemGroupId }));
    },
    onEntryExit(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), view = own?.period, index = Number(event.currentTarget.dataset.index);
      const snapshot = view && periodSnapshot(view, this.data.basis), entry = snapshot?.entries[index];
      if (!own || !view || !snapshot || !entry || this.data.busy || !this.current() || entry.source !== "disposal"
        || !canViewExits(view.target.kind) || !canReadExitCash() || !exitUuid.test(entry.sourceId) || !exitUuid.test(entry.key)
        || !Number.isFinite(Date.parse(snapshot.observedAt))) return;
      this.triggerEvent("exit", { scope: own.scope, id: entry.sourceId, cashEntry: entry.key, asOf: snapshot.observedAt,
        kind: view.target.kind, targetId: view.target.id });
    },
    onExit(event: WechatMiniprogram.TouchEvent) {
      const own = state.get(this), view = own?.period, index = Number(event.currentTarget.dataset.index), row = view?.handovers?.[index];
      if (!row || !view || !this.current() || !canViewExits(view.target.kind)) return;
      this.triggerEvent("exit", { scope: own!.scope, id: row.exitId, asOf: view.observedAt, kind: view.target.kind, targetId: view.target.id });
    }
  }
});
