/** Rental 原权限目录及标准包映射的唯一数据源。页面和清单只消费纯数据，不加载 React、数据库或 Auth。
 * 原角色码保持原值；标准码只投影当前已验证范围，不写角色、不分配 Core、不替代原 HTTP 权限。 */
import type { CoreManifest, CorePageDescriptor } from "@rental-os/core-contracts";
import type { PermissionModule, SystemUserRow } from "@rental-os/platform-contracts";
import { RENTAL_CORE_ID } from "./core-identity";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { ASSET_ACCOUNTING_VIEW, ASSET_ACCOUNTING_EXPORT, ASSET_DEPRECIATION_VIEW, ASSET_PERIOD_WRITES } from "./asset-accounting-period";
import { RENTAL_REVENUE_CONFIRM } from "./order-rent-confirmation";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { LOT_READ_CODES } from "./operating-lots";
import { WAITLIST_ANALYZE, WAITLIST_MANAGE, WAITLIST_NOTIFY, WAITLIST_VIEW } from "./waitlist";
import { CYCLE_BILL, CYCLE_CONTACT, CYCLE_MANAGE, CYCLE_RECONCILE, CYCLE_VIEW } from "./recurring-rental";
import { PREVENTIVE_ARRANGE, PREVENTIVE_EDIT, PREVENTIVE_PUBLISH, PREVENTIVE_VIEW } from "./preventive-maintenance";
import { DISPATCH_EXECUTE, DISPATCH_MANAGE, DISPATCH_RESOURCE, DISPATCH_VIEW } from "./transport-dispatch";
import { CLAIM_MANAGE, CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_DISCLOSE } from "./inspection-claim-materials";
import { INSURANCE_APPLY, INSURANCE_CHANGE, INSURANCE_VIEW } from "./rental-insurance";
import { CLAIM_SUBMIT, CLAIM_VERIFY } from "./insurance-claim";
import { FORECAST_RUN, FORECAST_VIEW, FORECAST_ADVISE, FORECAST_ADOPT } from "./forecast";
import { COMPOSITION_READ_CODES } from "./fixed-compositions";
import { ASSET_TRANSFER_READ_CODES } from "./asset-transfers";
import { ASSET_CONTROL_READ_CODES } from "./asset-controls";
import { ASSET_EXIT_APPROVE, ASSET_EXIT_CASH, ASSET_EXIT_DISPOSE, ASSET_EXIT_MANAGE, ASSET_EXIT_READ_CODES } from "./asset-exit";
import { PARTNER_VIEW, PARTNER_MANAGE, PARTNER_RECEIVE, PARTNER_SETTLE, PARTNER_ACCOUNT, PARTNER_PAY, PARTNER_EXPORT } from "./partner-assets";

const legacyModules: PermissionModule[] = [
    {
      code: "rental-core",
      name: "Rental Core",
      children: [
        { code: "rental-core:catalog:view", name: "通用商品目录查看" },
        { code: WAITLIST_VIEW, name: "缺货候补查看", description: "按当前客户及地点范围查看候补和原记录" },
        { code: WAITLIST_MANAGE, name: "候补受托代办", description: "仅本人授权的地点与客户，不可代同意、报价或下单" },
        { code: WAITLIST_NOTIFY, name: "候补批次通知", description: "另需外部接入权限，逐项核验当前同意、供给与频率" },
        { code: WAITLIST_ANALYZE, name: "候补成交分析", description: "按实际登记与原订单可见范围核对转化" },
        { code: CYCLE_VIEW, name: "周期协议查看", description: "限当前可见客户、地点与原订单，不含资金分配明细" },
        { code: CYCLE_MANAGE, name: "周期协议拟约", description: "按正式报价试算、拟约和撤回草稿，不代客户确认" },
        { code: CYCLE_BILL, name: "周期账单出账", description: "关联原单租金及明确服务期，不重复创建应收" },
        { code: CYCLE_RECONCILE, name: "周期账款核销", description: "按受权的原单收退款流水分配，不发起扣款" },
        { code: CYCLE_CONTACT, name: "周期账单跟进", description: "仅核对已逾期账单和登记人工沟通，不代表通知发送、扣款或核销" },
        { code: "rental-core:catalog:manage", name: "通用商品目录管理" },
        { code: "rental-core:asset:view", name: "通用资产库存查看" },
        { code: "rental-core:asset:manage", name: "通用资产库存管理" },
        { code: ASSET_EXIT_READ_CODES[0], name: "资产退出查看", description: "按原资产或批次范围查看退出、冲突和实物来源" },
        { code: ASSET_EXIT_MANAGE, name: "资产退出申请", description: "登记退出和拟售价格，核对冲突或撤销未处置申请" },
        { code: ASSET_EXIT_APPROVE, name: "资产退出审批", description: "独立复核权属、处分依据、售价和审批期限" },
        { code: ASSET_EXIT_DISPOSE, name: "资产实物处置", description: "同时具有库存管理权限时核实交接并结束对应实物的经营" },
        { code: ASSET_EXIT_CASH, name: "处置款核验", description: "结合原财务权限核验处置实收、撤回和原款退款" },
        { code: PARTNER_VIEW, name: "合作供给查看", description: "当前空间内受权的协议、供给、召回及实物关系" },
        { code: PARTNER_MANAGE, name: "合作协议管理", description: "登记双方确认、期限、召回与终止依据" },
        { code: PARTNER_RECEIVE, name: "合作实物交接", description: "关联原接收、检验与退回签收" },
        { code: PARTNER_SETTLE, name: "合作对账", description: "按原资金和资产权限归集、确认、争议及追加调整" },
        { code: PARTNER_EXPORT, name: "合作对账资料导出", description: "在原合作对账和财务范围内导出指定合作方的已确认结算行" },
        { code: PARTNER_ACCOUNT, name: "合作收款账户核验", description: "核对收款主体、账户引用及尾号的版本" },
        { code: PARTNER_PAY, name: "合作付款凭证核对", description: "按已确认应付和原账户登记真实付款或凭证冲回" },
        { code: "rental-core:asset:acquisition:view", name: "取得凭证查看", description: "受权地点及本人范围的来源方、金额和原接收关联" },
        { code: "rental-core:asset:acquisition:manage", name: "取得凭证录入", description: "草稿、提交核对、取消及原接收关联，不含确认、库存或资金" },
        { code: "rental-core:asset:cost:manage", name: "实收成本登记", description: "按原实收、工单或已执行运输登记成本分类、期间和凭证并提交核对" },
        { code: "rental-core:asset:cost:confirm", name: "实收成本确认", description: "按原来源退回、确认或追加更正成本，运输撤销保留历史和原付款" },
        { code: ASSET_ACCOUNTING_VIEW, name: "资产经营收益查看", description: "在原订单、成本及资金范围内核对经营贡献和现金回本" },
        { code: ASSET_ACCOUNTING_EXPORT, name: "资产经营明细导出" },
        { code: ASSET_DEPRECIATION_VIEW, name: "管理折旧查看" },
        { code: ASSET_PERIOD_WRITES.depreciation, name: "管理折旧政策登记" },
        { code: ASSET_PERIOD_WRITES.policy, name: "资产关期政策管理" },
        { code: ASSET_PERIOD_WRITES.close, name: "资产经营月结" },
        { code: ASSET_PERIOD_WRITES.adjust, name: "已结期间差异调整" },
        { code: ASSET_PERIOD_WRITES.spend, name: "资产支出核验", description: "登记原支出、凭证退回或冲回，不向外付款" },
        { code: RENTAL_REVENUE_VIEW, name: "资产收益查看", description: "按原订单范围读取租金、减免和收益归属依据" },
        { code: RENTAL_REVENUE_CONFIRM, name: "确认资产租金归集", description: "核对原费用和实际区间后冻结逐件分摊" },
        { code: "rental-core:asset:cost:view", name: "资产成本查看", description: "核实原接收、工单和运输费用的凭证、审批及资产份额" },
        { code: "rental-core:asset:acquisition:confirm", name: "取得凭证确认", description: "独立核对、退回和追加更正，不确认成本或付款" },
        { code: "rental-core:asset:profile:view", name: "资产经营档案查看", description: "当前资产范围内读取来源、权属登记及修订依据，不含成本利润" },
        { code: "rental-core:asset:batch:view", name: "经营批次查看", description: "原数量接收份额、谱系与有效区间，不含采购金额及利润" },
        { code: "rental-core:asset:composition:view", name: "固定组合查看", description: "同时受原成员读权约束的组成、修订与有效区间" },
        { code: "rental-core:asset:composition:manage", name: "固定组合登记与变更", description: "显式成员登记、重组和结束，不修改库存或重复归集金额" },
        { code: "rental-core:asset:batch:manage", name: "经营批次登记与拆并", description: "有依据的接收份额及守恒拆并，不修改库存或确认成本" },
        { code: "rental-core:asset:profile:manage", name: "资产经营档案修订", description: "追加来源与权属登记修订，不授予库存、出租、处置或资金权限" },
        { code: "rental-core:asset:transfer:dispatch", name: "车辆调出", description: "按原资产范围及两端地点授权登记在途，不取消订单或改配" },
        { code: "rental-core:asset:transfer:receive", name: "车辆调拨签收", description: "确认到达冻结目的地或已返源，保留其他限制" },
        { code: "rental-core:asset:control:manage", name: "人工管控处理", description: "新建、延期、取消与解除人工管控，保留原工单验收前置" },
        { code: "rental-core:asset:control:configure", name: "人工管控类型配置" },
        { code: "rental-core:asset:control:emergency", name: "紧急停租", description: "明确确认后记录不可用事实与待处理订单冲突，不自动取消、退款或调车" },
        { code: "rental-core:maintenance:view", name: "养护工单查看", description: "查看归还处置和养护工单" },
        { code: PREVENTIVE_VIEW, name: "预防养护查看", description: "按资产、原工单及地点范围核对计划、周期和到期依据" },
        { code: PREVENTIVE_EDIT, name: "养护计划编辑", description: "试算与保存养护草稿" },
        { code: PREVENTIVE_PUBLISH, name: "养护计划发布", description: "核定原基线并启用或停用计划" },
        { code: PREVENTIVE_ARRANGE, name: "养护到期安排", description: "核对到期项目，原工单和管控分别核权" },
        { code: "rental-core:maintenance:manage", name: "养护工单处理", description: "创建、派工、开始和提交养护工单" },
        { code: "rental-core:maintenance:review", name: "养护工单验收", description: "审核养护结果并恢复库存可用状态" },
        { code: "rental-core:capability:view", name: "经营空间能力查看" },
        { code: "rental-core:capability:manage", name: "经营空间能力治理" },
        // CAM-01A：确认能力给出的风险提示（如需转接环的器材组合）才能带风险下单。
        // 与 :manage 分开：治理能力启停是配置动作，带风险下单是一次经营决策，
        // 两者的授权对象通常不同（店长可确认风险，但不一定负责能力启停）。
        { code: "rental-core:capability:override", name: "能力风险例外确认" }
      ]
    },
    {
      code: "rental-os",
      name: "租赁业务",
      children: [
        { code: "rental-os:rules:manage", name: "业务规则配置" },
        { code: "rental-os:category:adopt", name: "经营空间品类版本采用" },
        // RULE-01A：发布与编辑分权（需求 4.6.14）。发布改变对外生效条款，
        // 与「改草稿」是两个责任；共用一个码会让任何能编辑的人直接对客户生效。
        { code: "rental-os:rules:publish", name: "业务规则发布", description: "发布或安排规则版本生效、作废已发布或待生效版本" },
        { code: "rental-os:order:view", name: "订单查看", description: "查看租赁订单列表和详情" },
        { code: "rental-os:order:operate", name: "订单操作", description: "新建租赁订单、领取检查和归还检查" },
        { code: "rental-os:order:reassign", name: "资源解锁与改配", description: "解锁、释放及更换订单锁定资源，必须填写原因" },
        { code: "rental-os:order:settle", name: "订单结算", description: "确认费用、补缴、退款或月结入账" },
        { code: "rental-os:order:offline-payment", name: "线下收款登记", description: "登记待确认的线下收款；不含确认到账、退款或资金结算" },
        // ORDER-CLOSE-02：裁定「该收/该退多少」与实际动钱拆成两个权限。此前四类审核
        // 都认 order:settle，而资金事件也认它，一个权限同时授予定金额和收退款。
        { code: "rental-os:order:fee-review", name: "费用裁定", description: "裁定逾期人工核价、提前归还退款、续租负差额与检查异常的金额；不含实际收退款" },
        { code: "rental-os:order:create", name: "按钮-新建订单", description: "显示并执行新建租赁订单入口" },
        { code: "rental-os:order:pickup", name: "按钮-领取交付", description: "执行领取交付和确认开始履约" },
        { code: "rental-os:order:return", name: "按钮-归还验收", description: "执行归还验收和提交结算" },
        { code: "rental-os:order:extend", name: "按钮-延长租期", description: "执行延长租期和逾期补办续租" },
        { code: "rental-os:order:cancel", name: "按钮-取消/爽约", description: "执行取消订单和标记爽约" },
        { code: "rental-os:order:close", name: "按钮-关闭/拒绝履约", description: "执行关闭订单和拒绝履约" },
        { code: "rental-os:order:fee-manage", name: "按钮-费用处理", description: "登记订单费用、收款、退款和减免" },
        { code: DISPATCH_VIEW, name: "配送与回收调度查看", description: "核对当前地点内已获权订单、承运与调拨原件" },
        { code: DISPATCH_RESOURCE, name: "人员与运力核定", description: "按获权地点核定人员资质、班次和运输能力" },
        { code: DISPATCH_MANAGE, name: "调度管理" },
        { code: CLAIM_VIEW, name: "争议查看", description: "在原订单查看范围内核对案件、原责任与回应" },
        { code: INSURANCE_VIEW, name: "真实保险查看", description: "在原单范围内读取产品、冻结条款、原保单和本人操作收据" },
        { code: INSURANCE_APPLY, name: "真实保险投保", description: "确认原产品资格、标的和报价后提交一次真实投保申请" },
        { code: INSURANCE_CHANGE, name: "保险批改与退保", description: "按原保单、真实报价和当前授权发起批改或退保，未知只查原号" },
        { code: CLAIM_SUBMIT, name: "保险报案与补件", description: "向原承保人提交已逐件授权的报案、补件或重开申请，核对原申请结果" },
        { code: CLAIM_VERIFY, name: "保险赔款核验", description: "核对原赔款和追回的交易、币种和收款人，不授予调整客户费用或退款权" },
        { code: CLAIM_MANAGE, name: "争议办理", description: "登记和关联检查异常、补录依据、结案和重开，责任与收费独立审核" },
        { code: CLAIM_DISCLOSE, name: "争议材料本人披露", description: "在原案件、订单和检查凭证权限内逐件允许或停止本人查看" },
        { code: DISPATCH_EXECUTE, name: "配送与回收执行", description: "按本人获配任务核对原交接，订单交付与验收另行核权" },
        { code: "rental-os:price:manage", name: "价格规则" },
        { code: "rental-os:calendar:edit", name: "营业日历编辑（草稿）", description: "新建和修改营业日历草稿，不含发布" },
        { code: "rental-os:calendar:publish", name: "营业日历发布", description: "发布年度营业日历版本" },
        { code: "rental-os:calendar:view-history", name: "营业日历历史只读", description: "查看历史版本、发布差异、覆盖审计与报价命中的日历依据，不得修改" },
        { code: "rental-os:marketing:manage", name: "行销方案管理" },
        { code: "rental-os:marketing:view", name: "营销方案读取" },
        { code: "rental-os:marketing:edit", name: "营销草稿编辑", description: "保存营销方案及规则草稿，不含发布、暂停或结束" },
        { code: "rental-os:marketing:publish", name: "营销方案发布", description: "发布完整规则版本、暂停或结束营销方案" },
        { code: "rental-os:station:view", name: "履约地点查看" },
        { code: "rental-os:station:manage", name: "履约地点管理" },
        { code: "rental-os:member:view", name: "会员查看" },
        { code: "rental-os:member:manage", name: "会员管理" },
        // 证件类型是当前经营空间的业务配置，不是租户级会员资料维护：
        // 空间配置人员不必顺带拿到改会员主档的权限，反之亦然。
        { code: "rental-os:qualification-type:manage", name: "空间证件类型管理", description: "维护当前经营空间的资质证件类型" },
        { code: "rental-os:member:review", name: "会员注册审核", description: "处理个人会员注册审核，不含证件审核" },
        { code: "rental-os:member:qualification-review", name: "会员证件审核", description: "处理身份证件和品类资质审核" },
        { code: "rental-os:member:account-manage", name: "会员账号与密码管理", description: "开通账号、设置临时密码和管理账号状态" },
        { code: "rental-os:member:plan:manage", name: "会员方案编辑", description: "编辑个人和企业会员方案草稿、授予方案" },
        { code: "rental-os:member:plan:publish", name: "会员方案发布", description: "发布会员方案版本" },
        { code: "rental-os:member:risk-action", name: "会员风险管理", description: "登记与复核风险记录，并执行会员风险限制" },
        // CUSTOMER-01B：敏感资料解密查看单独授权。必须出现在权限目录里——
        // 角色管理页的可选项完全来自这棵树，漏了它就没人能被授予该权限。
        { code: "rental-os:customer:reveal-sensitive", name: "客户敏感资料解密", description: "查看客户证件号等明文，并可查阅敏感访问审计" },
        { code: "rental-os:customer:merge", name: "客户合并", description: "人工合并重复客户主档，不可逆" },
        { code: "rental-os:customer:close", name: "客户注销", description: "注销客户账号或空间会员关系，不可逆" },
        { code: "rental-os:corporate:view", name: "企业客户查看" },
        { code: "rental-os:corporate:manage", name: "企业客户管理" },
        { code: "rental-os:corporate:employee-manage", name: "企业员工管理", description: "维护企业管理员和员工关系" },
        { code: "rental-os:corporate:monthly-settle", name: "按钮-企业月结回款", description: "登记企业账单回款" },
        { code: "rental-os:finance:view", name: "财务查看", description: "查看资金流水、发票收据、调账和对账" },
        { code: "rental-os:finance:manage", name: "财务管理", description: "维护财务单据和处理资金状态" },
        { code: "rental-os:finance:adjust", name: "按钮-手工调账", description: "提交、审核和入账手工调账" },
        { code: "rental-os:finance:invoice", name: "按钮-发票/收据", description: "开具、发送和作废发票收据" },
        { code: "rental-os:finance:reconcile", name: "财务对账", description: "查看和处理资金、月结、调账异常" },
        { code: "rental-os:service:manage", name: "增值服务管理" },
        { code: "rental-os:report:view", name: "报表查看" },
        { code: FORECAST_VIEW, name: "预测来源查看", description: "按原订单、报价、库存和成本各自权限核对固定来源，不执行业务动作" },
        { code: FORECAST_RUN, name: "固定预测输入", description: "保存获权固定输入和原号，不执行价格、库存或资金动作" },
        { code: FORECAST_ADVISE, name: "经营建议生成", description: "沿固定输入生成和忽略有据建议，不授予目标执行权" },
        { code: FORECAST_ADOPT, name: "经营建议采用准备", description: "另核目标动作权限、版本和期限，仅准备及核对原结果" }
      ]
    },
];

/** 原租户种子获得独立对象，不能修改固定发行清单所用的登记。 */
export function createRentalLegacyPermissionModules(): PermissionModule[] { return structuredClone(legacyModules); }

export type RentalPermissionScope = "workspace" | "tenant-membership" | "tenant-channel";
type PermissionReference = CorePageDescriptor["permissions"][number];
interface PageAccess {
  scope: RentalPermissionScope;
  anyOf: readonly string[];
  permission: PermissionReference;
  name: string;
}

/** 原有同义前缀在此显式映射；四段会员方案码只在标准描述中变为 member.plan。 */
function legacyReference(code: string): PermissionReference {
  const [prefix, ...parts] = code.split(":");
  if (!["rental-core", "rental-os"].includes(prefix) || parts.length < 2) throw new Error("未登记的 Rental 原权限码");
  return { resource: parts.slice(0, -1).join("."), action: parts.at(-1)! };
}
const codeOf = ({ resource, action }: PermissionReference) => `${RENTAL_CORE_ID}:${resource}:${action}`;
const workspace = (code: string, name: string): PageAccess & { scope: "workspace" } => ({
  scope: "workspace", anyOf: [code], permission: legacyReference(code), name
});
const page = <Scope extends RentalPermissionScope>(id: string, name: string, scope: Scope,
  anyOf: readonly string[]): PageAccess & { scope: Scope } => ({
  scope, anyOf, permission: { resource: `page.${id}`, action: "view" }, name
});

/** 聚合页面的 OR 准入使用独立 page.* 声明，不能借它取得其中任一业务写权限。 */
export const RENTAL_PAGE_ACCESS = {
  orders: workspace("rental-os:order:view", "订单查看"),
  "order-detail": workspace("rental-os:order:view", "订单详情"),
  "order-create": workspace("rental-os:order:create", "新建订单"),
  "work-orders": workspace("rental-core:maintenance:view", "养护工单"),
  "work-order-detail": workspace("rental-core:maintenance:view", "养护工单详情"),
  capabilities: { ...workspace("rental-core:capability:view", "经营空间能力"),
    anyOf: ["rental-core:capability:view", "rental-core:capability:manage"] },
  locations: workspace("rental-os:station:view", "履约地点"),
  "item-groups": workspace("rental-core:catalog:view", "商品目录"),
  assets: workspace("rental-core:asset:view", "资产与库存"),
  "asset-schedule": workspace("rental-core:asset:view", "资产排班"),
  "asset-acquisitions": page("asset-acquisitions", "取得凭证", "workspace", ACQUISITION_READ_CODES),
  "asset-accounting": workspace(ASSET_ACCOUNTING_VIEW, "资产经营"),
  "asset-period": workspace(ASSET_ACCOUNTING_VIEW, "经营核对"),
  "asset-exits": page("asset-exits", "资产退出", "workspace", ASSET_EXIT_READ_CODES),
  "asset-exit-detail": page("asset-exit-detail", "退出单详情", "workspace", ASSET_EXIT_READ_CODES),
  "operating-lots": page("operating-lots", "经营批次", "workspace", LOT_READ_CODES),
  "fixed-compositions": page("fixed-compositions", "固定组合", "workspace", COMPOSITION_READ_CODES),
  "fixed-composition-detail": page("fixed-composition-detail", "固定组合详情", "workspace", COMPOSITION_READ_CODES),
  "operating-lot-detail": page("operating-lot-detail", "经营批次详情", "workspace", LOT_READ_CODES),
  "asset-acquisition-detail": page("asset-acquisition-detail", "取得凭证详情", "workspace", ACQUISITION_READ_CODES),
  "asset-detail": workspace("rental-core:asset:view", "资产详情"),
  "asset-transfers": page("asset-transfers", "车辆调拨", "workspace", ASSET_TRANSFER_READ_CODES),
  "asset-controls": page("asset-controls", "人工管控中心", "workspace", ASSET_CONTROL_READ_CODES),
  "pricing-groups": workspace("rental-os:price:manage", "定价分组"),
  pricing: workspace("rental-os:price:manage", "价格管理"),
  "pricing-versions": workspace("rental-os:price:manage", "价格版本"),
  "pricing-version-detail": workspace("rental-os:price:manage", "价格版本详情"),
  discounts: page("discounts", "营销方案", "workspace", ["rental-os:marketing:view", "rental-os:marketing:edit",
    "rental-os:marketing:publish", "rental-os:marketing:manage", "rental-os:price:manage"]),
  "marketing-plan-detail": page("marketing-plan-detail", "营销方案详情", "workspace", ["rental-os:marketing:view", "rental-os:marketing:edit",
    "rental-os:marketing:publish", "rental-os:marketing:manage", "rental-os:price:manage"]),
  "legacy-discounts": workspace("rental-os:price:manage", "旧优惠方案"),
  "marketing-calendar": page("marketing-calendar", "营销活动日历", "workspace", ["rental-os:marketing:view", "rental-os:marketing:edit",
    "rental-os:marketing:publish", "rental-os:marketing:manage", "rental-os:price:manage"]),
  coupons: workspace("rental-os:price:manage", "优惠券"),
  services: page("services", "增值服务页面", "workspace", ["rental-os:price:manage"]),
  governance: { ...page("governance", "品类与业务规则页面", "workspace", [
    "rental-os:price:manage", "rental-os:calendar:edit", "rental-os:calendar:publish",
    "rental-os:calendar:view-history", "rental-os:rules:manage", "rental-os:rules:publish", "system:integration:manage"
  ]), permission: { resource: "governance", action: "view" } },
  "qualification-types": page("qualification-types", "空间证件类型页面", "workspace", [
    "rental-os:qualification-type:manage", "rental-os:member:manage", "rental-os:member:view"
  ]),
  "membership-reviews": page("membership-reviews", "会员审核页面", "tenant-membership", [
    "rental-os:member:view", "rental-os:member:review", "rental-os:member:qualification-review"
  ]),
  "personal-members": page("personal-members", "个人会员页面", "tenant-membership", ["rental-os:member:view", "rental-os:member:manage"]),
  "personal-member-detail": page("personal-member-detail", "个人会员详情页面", "tenant-membership", ["rental-os:member:view", "rental-os:member:manage"]),
  "corporate-members": page("corporate-members", "企业会员页面", "tenant-membership", [
    "rental-os:corporate:view", "rental-os:corporate:manage", "rental-os:corporate:employee-manage"
  ]),
  "corporate-member-detail": page("corporate-member-detail", "企业会员详情页面", "tenant-membership", [
    "rental-os:corporate:view", "rental-os:corporate:manage", "rental-os:corporate:employee-manage"
  ]),
  "membership-plans": page("membership-plans", "会员方案页面", "tenant-membership", [
    "rental-os:member:view", "rental-os:member:plan:manage", "rental-os:member:plan:publish"
  ]),
  "membership-rewards": page("membership-rewards", "会员激励页面", "workspace", [
    "rental-os:price:manage", "rental-os:rules:manage", "system:params:manage"
  ]),
  workbench: page("workbench", "运营概览页面", "workspace", [
    "rental-os:report:view", "rental-os:order:view", "rental-core:maintenance:view"
  ]),
  "operation-report": workspace("rental-os:report:view", "经营报表"),
  "client-channel": { ...page("client-channel", "客户端渠道页面", "tenant-channel", ["system:integration:manage"]),
    permission: { resource: "channel", action: "manage" } },
  "tenant-readiness": { ...page("tenant-readiness", "开业配置页面", "workspace", [
    "rental-os:order:view", "rental-os:price:manage", "system:user:manage", "system:role:manage"
  ]), permission: { resource: "setup", action: "view" } },
  "payment-reconciliation": workspace("rental-os:finance:reconcile", "支付对账"),
  "payment-reconciliation-detail": workspace("rental-os:finance:reconcile", "对账批次详情"),
  // Agent 入口跨空间及租户会员范围，须在下方复用原九页的投影，不能将会员权限摊到空间。
  "ai-operator": page("ai-operator", "Agent工作台", "workspace", []),
  "ai-settings": page("ai-settings", "AI 服务设置", "workspace", ["system:params:manage"]),
  "ai-tasks": page("ai-tasks", "AI 任务中心", "workspace", [
    "rental-os:order:view", "rental-os:order:create", "rental-os:price:manage", "system:params:manage",
    "system:integration:manage", "rental-os:finance:view", "rental-os:finance:reconcile"
  ])
} satisfies Record<string, PageAccess>;
for (const entry of Object.values(RENTAL_PAGE_ACCESS)) {
  Object.freeze(entry.anyOf); Object.freeze(entry.permission); Object.freeze(entry);
}
Object.freeze(RENTAL_PAGE_ACCESS);

export type RentalPageId = keyof typeof RENTAL_PAGE_ACCESS;
export function rentalPagePermissions(id: RentalPageId): PermissionReference[] {
  return [{ ...RENTAL_PAGE_ACCESS[id].permission }];
}
export function rentalPageLegacyPermissions(id: RentalPageId): readonly string[] {
  return [...RENTAL_PAGE_ACCESS[id].anyOf];
}
export function rentalLegacyPagePolicy<Id extends RentalPageId>(id: Id): {
  scope: typeof RENTAL_PAGE_ACCESS[Id]["scope"]; permissions: readonly string[];
} {
  return { scope: RENTAL_PAGE_ACCESS[id].scope, permissions: rentalPageLegacyPermissions(id) };
}

const legacyPermissions = legacyModules.flatMap(module => module.children);
const declarations = new Map<string, CoreManifest["permissions"][number]>();
for (const original of legacyPermissions) {
  const reference = legacyReference(original.code);
  if (declarations.has(codeOf(reference))) throw new Error("Rental 原权限的标准映射冲突");
  declarations.set(codeOf(reference), { ...reference, name: original.name });
}
for (const entry of Object.values(RENTAL_PAGE_ACCESS)) {
  const code = codeOf(entry.permission);
  if (!declarations.has(code)) declarations.set(code, { ...entry.permission, name: entry.name });
}
export const RENTAL_PERMISSION_DECLARATIONS = Object.freeze(
  [...declarations.values()].map(declaration => Object.freeze(declaration))
);

export interface RentalCorePermissionPrincipal {
  audience: "operator" | "staff" | "client";
  tenantUser: SystemUserRow;
  workspaceUser?: SystemUserRow;
  /** 必须来自原签名会话及本次锁定的成员读取，不能用请求参数补齐。 */
  workspaceId?: string;
}

function active(user: SystemUserRow | undefined): user is SystemUserRow {
  return Boolean(user?.isActive && !user.mustChangePassword && !user.isSaasAdmin);
}
function scopedUser(input: RentalCorePermissionPrincipal, scope: RentalPermissionScope): SystemUserRow | undefined {
  if (input.audience !== "operator" || !active(input.tenantUser)) return undefined;
  if (scope === "tenant-membership") {
    const user = input.tenantUser;
    return user.isPlatformAdmin || user.dataScope === "all" ? user : undefined;
  }
  // 原 /platform/* 渠道使用 allowInvalidWorkspace：无有效空间身份时核租户原权限；
  // 有空间身份仍沿原 Auth 选择它，不借租户通配扩大空间角色，其他页面不走此分支。
  if (scope === "tenant-channel" && input.workspaceUser === undefined) return input.tenantUser;
  const user = input.workspaceUser;
  if (!input.workspaceId || !active(user) || user.id !== input.tenantUser.id || user.tenantId !== input.tenantUser.tenantId)
    return undefined;
  return user;
}
const hasOriginal = (user: SystemUserRow | undefined, code: string, scope: RentalPermissionScope): boolean => Boolean(user
  && (code === "rental-core:asset:control:emergency" ? user.permissions.includes(code)
    : scope !== "workspace" && user.isPlatformAdmin || user.permissions.includes("*") || user.permissions.includes(code)));

/** 一一映射原动作；Core 页面准入不能反向换成旧权限码，不能接受任意 rental:* 自授。 */
export function rentalOriginalPermissionCode(code: string): string | undefined {
  return legacyPermissions.find(permission => codeOf(legacyReference(permission.code)) === code)?.code;
}
export function rentalLegacyPermission(resource: string, action: string): string {
  const original = rentalOriginalPermissionCode(codeOf({ resource, action }));
  if (!original) throw new Error(`未登记的 Rental 原权限映射：${resource}:${action}`);
  return original;
}

/** 只供当前已验证主体的目录投影，Core grant/assignment/binding 仍由实际宿主在原事务核验。
 * 原租户会员及渠道分别沿自己的身份规则；空间动作始终读取 workspaceUser，缺失不回退 tenantUser。
 * staff/client 沿原专用 Guard，这个 operator 页面目录不把它们冒充后台成员。
 */
export function rentalCorePermissionCodes(input: RentalCorePermissionPrincipal): string[] {
  const result = new Set<string>();
  for (const original of legacyPermissions) {
    const scope: RentalPermissionScope = /^(?:rental-os:(?:member|corporate):|rental-os:customer:(?:merge|close)$)/u.test(original.code)
      ? "tenant-membership" : "workspace";
    if (hasOriginal(scopedUser(input, scope), original.code, scope)) result.add(codeOf(legacyReference(original.code)));
  }
  for (const entry of Object.values(RENTAL_PAGE_ACCESS)) {
    const user = scopedUser(input, entry.scope);
    if (entry.anyOf.some(code => hasOriginal(user, code, entry.scope))) result.add(codeOf(entry.permission));
  }
  // 沿原工作台九页的 OR，尤其保留仅有租户会员权限、没有当前经营空间的合法入口。
  // 只补页面准入码，不反向赋予原九页的业务动作或 Core 使用权。
  const assistantEntries = ["workbench", "orders", "locations", "assets", "personal-members", "pricing-groups",
    "payment-reconciliation", "governance", "operation-report"] as const;
  if (assistantEntries.some(id => result.has(codeOf(RENTAL_PAGE_ACCESS[id].permission))))
    result.add(codeOf(RENTAL_PAGE_ACCESS["ai-operator"].permission));
  return [...result].sort();
}
