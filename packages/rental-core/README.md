# Zelo Rental Core

[寄送运单](admin/orders/ShipmentList.tsx)沿订单页切换。分页读取 GET /rental/v1/orders 时可传 shipment=all、outbound 或 return，按订单分页并返回本页已获权订单对应的承运事件摘要。搜索可匹配当前方向的运单号。同一订单可有寄出和退回两行，合计按订单数显示。可成对传入 shipmentUpdatedFrom（含）和 shipmentUpdatedBefore（不含），按同方向同运单号最新承运事件的发生时间筛选，响应中 shipmentWindow 回显该范围。billingStage 依据整单签收、交寄凭证标记计租阶段。详情回读原订单的承运事件，办理仍在原订单进行。

同仓初始来源为原 `Zelo-rental-core` 已合提交 `0dc7ec61e7f3bd758f873c6eb75ad14a89f25853`。本包继续纳入原行业扩展固定 `f732e8d301bdc718b423d1c4c4fa4a2d13d294c9` 的资产来源、成本及原租金/现金归属成果，保留当前跨 Core 收据交接、会话装配和三行业模板。当前 PostgreSQL 17 数据为 `0.2.0` 的独立空 schema 初始基线；原 `0.1.16` 的十六份迁移属于历史分期，旧发行、七份既有 SQL 与新增九份 SQL 的原字节和身份保留。新开发在本仓 `packages/rental-core` 提交。

本包源码已迁入 Zelo 同仓 `packages/rental-core`，宿主与客户端在根 `apps/`；日常从[根开发入口](../../README.zh-CN.md#同仓开发-rental-与-crm)启动并提交。下文独立仓链接用于历史发行与旧固定组合，不是新的开发目录。原 SQL、发行包和未合分支保持。

**开源多租户 SaaS 底座 [Zelo](https://github.com/JinPen-G/Zelo) 的首个官方生产级业务 Core —— 覆盖多品类租赁全链路的独立业务包与架构参考实现。**

*The first official production business Core for [Zelo](https://github.com/JinPen-G/Zelo) — a full-featured, multi-category rental SaaS package and vertical Core reference implementation.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Core Version](https://img.shields.io/badge/Core-0.2.1-0F766E.svg)](https://github.com/JinPen-G/Zelo-rental-core/releases/tag/v0.2.1)
[![Zelo Base](https://img.shields.io/badge/Zelo%20Base-%3E%3D0.2.0%20%3C0.3.0-2563EB.svg)](https://github.com/JinPen-G/Zelo)
[![Contract](https://img.shields.io/badge/Contract-%3E%3D0.1.1%20%3C0.2.0-7C3AED.svg)](src/manifest.ts)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](package.json)
[![Topic: zelo-core](https://img.shields.io/badge/GitHub%20Topic-zelo--core-111827.svg)](https://github.com/topics/zelo-core)

**简体中文** | [English](README.en.md)

---

**Zelo Rental Core**（`@rental-os/rental-core`）是运行在 **[Zelo](https://github.com/JinPen-G/Zelo)** 公共多租户 SaaS 底座之上的首个完整垂直业务 Core。它把租赁行业的全部核心业务——商品目录、资产与库存、多策略计价、报价与预约、订单配货与交接、归还验收与换货、资金与支付对账、个人/企业会员授信——封装为一个**完全独立的标准 Core 业务包**，不耦合底座本体，与底座各自独立升级。

> **快速导航**：[核心能力](#核心业务能力) · [架构与版本兼容](#架构与版本兼容) · [快速接入与安装](#快速接入与安装) · [使用与构建](#使用与构建) · [仓库结构与阅读路线](#仓库结构与阅读路线) · [HTTP API 文档](#http-api-文档) · [历史与业务收尾](#历史与业务收尾) · [共建 Core 生态](#以-rental-core-为参考共建行业-core-生态) · [许可证](#许可证与参与贡献)

---

## 核心业务能力

可选跨Core完成事实从 `@rental-os/rental-core/collaboration` 的 `createRentalServiceCompletion` 消费。它仅从原 `order.settle` 成功收据生成最小事件，普通业务不依赖CRM或AI；接点、同事务交接与范围约束见[完成事实适配](src/collaboration.ts)。装配时将 `committed` 传给原 `createRentalApplication({ receiptCommitted })`，`handoff()`指向同一正式自动化实例，接收请求前完成闭包；未装配不登记事件。事件只含订单编号、完成时间与原经营空间引用，当前对象投影继续沿原空间成员、地点和数据范围。CRM业务和映射由独立消费者负责，不会依据同名或联系方式同步客户。源码接线不代表实际双Core验收已完成。

该工厂可显式注入原租户 `tenantPrincipals`，供返回的只读 `memberObject` 核普通成员当前会话；缺失时拒绝读取，不使用工厂的自动化管理 `principals` 替代。`RENTAL_MEMBER_ORDER_PROJECTION_V1` 提供状态、完成时间、原起止时间、实际租赁起点、当前生效结束时间和承运归还时点，沿原空间成员、订单权限、地点/dataScope读取，空值原样保留，不推导费用或续租资格。成员当前引用使用订单 `updatedAt`，原完成事件仍使用 `completedAt`。CRM续租消费者只读取显式映射中的订单，每次送模或交接前重核双方读权与原来源摘要；该服务接点本身不授予后台执行权。

同一出口的 `rentalMemberOrderReturn` 从已核权的 V1 投影读取当前约定归还时间，沿用生效续租时间和承运签收后的归还规则。草稿、已进入还租检查或结算、已完成、已取消和爽约的订单不计入待归还提醒。状态或时间依据缺失时返回待核对。

该实例的 `services` 提供 `CoreServiceIdentityAuthority`、有限 `ServiceHttpOperation[]` 与出站 `WebhookConnector`，消费固定 Zelo `59c911cc9ec7adcfd8c06cb673cb3361b116c672` 后的正式合同。仅登记 `rental / order.settled / v1`，范围必须显式选订单，字段仅 `orderId/completedAt`；管理者与负责人均须当前受权，实际读取重核原经营空间、地点、数据范围、Core及原成功收据。`POST /api/integrations/services/rental/order.settled/v1` 的同源输入见 `RentalServiceCompletionReadSchema`（eventId、objectId、fields、purpose）。服务主体不转换为人类或自动化委托，原报价/资金入口明确拒绝它。`rental.completion@1` 只提供出站事实，不接收入站租赁写操作；凭据、期限、占用、签名、派发与原运输结果仍归宿主唯一服务身份/Webhook运行器。默认宿主未选装这些模块，不因返回参加者就开放路由或外发。

Rental Core 按租户与经营空间（`rental-workspace`）双层边界隔离业务数据，通过正式品类能力体系天然支持 **摄影器材、露营装备、车辆载具、工程设备** 等多品类租赁场景，并支持**无 AI 常规模式**与**选装受控 AI Native / MCP 模式**两种装配形态：

| 业务域 | 核心功能覆盖 | 入口导读 |
| --- | --- | --- |
| **商品目录与资产库存** | 型号/套装目录、单件序列号与数量型库存、资产状态历史、库存作业与处置恢复、图片托管 | [商品与资产前端](admin/catalog/README.md) · [库存事实仓储](src/postgres-core-facts.ts) |
| **定价、营销与服务容量** | 时间/用量/阶梯/封顶多策略计价、价格版本与冻结快照、优惠方案、优惠券、增值服务与营业日历 | [定价与营销前端](admin/commercial/README.md) · [计价策略](src/pricing.ts) |
| **报价、订单与履约交接** | 报价试算与不可变快照、订单确认与商户委托、资源配货与改配、交付/归还/续租/换货工作流、养护工单 | [订单前端](admin/orders/README.md) · [养护工单](admin/work-orders/README.md) |
| **会员体系与企业客户** | 租户共享客户主档、个人会员方案与激励、注册/资质审核、企业授信/月结回款、企业门户与行政交接审批 | [会员管理前端](admin/membership/README.md) · [企业门户 SDK](clients/enterprise-portal/README.md) |
| **财务结算与支付对账** | 订单账单、押金与预授权、员工线下收款登记及确认、凭证核实后的线下退款、第三方支付与退款回调、批量对账与差异核销 | [支付对账前端](admin/payment-reconciliation/README.md) · [支付运行](src/postgres-payment-runtime.ts) |
| **品类、规则与渠道治理** | 经营空间品类版本采用、空间能力治理、开业配置检查、履约地点管理、租户官网与微信小程序渠道配置 | [品类与规则治理](admin/governance/README.md) · [渠道配置](admin/channels/README.md) · [开业配置](admin/setup/README.md) |
| **经营工作台与多端 SDK** | 经营概览、报表分析与 CSV 导出；随包提供租户官网、企业客户门户、客户与员工微信小程序四端消费 SDK | [经营工作台](admin/operations/README.md) · [客户端目录](#阅读路线) |
| **可选 AI Native 与 MCP** | 不装 AI 即可完整运行全部业务；选装后复用 Zelo 统一 Model Gateway、审批链、原收据核对与受控 MCP | [AI 业务源](src/application-ai-sources.ts) · [AI 工作台前端](admin/assistant/README.md) |

### 行业扩展的事实来源与办理权限

宿主在[应用装配](src/application.ts)中注入[行业权益检查](src/industry-entitlements.ts)。每个方向单独开通。普通查询、命令、导出和后台任务分别核对当前租户、有效经营空间、品类、对应权益，再按岗位与原对象缩小范围。不限品类的权益也受经营空间限制。下表说明各方向对原件的依赖。仅有合同或订阅代码的方向仍需挂载受控入口才可办理。

| 方向 | 业务依据与变更入口 | 办理范围与可见字段 |
| --- | --- | --- |
| 资产经营 | [取得与接收](src/postgres-asset-acquisitions.ts)定位实物或经营批次，[月账](src/postgres-asset-accounting.ts)按原成本、费用行、核销和交接分列 | [档案](src/asset-operating-profile.ts)、[收益、折旧、关期和导出](src/asset-accounting-period.ts)、[退出与处置款](src/asset-exit.ts)分别核权。门店看到实物不自动取得成本或跨店账务 |
| 预防养护 | [计划](src/preventive-maintenance-application.ts)引用原模板版本、验收及计量读数。[安排和复检](src/preventive-execution-application.ts)回到原工单 | [编辑、发布、排程与验收](src/http-preventive-policy.ts)按动作核权。读取检查须有原订单范围，批次还须有批次权限。到期提醒不能解除管控 |
| 合作供给 | [协议](src/partner-application.ts)绑定合作主体、授权区间、接收和退回。按[原件结算](src/postgres-partner-settlement.ts)并独立核付款 | [协议、接收、结算、付款和账户](src/partner-assets.ts)分权。合作方仅能由明确授权的专用入口取得自身字段。合作应付与客户实付各自追溯 |
| 周期租赁 | [协议与出账](src/recurring-rental-application.ts)沿原报价、订单、计费区间和实收核销。按协议、期次和原费用辨识重复 | [办理人与客户](src/recurring-rental-access.ts)按原客户及全部关联地点核权。草稿、出账和核销各有[动作限制](src/http-recurring-rental-policy.ts)。个人入口仅限本人 |
| 缺货候补 | [原意向及委托](src/waitlist-authority.ts)、[通知机会](src/waitlist-notifications.ts)、[重报价和转单](src/waitlist-trade.ts)分别记录。修订和重复通知不增加登记数 | [后台与员工](src/http-waitlist-policy.ts)按客户、取还地点和委托办理。员工不能代替本人同意短信。通知还核联系依据和渠道，联合经营取各来源权限交集 |
| 配送回收 | [原订单和交接](src/postgres-dispatch-source.ts)提供任务、分配和数量。[排程](src/postgres-dispatch-calendar.ts)只负责资源占用 | [资源、调度与执行](src/transport-dispatch-access.ts)分开，获派人员只取任务必要信息。跨店任务逐处核权。排程不代表签收或回库 |
| 损坏争议 | [检查异常](src/inspection-claims.ts)以检查号和异常序号关联原基线、[客户回应](src/inspection-customer-response.ts)和原费用裁定 | 案件登记、责任复核、材料披露、赔款和原退款分权。客户只读本人允许披露部分。发现时间不补事故时间，商户免赔和历史模拟记录不能证明承保 |
| 经营建议 | [联合经营](src/postgres-rental-insight.ts)与[历史在册](src/postgres-asset-time-report.ts)提供已知期间、型号、地点和历史覆盖。冻结观察截止，缺口单列 | 读取受候补、原单、资产和资金各自范围限制。分析读取不能授权采购、调拨、调价或退出。建议采用须回原动作及收据 |

查看[错峰养护结果](src/forecast-advice-maintenance.ts)时，原工单和原管控分别提供办理状态与实际解除时间。对尚未开始的目标租期，具有原库存读权的经办人可沿同一准备重核[整段可承诺量](src/forecast-capacity.ts)。每次观察保留原运行与本次的地点、型号、时间和数量。工单预计时长可能短于原观察租期，两次余量变化也可能受其他订单影响。原租期已开始或旧记录缺少观察时，保留当时的证据和缺口。

跨模块引用包含租户、空间、对象、修订和原发生项。按营业时区用左闭右开区间，区分发生、登记和计划时间。单件、批次、套装按实际单位和数量计量，拆并沿交接边界接续。按原币种和税口径分组，分摊沿原行与冲回来源。历史缺少绑定、金额或覆盖时保留缺口，不能用现值补齐。个人、员工和企业渠道不互授角色，企业账务沿[原企业入口](src/http-enterprise-read.controller.ts)的专门授权读取。

变更沿各业务的原操作号、主体、目标和修订提交。同号核对请求内容。断线后只读原收据，状态未知时保留原号。关闭单项权益后，原收据仍按原人、原操作、当前对象权限核对。Core 停用则另按[已登记的善后范围](src/application-recovery-policy.ts)认定。文件沿原对象绑定与下载权限读取。候补后台作业只消费已确认任务，受理、送达与本人打开分别取证。

新增 HTTP 能力从[合同出口](src/index.ts)、[路由许可](src/http-auth.ts)、[处理器登记](src/http-access-policy.ts)和[OpenAPI](src/http-openapi.ts)逐项核对。各端只用[正式包出口](package.json)。升级前核对[数据计划](src/data.ts)、旧迁移账、备份及原数量金额，按序追加。旧版本缺字段按原含义展示，不自动开账或通知。先用同版宿主核对授权读取、原命令和收据，再开放对应端入口。

### 原协议确认与逐项损失核对

[周期协议确认](src/recurring-rental-application.ts)沿原建单入口核验租用人资格和合作供给。确认被明确拒绝时，服务端复核本人、原协议、报价未消费且未建单后，才在原操作号登记具体原因。资格审核不通过和门店供给不足分别提示。客户遇到冲突，只按[原号与提交版本](clients/recurring-rental.ts)核对结果。缺少收据时保留待核引用。

[周期用量](src/postgres-recurring-usage.ts)分开核对取还读数和账期归属。按原表计的十进制读数计算差值，旧差值仅在能由原读数严格复现时转换显示，保留原检查记录。首期前、末期后、跨越租期边界或多个账期的用量均说明未分配原因，不自动摊入某期或形成应收。

[逐项损失](src/asset-accounting-compensation.ts)按订单、检查和异常序号关联原费用、整笔收退、已核分款与合作扣项。月账按发生或登记时间列变动，同一损失可因后续收退再次出现。损失净额说明整项责任，跨月只看本期变动。原案件明确排除整笔原款后，本项分款显示为零。缺少原件、分款超出观察时间或无权核对时保留待核。撤权后历史详情同步裁剪，原金额不会重新计入租金和现金。

### 配送改约与分批回收

承运订单在[本人寄送进度](clients/dispatch.ts)按订单原读权查询发运、签收、交寄及仓库验收。客户签收起租，退回揽收止租，仓库验收与库存恢复另行办理。接口只投影已核实的时间和计租阶段，不提供运单号、承运凭证、员工或内部结算。缺凭证时保留能核对的前序交接，旧版本没有承运字段时不根据空站点推断是否发出。

商户在[原订单](admin/orders/CarrierShipmentPanel.tsx)登记发运或交寄时，须核对本次整单分配、实物、数量和交接凭证。沿[包裹合同](src/carrier-parcel-contents.ts)确认的清单随里程碑成功收据冻结。签收、交寄和实收分别沿原时点办理，交寄须晚于签收。失联后用原操作号查询同一单的承运事件，空结果保持待核。旧事件缺少清单时不能从现有分配倒推。运输成本可引用同方向的[原包裹或验收清单](src/postgres-dispatch-carrier-cost-contents.ts)，未核到实物批次的金额保留待归集。

运营和员工查看[承运调度来源](src/transport-dispatch-application.ts)时须同时拥有调度、原订单和取还两地的读权。每个方向只提供已核实发运或交寄原件中的分配编号、型号、单件编号和数量。缺少清单时仍可核对已经发生的里程碑。员工经[原订单检查](clients/staff/orders.ts)办理签收和仓库验收，商户手工登记运单的权限不随派单下放。

从[调度来源](admin/dispatch/DispatchSources.tsx)选择原订单和方向。未领取的送货单可按原服务发生项更正地址或预约。已领取的普通本地订单仍有余件、又没有单列配送服务时，可单独提交带时区的回收时刻 `collectionAt`。更正保留原租期、收费、押金、历史路线和已经验收的数量。前批待审逾期费须能核回原检查或分批归还收据及实物处置，仍由原费用审核处理。

[准备与确认](src/transport-dispatch-appointment-application.ts)各有独立操作号。准备只读当前分配、在途安排和营业条件。确认须提供客户明确同意的依据，并在原事务核对订单版本、准备摘要和有效期。确认后另行排车。人员接收、仓库接收和检查后恢复可租分别按[原交接](src/postgres-dispatch-handover.ts)办理。失联时由[原操作入口](clients/staff/dispatch.ts)带回同一订单、阶段和操作号。客户可在[本人进度](clients/dispatch.ts)核对当前预约或按生效更正号回看当次约定。

[异常后续](admin/dispatch/DispatchFollowUp.tsx)按原路线、异常修订、站点和订单核对检查、案件与通知。短信仅在[发送准备](src/postgres-dispatch-notifications.ts)确认当前权限、原联系人、短信政策、正式渠道及模板版本后开放。经办人复核内容并确认后，系统只保留一条站点通知关联。断线后用本人原操作号查询。入队、渠道受理和送达各自取证。客户在上一趟中止并实际接收返仓后可看到待跟进和上次计划时间，余件须另行安排。

在[订单的资源拆分与归还记录](admin/orders/OrderAllocationHistory.tsx)中，客户交回与仓库实收分别列示。按订单查询库存处置时，兼有原订单查看权的人员可核对[逐份分配依据](src/stock-disposition-allocation.ts)。相同型号或数量无法单独证明关联。整单收尾缺少单独交接时刻时，只列已核的实收。实收后仍按原检查、隔离和周转规则恢复可租。

### 理赔核款与分款

在[原案件](admin/orders/InsuranceClaimCase.tsx)办理报案、补件或重开时，确认本次保险人和独立的资料授权。经办人选中的材料会以原件发送，包含原图。服务端在每件交出前复核原申请、接收方、授权和文件内容。[保险适配](src/insurance-claim-ports.ts)须读取完整清单。若适配提前返回，沿同一申请查证或等待已验签的回执，不要再次提交。

[理赔历史](src/insurance-claim-history.ts)保留每次提交时的接收方和材料清单。仅有当前报案和完整材料读权时才返回清单，查询不会派发材料。原申请的最高事件序号与当前案件决定分别列示，迟到的旧交易仍沿原账核对。缺少事件顺序的旧版本不能用本地登记时间推断最新核定。

有核实的租赁商到账后，可在[案件页](admin/orders/InsuranceChargeReductions.tsx)按合同和原分款核减客户应付。服务端按原交易、原检查项和已退回保险方的金额复核余量。普通申诉沿原结算流程办理。核减不划款，实际退款另由有结算权的经办人办理，失联保留原号。

原损失由线下押金抵扣承担时，在[原订单资金](admin/orders/OfflineFundingActions.tsx)选择“登记已退抵扣款”。沿原退款接口指定 deposit，offlineDeposit.refundCapture 为 true，sourceEventId 引用原抵扣。只有原收押、抵扣、独立退款凭证和原方式可以逐笔核实，且未超过抵扣余额及扣除在途退款后的整单应退额，才记录 capture_refund。押金账户的 captured 表示净抵扣，refunded 包含已退的抵扣款，captureRefunded 单列其中份额。余押余额和租金现金账保持不变。逐损失分款仍须沿原抵扣和实际退回的份额核对。

上述动作复用原资金流水和操作记录，不改历史数据。旧版未提供办理依据时只能查看原流水。出现 capture_refund 后，所有计算结算余额的读写端都须识别这一动作。停止相关写入并核清原账后才能回退到同样支持该动作的版本。

客户的[本人订单资金](src/postgres-client-application.ts)使用 [ClientFundingBalance](src/client-contracts.ts)。官网和小程序沿服务端余额及本人流水核对，在原线上租金到账时按支付单引用匹配。内部经办信息、操作原因、线下操作号和凭证留在原授权入口。读口禁止缓存，原开发环境的模拟资金回应沿用相同的客户字段。

客户提交费用确认或异议后，失联时由[原订单客户端](clients/miniprogram/orders.ts)携带原操作号读取费用回应收据。服务端核对本人、订单、检查、异常序号和[原回应历史](src/client-fee-response-receipt.ts)。旧收据须能唯一匹配原请求及本人回应，缺证或有歧义时保留待核。后续改价、再次复核和当时的决定分开显示。

在[本单争议](admin/orders/InspectionClaimsPanel.tsx)中展开案件，选择“核对本案资金”。没有保单的案件也可查。服务端在[同一事务](src/inspection-claim-funds.ts)核对订单、案件、地点及财务查看或对账权限。客户应收逐项列示，租金和费用的收退、押金抵扣及预授权按整单列示。只有取得原合作结算权限的后台经办人才能查看对应责任和结算行。该入口只读，未抵扣的押金和其他项目的收款不能计为本案赔偿。

[原理赔账](src/postgres-insurance-claims.ts)按事故时段的承保版本核对共享额度。相同限额号下的保额不一致时，须能沿同一份原保单逐次核回承保和批改依据。未决申请、币种冲突或上限不明时，可用金额显示待核，不能再发起新报案。补件、重开和迟到回执沿用原案，逐笔核实到账和追回。同一保险商户的交易若在其他保障下已有核款记录，原核款历史保留，冲突款暂停核验和分款。其他案件的内容不随余额返回。

[案件页](admin/orders/InsuranceClaimCase.tsx)沿同一订单、案件和保险记录读取原赔款、追回与客户资金。分款另核原核款及财务权限。先读[分款原账](src/http-insurance-claim.controller.ts)和同版来源，再按原款版本、币种、检查异常及修订登记合同用途。同一损失赔偿、独立费用和不归本案金额的合计必须等于原款。退款或追回沿各自对应的原收款核对。该登记只确定份额，费用、押金处置、退款和合作调整须各自从原业务办理。

[跨案份额](src/postgres-insurance-claim-fund-links.ts)在同一原款锁内复核，超占时只允许有依据的减占更正，逐损失实得在更正前保持待核。旧版未提供原账版本时仅可查阅。[原号查询](clients/insurance-claims.ts)可复查本人的成功或拒绝收据，未知结果保留原号。

向保险人查报案进展时，按[案件详情](src/insurance-claim-application.ts)返回的 `queryableRequestIds` 逐轮核对。空列表表示当前没有获准查询的申请。旧版仅提供 `canQuery` 时，该字段只适用于最后一轮。查询前和读取结果时均须核对原申请、商户绑定和当前许可。查询不会再次提交报案。

[普通案件分款](src/inspection-claim-fund-links-application.ts)按原案件、检查修订及客户资金凭据登记。核款人能将同一笔实收或押金抵扣分配到多项损失，也能明确记录与该案无关的金额。原租金、费用、实收和退押保持不变。提交中断时经[原案件接口](clients/staff/inspection-claims.ts)按本人原操作号核对。

升级前按[数据计划](src/data.ts)备份并核对原迁移。追加的[普通案件修订](prisma/migrations/20270102010000_rental_case_fund_links/migration.sql)与保单修订共用原款互斥和收据，不转换历史数据。开始登记普通分款后，旧版无法识别这些已占份额，禁止混用旧版核款写入。回退前须先停止写入并核对新增修订和收据，采用能识别两类修订的兼容版本。

自营运输和普通争议可独立办理。接入外部服务的宿主须分别提供[承运与地图适配](src/transport-dispatch-adapters.ts)、[真实保险](src/rental-insurance-ports.ts)及[理赔](src/insurance-claim-ports.ts)的受信来源。运行时仍须核验租户政策、配置、原申请和回执。无地图时人工明确行驶缓冲，无承保依据时只展示可核的原记录。

承运、承保及报案分别使用[原渠道回执入口](src/http-openapi-provider-callbacks.ts)。宿主按实际装配的参加者提供验签和原事务，保留签名原文，仅对已核实接收的事件应答成功。缺少接收能力时返回暂不可用。外部申请超时后只能核对原申请。迟到结果须沿该申请的正式查询或回执核实。

[承运查询](src/transport-dispatch-external.ts)按去程、返程分别核对受信原申请和外部单号。`originalBasis` 为 `application` 时只核到申请，为 `handover` 时还核到了发运或客户交寄凭据。旧记录缺该字段时须回原单查证。供应方观察不会改变签收、计租或仓库实收记录。

[保单来源对照](src/rental-insurance-source-review.ts)按已接受的申请、原请求或冻结草稿分别读取。标的状态或有效份额有缺项时显示待核，批改与投保须重新核实当前来源。退保按原保单核对，原申请未决时只能查回原号。

[理赔原账](src/postgres-insurance-claims.ts)按保单、事故和交易原件的时区偏移与小数秒精度核对先后。迟到的回执还须符合相邻事件序号对应的发生时间。原有核款收据保留，存在时序或归属冲突的相关款项须重新核实，不能据此释放保障额度。

[资产月账](src/asset-accounting-compensation.ts)中的保险赔付和追回按原受益方列示。整笔交易金额可在多项损失下出现，逐项核对时只使用本损失已核份额。`insuranceFunds` 在旧期间可以缺省，当前无权或原件无法核实时为 `null`，空数组表示已核范围内没有对应交易。保险核定、实际赔付、客户退款和合作方结算仍分别沿原业务办理。

### 资产经营和缺货候补

资产经营与候补按租户订阅、经营空间和岗位分别开通。启用前由宿主按[数据计划](src/data.ts)顺序应用 PostgreSQL 17 的追加迁移，保留原有入库、订单和资金记录。可先核对以下入口。

在[应用装配](src/application.ts)中，原会话的事务复核显式使用平台的 PostgreSQL 关系查询。独立使用[身份仓储](src/postgres-auth-source.ts)时默认保留原 ORM 读法。两者均在当前事务校验会话、租户、成员和空间权限，查询失败即停止办理。

- 提前归还批准核减后，先在订单核对应付和待退。已经在线下退回租金时，具有订单结算和相应文件读权的后台人员在「费用与资金」选择原线下收款、原方式和本单已上传的退款凭证，按实退金额登记。[原资金服务](src/postgres-funding.ts)核对每笔剩余额、已核准应退和在途退款后入账，系统不会发起转账。退押与抵扣分别处理。断线先核对原流水及原操作键，同笔重复确认不增加流水。正式空间要求已核验文件内容，开发空间的模拟附件仅用于隔离演练。

- [资产经营](admin/catalog/AssetAccountingPage.tsx)按单件或经营批次选择经营月份。[期间服务](src/postgres-asset-accounting.ts)核对原接收、工单、租金、实付和处置，分列服务期、登记期和现金。先核对原成本分类，再凭实际付款行登记支出。月结保留当时明细，迟到更正登记到开放期间。导出另核权限和预览版本。数量库存缺少逐批履约时请从明细核对待归属金额。
- [管理折旧](src/asset-depreciation.ts)按营业日计提。批次实际交接当天起只计在册数量，按本版月额和当月数量日计算，计提期满时结清余分。首次登记的减值与残值只针对起点仍在册的数量。起点前已交接部分不补算净值。后续政策只承接在册净值。期间明细列出交接净值与在册净值，两者合计为该政策覆盖范围的账面价值。出售差额采用原售价减交接净值，保留原税口径，不计入租金或回本。已核实收按原款计，登记撤回修正原收款，退款按实际退款日扣除。
- [历史利用率](admin/catalog/AssetTimeReport.tsx)按营业月和型号查询单件、经营批次或地点数量池。一次查询覆盖至多 1,000 个对象和 12,000 个对象月，每页至多 100 行。分组按在册和实际出租的数量时长求比率，缺少历史时保留待核区间。[原区间明细和导出](src/postgres-asset-time-report.ts)复核首次查询的范围、时点和来源，发生变化时须重新查询。
- 拆并后从后继批次核对[原付款份额](src/postgres-operating-lot-handover.ts)。每行沿用原事件，金额只列本批份额，原批次及原额另列。实际退回按对应份额的余额登记，只承接部分时不能冲回整笔原支出。无法逐笔确定去向时保留原批次待核，原批次已结束时仅供追溯。
- 数量库存全部归还后，有权人员从[订单的原租金归集](admin/orders/OrderRentConfirmationPanel.tsx)核对每次交接，按凭证填写批次、数量和依据。每次归还可对应多个批次，分配合计须等于当次归还数量。[批次试算](src/postgres-order-lot-rent.ts)按实际持有与原计租区间重叠的时长乘以数量分摊原费用行。确认时复核批次生效期、同期其他订单和已处置数量。未确认前保留待归集，确认后另查原租金收退款。批号相同或可租余额相同均不能证明来源。
- 在[订单经营核对](admin/orders/OrderAssetAccounting.tsx)展开租金行，再展开对应的单件或批次，可核对每笔实收、实退和核销冲销的发生时间、登记时间及原流水号。[分笔计算](src/asset-cash-portions.ts)沿冻结的数量和计租时长，以累计分摊之差保留余分。已撤回的人工分配不参与分笔。冲销必须能核回原核销份额。逐件原额与逐笔发生额无法同时核平时保留已核总额，期间和回本提示待核。
- [原租金实收与实退](admin/orders/OrderRentCashPanel.tsx)中，单行自动归属读取 `status`，多行人工分配读取 `reconciliation.allocationStatus`。按每笔有效收款和退款的剩余金额核对。全部归属只说明本次可核的流水分配完毕，订单欠款仍查收付款。旧版未给出分配状态时保留原流水和归属记录。
- [数量清洁工单](src/postgres-work-order-cleaning.ts)提交处理结果后可分次验收。按已验收未恢复数量办理回库，仍须满足原缓冲期及关联作业限制。候补重新查货只认实际恢复的数量。断线后用原工单、动作和操作号核对结果。
- [期间汇总](src/asset-accounting-report.ts)按登记了经营档案的单件或批次分别查看，地点和型号按当前归属筛选。选择连续 1 至 60 个月，可核对实时、已结原版、已结含调整或按登记月查看。汇总按原币和税依据分列，缺口随原明细返回，待核金额不能作为完整利润。跨批次仅取拆并后的现存分支，已结束批次按编号单查。一次最多核对 100 个对象、1,200 个对象月，超过范围先缩小筛选。导出会再核完整范围的版本和权限。
- 在资产经营的[历史利用率](admin/catalog/AssetTimeReport.tsx)选择型号、营业月份和一种库存粒度。单件按实际交接地点分段。经营批次按各自生效区间统计，包含拆并前的原批次。数量池须指定地点。各单位的利用率按总出租数量时长除以总在册数量时长计算。缺履历、重复出租和零分母单独显示，可从对象月核对[原区间](src/asset-utilization.ts)。[汇总服务](src/postgres-asset-time-report.ts)读取至本次观察时点，翻页和导出带回原时点及版本，权限或来源变化后重新查询。
- [资产退出](admin/catalog/AssetExitsPage.tsx)从申请、审批进入原实物办理，交接前重新核对冲突。处置款单独核验。[退出服务](src/postgres-asset-exit.ts)保留原操作与处置凭证。
- [客户与员工入口](clients/waitlist.ts)可按整单查找供给。保存意向、同意联系、选定方案、获取正式报价和提交订单是独立动作。[候补后台](admin/orders/WaitlistPage.tsx)按当前客户和地点范围办理。通知机会不锁库存，外部送达依赖原渠道回执。遇到断线先按原操作号核对，只有原订单成功并关联来源才计为转单。
- [联合核对](admin/orders/WaitlistInsightPanel.tsx)要求同时具备候补、原报价、订单和经营读取权限。按原需求查最近一次缺件观察，区分需求行、所需数量与库存池缺量。多行共用一池时只计一次缺量。旧观察缺少单位或逐行证据时保留待核。原样恢复、采用替代、撤单、已归属租金和净现金分别沿[原始记录](src/postgres-rental-insight.ts)核对。

- [联合核对](admin/orders/WaitlistInsightPanel.tsx)按登记区间和截至时点展示转单、撤单、未撤单原金额和已核净现金。转单率包含后来撤销的订单。现金只合计能核回原流水的订单，须同时查看覆盖单数。逐件或逐批的实收、实退、核销冲销和净额按经营对象列一次。跨月租金另按服务月展示。晚于查询时点才登记的现金归属不计入当时的已核净现金。缺件按同一清单的库存池归并，每池保留首次和末次缺量。恢复取缺件后首次查到原清单整单可用的时间，替代成交和预计归还均不算恢复。

在宿主组合中使用仓库根目录的 `npm run dev:prepare` 核对包、HTTP 接口与数据计划。可从[授权清单](src/http-access-policy.ts)、[期间合同](src/asset-accounting-period.ts)和[候补合同](src/waitlist.ts)查看具体边界。

### 公共岗位与模型适配

原对话历史经 [useRentalHistorySource](admin/assistant/ai-operator/AgentWorkbenchChat.tsx) 提供本人列表、场景、经营空间及原轮次定位。最近、归档、草稿提示、翻页与打开前核对由[底座历史组件](../platform-admin/src/features/workbench/AgentConversationHistory.tsx)负责。旧宿主的历史入口复用同一组件。

[租赁岗位定义](admin/assistant/definitions.ts)和[原会话工厂](admin/assistant/index.tsx)通过[底座登记规范](../platform-admin/README.md#agent-contributions-v1)接入。销售、运输与工单由各自来源登记，租赁不替它们提供执行权。原租赁聊天沿[模型读取适配](admin/assistant/ai-operator/conversation-models.ts)使用公共模型选择逻辑，保留原准入和业务收据复核。

### 标准 Agent 工作能力

`@rental-os/rental-core/ai` 的 [createRentalStandardAiContribution](src/ai.ts) 提供订单查询、开业检查和租赁方案准备三个有版本的工作模板。模板复用原 `order_explanation`、`opening_diagnosis`、`quote_clarification` 场景及准确工具版本。订单查询和开业检查保留读取／分析；租赁方案准备还声明原报价保存、原报价结果读取、经审批建单和原订单结果读取，仍由现有服务和审批流程执行，选择模板本身不产生业务动作。

报价声明为草稿动作，沿原参数确认、Core当前配置／库存依据、原操作键及收据；建单声明为提交动作，原报价核验和人工Proposal批准是必经检查点，企业配置不能取消强制审批。工具收紧后不能继续对应新动作，保留写入工具时也不能移除其原结果读取工具。报价、选单、提案、批准和执行保持各自原语义，不开放设置或资金写入。使用原事务参加者的报价路径要求经营配置已经发布，不在参加者检查之前隐式初始化经营配置；普通手工配置／报价路径保留原行为。

原操作报价的服务端 `RentalQuoteTransactionScope` 可参加既有事实事务：在 Core 父锁前进入，持有至原报价保存和宿主末次复核结束。`beforePersist` 只在新报价插入前获得 Core 最终快照的独立副本；原报价重放不重复该回调。宿主不得借参加者重算金额、另开事务或绕过 Core 当前配置与库存依据。原业务仓储不依赖 AI；Agent 报价任务的完成见证由其原任务参加者保存，直接报价本身不推断任务完成。[原报价仓储](src/postgres-business-facts.ts) · [报价服务](src/postgres-business-runtime.ts)

固定包须显式声明 `entries.ai=dist/ai.js`，并包含该正式出口的实际构建文件。宿主提供原工具输入／输出校验、原模型政策和明确的原 Runner 资源上限；缺项或不同场景版本拒绝整组装配，不填默认额度。可用生产者见 [Rental Runtime 选择](../rental-legacy-ai-server/src/runtime/rental-standard-conversations.ts)，实际宿主与打包方式见 [API 接入说明](../../apps/rental-api/README.md#标准能力与原runtime配对)。

标准贡献登记 `original-task-plan / workflow` 成果，schema直接复用公共 `AI_ORIGINAL_TASK_PLAN_ARTIFACT_RENDERER`。真实载荷来自原TaskCenter `plans` 读口，包含准确Task水位、Run、planHash、步骤登记和原结果定位；这项声明不生成模型成果、运行计划、批准或业务收据。共享后台消费同一获权读取结果，保留原会话／Task及来源复核；其他Core可用自己的原计划读口登记同一公共schema，公共平台不内置Rental的业务规则。

模板按 `@rental-os/core-contracts/ai` 进入公共企业配置与本人目录。企业管理员仍须启用、分配并在模板范围内收紧；当前身份、业务对象／字段／地点、原计划、模型与预算以及每次工具执行继续取权限交集。安装声明不自动创建企业配置、会话、任务或模型调用。传统业务页面和原收据读取保持独立可用。

---

## 架构与版本兼容

Rental Core 只维护租赁业务自身的领域模型、原始 SQL 迁移、HTTP 控制器、后台页面贡献与客户端 SDK；公共账号、多租户、组织权限树、订阅期限、加密凭据及管理后台外壳完全复用 **[Zelo 公共底座](https://github.com/JinPen-G/Zelo)**。

```mermaid
flowchart TD
    Base["Zelo 公共底座 (platform-api / platform-admin / core-host)"] --> Contract["@rental-os/core-contracts 标准契约"]
    Contract --> Rental["Zelo Rental Core (src/manifest.ts)"]
    Rental --> Domain["领域服务与 HTTP 贡献 (src/)"]
    Rental --> Data["独立租赁 Schema 与原始 SQL 迁移 (prisma/)"]
    Rental --> AdminUI["管理后台页面贡献 (admin/)"]
    Rental --> Clients["四端消费 SDK (clients/ · 官网 / 企业门户 / 客户与员工小程序)"]
```

<a id="当前版本与兼容基线"></a>

### 已发行版本的历史兼容基线

以下对应固定独立源码 `bff93e81afbc9eb4d7e3b578cb26bb571393584f` 的已发行 `v0.2.1`，原 MySQL 8.4 已归档。当前同仓 PostgreSQL 17 源码与数据基线从[本包声明](package.json)及[数据接入](prisma/README.md)核定，不能把历史发行或配对实测改称 PostgreSQL 通过。

| 项目 | 当前值 / 要求 | 说明 |
| --- | --- | --- |
| **Core ID / 版本** | `rental` · `0.2.1` | 标准包见 [v0.2.1 Release](https://github.com/JinPen-G/Zelo-rental-core/releases/tag/v0.2.1) |
| **兼容 Zelo 底座** | `>=0.2.0 <0.3.0` | 已与 [Zelo `0.2.2`](https://github.com/JinPen-G/Zelo/releases/tag/v0.2.2) 完成正式 API/Web 配对 |
| **接入契约版本** | `>=0.1.1 <0.2.0` | 沿 `@rental-os/core-contracts` 标准清单校验 |
| **运行环境** | Node.js `>=22.12.0 <25.0.0` · MySQL 8.4（已归档） | 保留已发行版本的原环境 |
| **数据版本与迁移** | `dataVersion: 0.1.1`（2 份原始 SQL 迁移） | 含初始租赁表与 `0.1.13` 换货工作流 6 表；详参 [数据升级说明](prisma/README.md#迁移与历史) |
| **在线发现标签** | `zelo-core` | Zelo 后台 `/platform/core-packages` 直接检索发现 |
| **许可证** | MIT License | [LICENSE](LICENSE) |

> **版本与更名说明**：
> - `0.1.14` 恢复独立后台订单报价总额原主题样式，相对 `0.1.13` 无新增数据库迁移；`0.1.13` 新增六张换货工作流表，已有部署升级前需先应用追加迁移（详见 [prisma/README.md](prisma/README.md#迁移与历史)）。
> - 历史发行仓库已更名为 **`Zelo-rental-core`**，公开访问、克隆和问题反馈使用新地址。正式包和已安装部署锁保留 `https://github.com/JinPen-G/nativark-rental-core` 这一稳定来源身份。不要手改原锁；发现页因更名无法准备时，可将核过摘要的正式资产作为本地包准备。

---

## 当前开发源码与已发行版本

当前源码准备 Rental `0.2.2` 候选，兼容 Zelo `>=0.2.0 <0.4.0`，组合核验固定底座 `5a6bbbf7593414a122a060018cb1abd87f1c20bf`。新装公共 AI 采用数据发行 `0.2.4` / SDK `0.2.5`；旧 `0.2.0`、`0.2.2` 数据发行继续按各自原前置读取。候选尚未发行；根发现清单、生成指南与下表仍对应已发行 `0.2.1`，schema、原 SQL、数据版本和历史 Tag 均保持原字节。当前合同只接受三段数字版本，候选资格由固定来源与构建记录区分，不能凭版本号作为服务器放行。

正式 `v0.2.1` 包来自固定独立源码 `bff93e81afbc9eb4d7e3b578cb26bb571393584f`，根发现清单与包内清单字节相同。旧 `v0.1.14`、`v0.1.15` 及后续已公开资产继续保留。原包按 Zelo `0.2.1` 构建，现已通过 [Zelo `0.2.2` 正式 API/Web 配对](https://github.com/JinPen-G/Zelo/actions/runs/46033089029)：选择 `public-retention`，MCP 关闭，核对同锁产物并完成镜像内冒烟。独立 CI 的普通/双 Core 构建、新装登录和重启证据见[固定运行](https://github.com/JinPen-G/Zelo-rental-core/actions/runs/46024876440)。现有混合库迁移、授权桥接与线上切换仍需单独批准，本回执不代表已更新服务器。

源码变化包括新报价配置组合的同事务核验、客户建单来源参加者、库存与资产写入前重读、冷实例配置与历史订单/工单读取、日历原键比较、渠道权限投影及官网目录结构门禁。原页面布局、样式、Token及业务迁移不随本次补齐改动。

### 本批接入变化

Core 停用后，受控宿主可通过 `originalReceiptRead` 登记已有操作、回答和模型结果的只读核对入口。登记须来自实际 Controller/handler 的封闭集合，仅限已审定的 POST 缓冲或审计读取；请求字段不能选择此模式。入口绑定原请求正文摘要，原读取器继续核对 Task/Run、原操作键、对象归属和当前权限，返回前复验成员分配、业务绑定及物理可用性。新任务、批准、输入提交和模型派发仍拒绝；缺省不登记时不开放停用后的读取。[请求准入](src/application-access.ts)

**行业扩展默认未开通。** 单件资产经营档案和原始入库来源浏览使用订阅功能码 `rental.industry.asset-lifecycle`，由原版本与订阅的目录和租户权益控制；代码部署不会登记功能或授予租户权限。功能未登记、未生效或不适用于当前空间品类时，普通读取与修订均拒绝。开通后仍核原业务角色和数据范围。查询原收据继续校验原人、原资产与原操作键，不开放档案详情或新修订。原资产、库存作业、车辆运营和单规则营销沿原入口。[同事务权益读取](src/industry-entitlements.ts)

新报价的[配置组合依据](src/quote-configuration.ts)由报价服务捕获，在原事实事务内复核经营设置、商品与履约配置、价格计划、优惠、服务、日历、规则及不可变价格版本。[仓储组合](src/application-repositories.ts)通过 `postgres-business-facts` 正式出口的 `createRentalQuoteConfigurationReader` 复用同一配置仓储和调用方事务；自行装配事实仓储的宿主也须提供此读口。缺依据或读口时新报价不可保存，已有报价和原操作收据沿原历史事实读取，不重新采用当前配置。

[营销选择](src/discount-selection.ts)提供 `selectMarketingRule` 和 `single_rule_v1` 合同：在同一基础租金上评估方案公共条件及多条规则，只选择一条最低价结果。规则作用于共同命中的租金行，其余行保留原价，按整单租金比较；例如A600+B400，仅A九折，结果940。支持比例、固定减免、满减及每件完整租期的固定租价，后者按数量只乘一次并要求原单位/租期条件。报价保存完整方案/规则版本、逐行金额及策略修订；旧策略仍使用原选择器和历史快照。

`/api/rental/v1/marketing-plans` 提供读取、新建草稿，以及 `/:id/draft` 保存、`/:id/publish` 发布、`/:id/pause` 暂停、`/:id/end` 结束和 `/:id/history` 历史读取。编辑使用 `rental-os:marketing:edit`（兼容原营销/价格管理权），发布动作另需 `rental-os:marketing:publish`；页面准入不代替服务端复核。草稿、不可变发布版本和审计在原品类/空间锁事务中按 `expectedRevision` 提交，编辑草稿不改当前发布正文。见[仓储](src/postgres-marketing-plans.ts)与[开发数据迁移](prisma/README.md#迁移与历史)。

营销写入同时要求稳定 `operationId`（1～128位字母、数字、下划线或短横线），通过原 Rental 幂等账与同一业务事务登记结果。同键同请求返回原提交正文，同键不同请求拒绝；后继发布、暂停或结束不覆盖旧操作结果。应答未知时使用 `GET /api/rental/v1/marketing-plans/operations/:operationId?action=save_draft|publish|pause|end` 只读核对。它要求当前营销读取权限及原租户/空间，按当前操作者定位本人原操作，仅返回已提交的方案ID/修订、原账已提交的 `rejected` 结论或 `unknown`，无收据不证明可重发。该入口未开放停用Core后的额外善后权限；报价链启用仍按下文边界核定。

当前配置读取在原品类/空间锁及调用方事务中加载完整营销发布集合和空间策略；草稿不进入计价读模型。报价保存复核同一配置摘要，发布、暂停、规则或策略修订变化会使旧计算依据失效。旧适配没有提供观察时保持明确缺失，不等于已确认空集合；读取失败不回退缓存或原价。正式配置读取器须同时支持发布集合与策略观察。

`GET/PUT /api/rental/v1/marketing-pricing-policy`读取/显式切换当前空间的`legacy`或`single_rule_v1`，切换需要独立发布权、原`operationId`、`expectedRevision`及原因。未切换空间继续旧模式；新策略只影响之后的新报价：基础租金→一个营销方案的一条规则→原优惠券，不再追加独立会员租金/服务折扣，资格、非金额权益与保证金风控保留。原券的范围、门槛、封顶和营销兼容权益保持。切换的本人原收据由`GET /api/rental/v1/marketing-pricing-policy/operations/:operationId`在当前营销读取权限下核对，未知结果保持`unknown`。

原全租期重算消费[冻结的唯一营销规则](src/marketing-quote-history.ts)，为本次动作保存独立依据；独立新增时段继续原续租计价方式，不自动授予旧优惠。原支持的完整单行换货接入原规则、封顶及券的剩余额度，已履行段不改写，缺少完整联合来源的多行/后继情况仍拒绝自动推算。管理页面已接列表、规则草稿、发布历史、策略切换、同源只读试算与按营业日分组的活动日历；各端消费及完整页面验收仍须按实际环境核定。试算不产生下单凭据，日历不在页面重算命中或直接修改发布正文，见[商业后台](admin/commercial/README.md)。开发数据版本`0.1.3`追加空间策略及履历两表，旧方案/报价不回填、不自动转换；部署须固定兼容版本并核定增量迁移，见[数据说明](prisma/README.md#迁移与历史)。

营销条件同时支持方案公共/规则细分的活动有效期、下单时间窗、完整用租窗、营业日内时段、提前预订小时、领取/归还地点、原履约方式及认证分面。新报价冻结服务端计价时点与原受权地点/来源，历史复算不读取当前条件补证；旧开始时点限制保持原语义。活动日历可分别浏览三类时间窗，按营业时区裁剪跨日及夏令时。管理端仅采集条件及展示原计算结果，见[商业后台说明](admin/commercial/README.md)。

原客户预约来源通过服务器侧 `RentalOrderCreationParticipant` 参加同一次建单事务，在首个 Tenant 锁前取得来源会话权威，并在写入后复核原材料与自然期限；HTTP 请求不能提供参加者或批准。见[建单端口](src/order-confirmation-ports.ts)和[订单确认](src/postgres-order-confirmation.ts)。

客户端渠道从有效空间身份投影权限；没有有效空间身份时只核租户原集成管理权，不将其他空间页面回退为租户权限。见[权限投影](src/permissions.ts)。

完整原接入说明保留在[领域修复固定版本的技术导读](https://github.com/JinPen-G/Zelo-rental-core/blob/8902e4d8db920cf33fd54992ec2cb939150985f0/README.md#阅读路线)，新首页与各模块 README 继续作为当前入口。

## 快速接入与安装

安装、部署注册、租户授权与成员分配在 Zelo 中各自独立办理，无需改动底座源码。完整原理见 [Core 接入指南](../core-contracts/README.md) 及 Zelo 主仓的 [五步快速接入手册](https://github.com/JinPen-G/Zelo/blob/main/packages/core-contracts/README.md#五步快速接入)。

### 方式一：在 Zelo 管理后台在线发现安装

1. 启动兼容版本的 [Zelo 零 Core 底座](https://github.com/JinPen-G/Zelo#3-方式-a启动纯净零-core-公共底座推荐)，使用 SaaS 管理员账号登录。
2. 进入 **`/platform/core-packages`（Core 包管理）→「发现 Core」**，搜索 `rental` 或直接输入 `JinPen-G/Zelo-rental-core`。
3. 查看固定提交清单、兼容范围与 Release 资产 SHA-256 摘要，确认「准备候选」。发现页若提示仓库来源不一致，请下载同版标准包、核对摘要并使用本地包入口。
4. 按 [Rental 独立 API 宿主说明](../../apps/rental-api/README.md) 核对部署锁、适用迁移与启动条件。已有混合库须先完成原账桥接。
5. 由 SaaS 管理员在 `/platform/core-access` 为目标租户开通 `rental` Core 授权，再由租户管理员在 `/settings/member-cores` 为成员分配角色即可使用。

### 方式二：通过 CLI 核验固定发行

在 Zelo 源码根目录构建 `@rental-os/core-contracts` 后，可直接以只读方式核验指定版本发行并准备待部署候选：

```bash
npm run build -w @rental-os/core-contracts

# 1. 通过 zelo-core Topic 发现公开仓库
node packages/core-contracts/dist/github-release.js discover rental

# 2. 读取仓库固定清单与发行状态
node packages/core-contracts/dist/github-release.js repository JinPen-G/Zelo-rental-core --releases

# 3. 锁定指定版本 Release 元数据与 SHA-256 摘要
node packages/core-contracts/dist/github-release.js inspect JinPen-G/Zelo-rental-core rental <版本>
```

---

## 使用与构建

Rental Core 的源码开发与编译依托包含所选 Zelo 底座支持提交与本仓库的组合开发工作区。核心入口与工具链如下：

- **服务端装配**：通过 `@rental-os/rental-core/http` 的 `RentalHttpModule` 与 [完整应用工厂](src/application.ts) 接入独立宿主（详参 [Rental API 宿主导读](../../apps/rental-api/README.md)）。
- **管理后台装配**：前端宿主调用 [统一页面贡献](admin/index.tsx) 的 `createRentalAdminContribution(version, contexts)` 即可挂载全套租赁业务页面，自动复用 Zelo 外壳与权限上下文。

- **独立数据与迁移**：通过 [数据发行模块](src/data.ts) 与 [Prisma 数据接入](prisma/README.md) 组合独立模型与原始 SQL 迁移（支持无 AI `rental` 162 模型与含 AI `rental-ai` 248 模型两种组合）。

标准宿主的 [范围解析](src/platform-host.ts) 在独立只读事务内使用公共主体和 Core 授权共享锁，核对原空间成员、完整部署观察及绑定后再次复核当前会话和空间。该路径不写入、不跨外部调用持锁；空间首次绑定、配置更新、业务提交与原收据仍沿各自原事务和权限，不因工作台读取变更。会话权限投影同样通过原认证仓储的显式共享模式完成。

[工作台待办](src/http-core.controller.ts)分别核对订单和养护工单权限。[PostgreSQL 事实仓储](src/postgres-core-facts.ts)按可见订单投影待办字段和生效续租，养护只读取待处理和待验收的工单并核对管控来源。履历、派工和原收据可按工单编号限定查询。旧适配仍可提供完整列表和逐单续租。

[待办聚合](src/workbench.ts)与调用方共用退款候选条件，已入账的订单变更负差额也须核实多收余额。[资金服务](src/postgres-funding.ts)每批至多读取 128 张可见订单，在一致快照中读取现金余额所需字段。企业核销、历史模拟流水和开发环境零流水订单沿原逐单读口，企业订单继续单独锁定。失败通知只关联到当前可见订单，返回前复核本次身份与空间。

[资产事实](src/postgres-core-facts.ts)可按本次涉及的资产编号进一步缩小可见范围。资产履历与在途调拨在同一快照读取，部分归还只为缺少商品编号的旧分配补读资产。提货和交付能力复核各自重读当前资产。[改配](src/postgres-allocation.ts)按原事务分批核对其他订单占用，遇到历史编号无法精确对应时逐件确认。

[库存核算](src/postgres-core-runtime.ts)只在同一份事实、同一地点和租期内复用型号容量。每次报价组合单独归集合并需求，落单按原锁重新读事实。[排班](src/postgres-asset-schedule.ts)按当前页组织单件明细，全部可见的库存和预占参与容量统计，同车管控和在途区间先合并再与预占一起计算峰值。

[商品依赖读取](src/quote-inventory-basis.ts)按请求的型号和逐层发现的套装组成合读，单型号和旧仓储仍可逐项查询。报价冻结全部组成，可用量只取必选组成。每次核对至多 100 个型号，每个型号至多 256 个组成，缺项、重复、超限或归属变化时停止。保存报价和落单复核沿用原事务和工作空间锁。

在已准备好的开发工作区根目录中，显式指向宿主生成的 Prisma Client 声明即可单独编译与检查本包：

```powershell
# PowerShell（Bash 下使用 export RENTAL_PRISMA_CLIENT=...）
$env:RENTAL_PRISMA_CLIENT = (Resolve-Path 'apps/rental-api/generated/client/index.d.ts').Path
npm run build -w @rental-os/rental-core
npm run lint -w @rental-os/rental-core
```

### 源码开发工作区

以下保留迁入前独立仓的固定来源流程，原清单、构建锁和工作流指向同仓迁入来源 `0dc7ec61e7f3bd758f873c6eb75ad14a89f25853`。当前同仓日常开发使用[根开发入口](../../README.zh-CN.md#同仓开发-rental-与-crm)；历史资料中的 `workspace/` 和双仓工具不是本包当前目录。

准备两份 Git 检出和底座已有的锁定 Node 依赖，选择包含双仓工具的底座提交与独立 Rental 提交。下面两个 SHA 都填写完整的 40 位提交值，输出使用尚不存在的 `.tgz` 路径。

```sh
node tools/prepare-workspace.cjs --framework-repo "<底座目录>" --repository https://github.com/JinPen-G/Nativark --framework-commit "<底座完整SHA>" --core-commit "<Rental完整SHA>" --profile domain --out "<新归档路径>"
```

开发快照可使用未打 Tag 的已提交源码。正式标准包继续通过底座的 `scripts/verify-rental-distribution.cjs --portable` 核对版本 Tag、发行来源、实际构建字节与归档摘要。旧 Tag 的根目录布局仍可读取，运行部署继续使用正式部署锁。

独立源码路径由 [rental.source.json](https://github.com/JinPen-G/Zelo-rental-core/blob/0dc7ec61e7f3bd758f873c6eb75ad14a89f25853/rental.source.json) 声明。`domain` 选择领域包，`host` 加入[普通业务 API](../../apps/rental-api/README.md)、[后台](../../apps/rental-admin)和 [Web 会话](../../packages/web-client/src/index.ts)，`full` 再加入[官网](../../apps/tenant-website)、[企业门户](../../apps/enterprise-portal)、[客户小程序](../../apps/miniprogram)和[员工小程序](../../apps/staff-miniprogram)。应用在组合工作区构建，原页面与设计规范保持。新装开发在带宿主的范围显式加 `--fresh-ai`，需要 MCP 数据计划时再加 `--mcp`；当前开发数据 `0.1.5` 分别使用完整的 22/27 条迁移，旧发行保留原固定链。使用各自空库与原迁移账，旧库不能换锁直接采用。缺少真实 MCP 授权来源时不发布业务入口。声明缺件会中止，不从 Zelo 的旧业务目录补件。

归档内的 `development.workspace.json` 记录两仓提交、文件来源和摘要。组合从固定底座锁及[独立构建依赖锁](https://github.com/JinPen-G/Zelo-rental-core/blob/0dc7ec61e7f3bd758f873c6eb75ad14a89f25853/workspace.build-lock.json)核外部依赖；官网和企业门户仍使用各自锁定的 TypeScript，重叠固定依赖冲突直接拒绝。此文件供组合工具消费，解包后以生成的 `package-lock.json` 执行 `npm ci` 和 `npm run check:types`。构建不需要旧业务测试、私有资料、环境文件或作者生成物。

旧 Shared 与 AI 兼容源码由本仓的 `workspace/packages/{shared,ai-native-server,ai-native-admin,ai-native-data}` 承接。[来源清单](https://github.com/JinPen-G/Zelo-rental-core/blob/0dc7ec61e7f3bd758f873c6eb75ad14a89f25853/rental.source.json)的 `compatibility` 项记录原 Zelo 完整提交、目录和文件集摘要；准备工具逐项核对，缺件或字节变化即停止。Shared、原后台和所需数据读口随普通组合选择，旧服务端只随显式 AI 选择。这些固定快照保持旧出口与业务行为，不自动跟随底座的公共 SDK 更新。

显式公共保留组合仍从同次固定 Zelo 源编译公共服务端 `0.2.1`，仅供 `rental-ai-adapters` 解析；旧宿主继续解析本仓的 `0.1.0`。新装公共 AI 数据也从固定 Zelo 源生成，旧数据兼容包 `0.1.1` 保留原读口与历史迁移。更新兼容快照须同时核原调用者、来源摘要与依赖锁，不能改历史 SQL 或拿新 initial 替代旧账。新清单须搭配已支持 `compatibility` 角色的 Zelo 工具提交；旧工具会拒绝该角色。

在 `full` 组合中，四端分别使用 `npm run build:tenant-website`、`npm run build:enterprise-portal`、`npm run build:miniprogram` 和 `npm run build:staff-miniprogram`。官网和企业门户的开发入口为 `npm run dev:tenant-website`、`npm run dev:enterprise-portal`。各端仍须满足原构建前置和部署锁校验。

[独立开发 CI](https://github.com/JinPen-G/Zelo-rental-core/blob/0dc7ec61e7f3bd758f873c6eb75ad14a89f25853/.github/workflows/development-ci.yml) 使用工作流中固定的 Zelo 提交，编译本次 Rental 提交的普通 API、后台和四端。报告记录两仓来源、依赖锁和编译产物摘要，只用于开发验证；正式发行仍须按下节准备固定版本、部署锁和运行产物。

要在本地运行普通 API，使用含 `--development` 入口的固定 Zelo 工具生成[开发运行包](../../apps/rental-api/README.md#固定双仓普通开发运行包)。该历史固定包使用其原 MySQL 8.4 空库（已归档），不能当作当前 PostgreSQL 17 包启动；它不适用于已有库升级，也不能进入正式部署。后台和四端由同一对固定提交准备。

#### 运行原 Core 回归

在准备命令中选择 `--profile full --with-tests`，并使用支持该选项的固定 Zelo 提交。此选项只接受开发模式，加入 [test](test) 中七份原材料、固定底座的离线守卫和工单示例；企业门户仍从本仓读取。默认开发组合与正式发行不携带测试。

[源码清单](https://github.com/JinPen-G/Zelo-rental-core/blob/0dc7ec61e7f3bd758f873c6eb75ad14a89f25853/rental.source.json) 的 `verification` 还登记了 [workspace/tests](../../tests) 和 [workspace/scripts](../../scripts)。显式开发组合将它们按固定独立提交的原字节投影到根 `tests/`、`scripts/`，每个文件的来源与摘要写入 `development.workspace.json`。材料不能覆盖底座构建脚本或离线守卫，也不会自动加入测试命令。

这些迁入材料包含业务回归、辅助 fixture 和历史运维脚本。运行单项前需核对它实际需要的 helper、宿主与数据库；迁入本身不表示所有入口已经适配完成。仍针对完整旧组合的入口以固定 Zelo `46db0945dee92ac916f7265e95948943fc8b641d` 保留，报价、资金、企业与批准等当前业务回归继续接独立宿主，不以历史版本代替当前验证。

解包后按[宿主构建说明](../../apps/rental-api/README.md)准备同版所选 Prisma Client，执行 `npm run build`，然后运行 `npm run test:rental`。该入口先执行四份编译产物用例，再串行运行两份 legacy 用例；也可分别运行 `test:rental:dist`、`test:rental:legacy`。原断言覆盖响应缓冲、页面出口、支付回调、撤权后的原结果及存量授权接管，使用明确的离线行存储，不连接数据库或供应商。

两份 legacy 用例共用 `output/.tmp/rental-lead-participants`，各自核对归属并在退出时清理，已有目录会拒绝覆盖。不要并行启动它们。准备命令只带入材料，不自动运行测试，也不安装依赖或迁移数据库；来源与用例清单记录在 `development.workspace.json.verification`。

#### Rental 与工单双 Core 示例

沿上述命令改用 `--profile multi-core`，并选择已支持此范围的固定 Zelo 提交。该工作区从本仓读取[双 Core API](../../apps/example-multi-core-api/README.md)和[双 Core 后台](../../apps/example-multi-core-admin/README.md)，从 Zelo 读取工单示例包。两端使用同一份含 Rental／工单的固定部署锁及对应标准包。这个范围只用于普通开发，旧双 Core AI 与原宿主测试使用下列固定历史版本。

#### 原宿主和四端测试

继续验证旧单仓断言时，单独检出[完整历史提交 `46db0945…`](https://github.com/JinPen-G/Zelo/tree/46db0945dee92ac916f7265e95948943fc8b641d)，用该检出的锁准备依赖，别把旧四端目录复制回 Zelo 主线。在旧检出根运行 `npm run test:tenant-website-resolve`、`npm run test:miniprogram` 或 `npm run test:staff-miniprogram`；两个小程序命令会先编各自的包。

其余[原端侧测试](https://github.com/JinPen-G/Zelo/tree/46db0945dee92ac916f7265e95948943fc8b641d/tests)也在同一检出执行：`enterprise-consumers` 及 AI 离线用例沿该版守卫与专用输出目录，读 `dist` 的用例先用该版 `build:legacy` 或所需小程序构建准备产物。原 `scripts/ai-native-b14-offline.cjs` 和 `scripts/generate-inspection-wire-schemas.cjs --check` 亦用该版复核。旧测试结果只证明旧组合；当前 Rental 的六份 Core 用例使用上面的显式开发验证组合，四端从 `full` 组合构建。

原宿主的 [16 份测试与案例](https://github.com/JinPen-G/Zelo/tree/46db0945dee92ac916f7265e95948943fc8b641d/apps/rental-api/test)在同一历史检出运行。包、双 Core 和恢复案例用 `node --no-compilation-cache tests/rental-host-package.test.cjs`；AI HTTP、知识、模型设置和任务案例由 `node --no-compilation-cache apps/rental-api/test/ai-composition.test.cjs` 统一调用。生命周期、文件清理与客户端请求等独立 `.test.cjs` 入口沿各文件说明；`openapi.test.cjs` 先准备该版 Rental API 编译产物。保留原断言和原测试用锁，不将历史结果用作当前双仓运行证据。

### 标准包发行

打包独立可分发的标准 Core `.tgz` 资产（含 `core.manifest.json`、编译入口、可移植 OpenAPI、`CORE_GUIDE.md`、`README.md`、`LICENSE` 与原始 SQL 迁移）及生成 `SHA256SUMS`：

```bash
# 1. 生成可移植标准 Core 发行包
node scripts/verify-rental-distribution.cjs --portable \
  --build-repo <Zelo底座Git目录> \
  --commit <构建SHA> \
  --platform-commit <底座SHA> \
  --source-repository https://github.com/JinPen-G/Nativark \
  --core-repo <Zelo-rental-core本地Git目录> \
  --core-commit <版本Tag对应的完整SHA> \
  --out <输出目录/rental-版本.tgz>

# 2. 按需打包独立 Linux Docker 宿主运行上下文（AI 可选 disabled / enabled）
node scripts/package-rental-host.cjs \
  --ai disabled \
  --deployment <原prepared部署目录> \
  --platform-package <固定底座.tgz绝对路径> \
  --rental-package <完整固定Rental包目录> \
  --client <apps/rental-api/generated/client/index.d.ts> \
  --platform-client <apps/platform-api/generated/client/index.d.ts> \
  --output <输出宿主归档.tgz绝对路径>
```

发布新版本时：在仓库创建对应 `v<版本>` Tag，将 `rental-<版本>.tgz` 与 `SHA256SUMS` 上传为正式 GitHub Release 资产，并同步更新根目录 `core.manifest.json` 与 `CORE_GUIDE.md`，确保仓库已打上 **`zelo-core`** Topic。

---

<a id="阅读路线"></a>
## 仓库结构与阅读路线

```text
Zelo-rental-core/
├── core.manifest.json          # 标准 Core 发现清单（ID、版本、兼容范围、权限、迁移与资产列表）
├── CORE_GUIDE.md               # 随包生成的底座五步接入与 Agent 协作指南
├── package.json                # @rental-os/rental-core 包声明与细粒度正式子出口
├── prisma/                     # 独立租赁 Prisma Schema 与原始 SQL 迁移链
├── src/                        # 领域服务、PostgreSQL 仓储、HTTP Controller、OpenAPI 贡献与打包工厂
├── admin/                      # 管理后台页面贡献（商品、订单、定价、会员、工作台、对账、AI 助手等）
├── clients/                    # 面向租户官网、企业门户、客户与员工微信小程序的四端消费 SDK
└── test/                       # Core 合同、历史授权准备与接管等离线回归测试
```

### 模块导读入口

可选通用客户端适配见[客户与员工 contribution](clients/contribution/README.md)：普通客户本人订单取消、员工订单服务开始，复用原会话、当前权限和原操作收据；合同固定版本及宿主条件在该说明中维护。

| 模块分层 | 核心目录与说明入口 |
| --- | --- |
| **数据与迁移** | [Prisma Schema 与迁移升级说明](prisma/README.md) · [数据发行与迁移摘要](src/data.ts) |
| **应用与领域核心** | [完整应用组合](src/application.ts) · [HTTP 模块装配](src/http.module.ts) · [清单工厂](src/manifest.ts) · [标准包工厂](src/package.ts) |
| **管理后台页面** | [后台总览](admin/README.md) · [统一页面贡献](admin/index.tsx) · [浏览器会话与装配](admin/browser/README.md) · [商品与资产](admin/catalog/README.md) · [订单履约](admin/orders/README.md) · [定价营销](admin/commercial/README.md) · [会员与企业](admin/membership/README.md) · [经营工作台](admin/operations/README.md) · [品类与规则治理](admin/governance/README.md) · [养护工单](admin/work-orders/README.md) · [履约地点](admin/locations/README.md) · [能力治理](admin/capabilities/README.md) · [渠道配置](admin/channels/README.md) · [开业配置](admin/setup/README.md) · [支付对账](admin/payment-reconciliation/README.md) · [AI 助手](admin/assistant/README.md) · [任务中心](admin/task-center/README.md) · [桌面端授权](admin/agent-desktop/README.md) |
| **多端消费 SDK** | [租户官网数据 SDK](clients/website/README.md) · [完整租户官网 UI](clients/website-ui/README.md) · [企业客户 SDK](clients/enterprise/README.md) · [企业客户门户 UI](clients/enterprise-portal/README.md) · [客户小程序 SDK](clients/miniprogram/README.md) · [员工小程序 SDK](clients/staff/README.md) |

---

## HTTP API 文档

订单详情的经营核对使用 [AssetAccounting](src/asset-accounting.ts)，由 [订单租金仓储](src/postgres-order-rent-confirmation.ts) 在同一事务内核对原报价、租金分摊、原收退款、企业逐笔核销和冲销。[期间分配](src/asset-accounting-projection.ts) 先分整个已确认份额，再按经营时区展示服务月与登记月。两种月份不能相加。费用和现金分别核对，未归集金额及依据不足的期间单列。原接口继续可用。

提前归还后，只有原单能证明核减对应唯一一行已归属租金，且有原归还入账或审批时间时，经营核对才列出带 `reductionCode` 的负向行。核减沿原件的计租权重冲减服务月，按实际入账时间列入登记月。现金仍按原资金流水归属，核减行没有独立的退款流水。多项费用无法拆分、旧记录缺日期或冲减超出原份额时，可从其他费用查到待核原件。

读取 `GET /api/rental/v1/orders/{id}/original-rent-attribution/accounting` 需要资产经营权益、订单与资产范围、收益及财务读取权限。原件不全时按具体缺口查原订单、确认分摊或核对现金流水。范围变更后重新打开，不能从部分可见的资产反算其余金额。

正式出口 `@rental-os/rental-core/http-openapi` 导出 `createRentalOpenApi()`，返回符合 Zelo `CoreOpenApiContribution` 规范的 `paths` 与 `schemas`（统一使用 `rental.` 命名空间，覆盖业务操作与 Schema），由宿主通过 `composeCoreOpenApi` 与公共底座文档组合并通过 `GET /api/openapi.json` 提供。

- **同源实现**：[HTTP OpenAPI 贡献](src/http-openapi.ts) · [操作定义](src/http-openapi-operations.ts) · [Schema 聚合](src/http-openapi-schemas.ts) · [规范可移植路径](src/http-portable.ts)
- **离线导出完整 OpenAPI JSON**：

```bash
node -e "const { createRentalOpenApi } = require('@rental-os/rental-core/http-openapi'); process.stdout.write(JSON.stringify(createRentalOpenApi(), null, 2))"
```

所有业务接口均复用 Zelo 公共身份鉴权与租户/空间范围守卫，写操作保留原事务边界、幂等键与原操作收据（`unknown` 结果仅核对原操作收据，绝不盲目重发）。

---

## 历史与业务收尾

- **原租户七分区设置**：`GET /api/platform/system-rules` 和 `PUT /api/platform/system-rules/:sectionKey` 由[原工作空间 Controller](src/http-workspaces.controller.ts)接入[兼容应用](src/application-system-rules.ts)。保留 `memberRegister`、`memberPoints`、`fleetMaintenance`、`fleetCleaning`、`calendarFixed`、`calendarSpecial`、`push` 的原分区替换规则，其中两个会员入口都替换整个会员分区。仍须当前租户的 `system:params:manage` 或原管理员授权、Rental 开通和成员分配；SaaS 管理员不可调用。保存沿原生效版本，在同一租户事务中合并并记录审计；其他分区和历史 AI 存储不变，响应屏蔽旧 AI 字段，不接受旧密钥写回。


Rental Core 为存量租赁租户切入 Zelo 标准 Core 授权体系、以及 Core 停用后的善后只读核对提供了严格的服务端接点：

- **存量授权只读对照与单项接管**：通过 [存量授权准备](src/legacy-access-preparation.ts)（`/legacy-access-preparation`）在只读快照中核对原租户、空间与角色映射，再经 [单项接管](src/legacy-access-adoption.ts)（`/legacy-access-adoption`）在原管理事务中逐项补齐租户授权、成员分配与范围绑定，保留原操作键收据与审计（回归用例见 [preparation 测试](test/legacy-access-preparation.test.cjs) · [adoption 测试](test/legacy-access-adoption.test.cjs)）。
- **停用后的受控原收据读取**：当 Rental Core 停用阻止新业务写入时，受控宿主可按 [请求准入](src/application-access.ts)、[善后声明](src/application-recovery-policy.ts) 与 [当前权威](src/application-recovery-authority.ts) 仅开放封闭集合内的历史订单、资金凭证、文件证据与原操作回执核对，确保在途业务与历史审计完整可追溯。

---

## 以 Rental Core 为参考，共建行业 Core 生态

Rental Core 是 Zelo 生态中的**第一个官方样板**，证明了复杂垂直行业系统完全可以作为独立 Core 插件优雅地构建在 Zelo 公共多租户底座之上。

**我们非常欢迎各行业的开发者、独立团队与软件服务商加入 Zelo 生态**，以 `Zelo-rental-core`（复杂业务参考）和 [Example Tickets Core](https://github.com/JinPen-G/Zelo/tree/main/packages/example-tickets-core)（轻量最小参考）为蓝本，打造更多垂直行业 Core 业务包（如 CRM、ERP、WMS、TMS、预约、教培、医疗、设备运维、门店连锁等）：

- **一键进入生态发现**：将你的公开业务 Core 仓库添加 GitHub Topic **`zelo-core`** 并发布标准 `.tgz` Release，即可被全球所有 Zelo 底座后台直接检索发现。
- **MIT 友好，支持商业化扩展**：Zelo 公共底座与本仓库均采用宽松的 **MIT License**。你可以基于 Zelo 开源基础版行业 Core 积累社区，同时**自由售卖自有业务包的高级扩展功能、行业插件、多端客户端、外部系统连接器或企业级私有化交付服务**，拥有完全自主的许可与定价权。

---

## 许可证与参与贡献

- **开源协议**：本项目自有源码与文档采用 **[MIT License](LICENSE)** 开源，允许自由使用、修改、分发和商业使用（保留原版权与许可声明即可）。第三方前端参考归档与组件保留各自原始许可文件。
- **参与贡献**：欢迎提交 Issue 与 Pull Request 改进 Rental Core，或前往主仓库 **[JinPen-G/Zelo](https://github.com/JinPen-G/Zelo)** 参与公共底座建设与交流；提交新业务 Core 时可结合 [Core 接入指南](../core-contracts/README.md) 中的开发与 AI Agent 协作模板快速起步。
- **相关仓库**：[Zelo 公共底座](https://github.com/JinPen-G/Zelo) · [Zelo 平台官网](https://github.com/JinPen-G/Zelo-website)

该工厂可显式注入原租户 `tenantPrincipals`，供返回的只读 `memberObject` 核普通成员当前会话；缺失时拒绝读取，不使用工厂的自动化管理 `principals` 替代。`RENTAL_MEMBER_ORDER_PROJECTION_V1` 提供状态、完成时间、原起止时间、实际租赁起点、当前生效结束时间和承运归还时点，沿原空间成员、订单权限、地点/dataScope读取，空值原样保留，不推导费用或续租资格。成员当前引用使用订单 `updatedAt`，原完成事件仍使用 `completedAt`。CRM续租消费者只读取显式映射中的订单，每次送模或交接前重核双方读权与原来源摘要；该服务接点本身不授予后台执行权。
