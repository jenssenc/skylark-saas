# Rental 养护工单页面

本模块提供养护工单列表、看板、详情、历史、归还处置及原操作表单。页面通过公共 `CorePage` 声明主操作，表单通过 `useCoreForm` 共用确认与原生提交。HTTP、权限和经营空间来自宿主当前会话。前端入口的同伴依赖按原宿主版本声明为可选，领域总出口不会加载 React、后台或 PostgreSQL 适配。

## 接入

从 `@rental-os/rental-core/admin/work-orders` 导入 `createRentalWorkOrdersAdminContribution`，传入发布清单的实现版本，以及返回 [RentalWorkOrderPageContext](<page-context.ts>) 的宿主 Hook。将结果与同版本清单交给公共 `registerCoreAdminPages`，菜单、标题和详情父级共同读取 [页面声明](<pages.ts>)。宿主只读取菜单/路由时从 `/admin/work-orders/pages` 导入，避免提前加载页面及看板；原营运菜单、路由和面包屑沿同一声明投影，兼容权限码与页面入口共用同一映射。

宿主 Hook 提供以下当前事实。

| 字段 | 来源与用途 |
| --- | --- |
| `api` | [createRentalWorkOrderApi](<client.ts>) 消费宿主唯一认证请求，保留 `/rental/v1` 方法与载荷 |
| `scopeKey`、`currentScopeKey` | 当前租户、成员、经营空间及权限快照，隔离查询与浏览器看板排序，并核对旧手势 |
| `operationScopeKey` | 从已验证会话生成的租户、经营空间和账号稳定键，用于刷新后的原操作定位；会话变化仍由 `currentScopeKey` 核验。缺失时独立养护创建不可用 |
| `permissions` | 当前维护、验收、订单读取及库存恢复权限，标准宿主同时核 Core 授权、成员分配和就绪 |
| `openOrder` | 由本宿主已登记订单页面生成的受控导航 |

页面标识为 `rental:work-orders` 与 `rental:work-order-detail`。标准登记生成 `/cores/rental/work-orders` 和带 `workOrderId` 的详情路径。详情引用列表作为父级，当前受权工单的 `workNo` 提供动态标题。列表及详情动作使用宿主同一语言目录，切换语言时保留原按钮文案。

列表页签、刷新和视图切换保留原 `viewBar` 与 `Space` 布局；刷新通过 `CorePageActions` 的正文插槽呈现，继续使用公共动作驱动。“新建工单”保持顶部主操作及原图标。详情“派工”和“取消工单”沿原 `tools` 插槽呈现，“开始处理”“提交验收”“验收”按原状态进入主操作区，返回列表使用正文起点的 `navigation` 插槽。

[原营运宿主薄适配](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/apps/admin/src/features/rental-core/MaintenanceWorkOrdersPage.tsx>)保留 `/rental/work-orders`、详情深链接和 `tab=history`。它读取原 `rental-core:maintenance:view/manage/review`、`rental-os:order:view` 与库存恢复权限，将原会话代次和路由对象交给公共页面边界。页面登记负责定位，实际使用权沿当前会话与服务端核验。

## 源码路线

| 入口 | 职责与直接消费者 |
| --- | --- |
| [index.tsx](<index.tsx>)、[pages.ts](<pages.ts>) | 受控组件贡献、菜单、双语页名和详情父级，供宿主注册 |
| [MaintenanceWorkOrdersPage.tsx](<MaintenanceWorkOrdersPage.tsx>) | 原列表、详情、归还处置、分批清洁和操作表单，供标准贡献和原宿主共同消费 |
| [WorkOrderBoard.tsx](<WorkOrderBoard.tsx>)、[看板策略](<workOrderBoardPolicy.ts>) | 将受权工单映射到公共看板，手势请求原派工、开始、提交、验收或取消动作 |
| [client.ts](<client.ts>) | 工单、关联库存处置、分批清洁及原收据使用同一宿主请求工厂 |
| [HTTP 入口](<../../src/http-core.controller.ts>) → [应用接点](<../../src/http-applications.ts>) → [原核心服务](<../../src/postgres-core-runtime.ts>) → [事实仓储](<../../src/postgres-core-facts.ts>) | 原 Guard/ALS 身份、租户/空间/地点与资料范围、工单状态和库存事务 |

公共 [UI 出口](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/packages/platform-admin/src/components/ui/index.ts>) 提供原列表、详情栈、表单、浮层及看板。[CorePage](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/packages/platform-admin/src/core/CorePage.tsx>)负责当前页操作，[useCoreForm](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/packages/platform-admin/src/core/useCoreForm.ts>)负责真实提交、等待、失败及草稿快照。看板素材与构建适配的来源见[公共看板说明](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/packages/platform-admin/src/components/kanban-board/SOURCE.md>)。

## 交互与验证

列表、看板、详情和历史沿原查询及刷新入口读取。查询传递原 React Query 取消信号。派工候选按当前地点读取，目录失败保留工单本身。确认与表单提交复用同一个 `useCoreForm.submit`，字段校验结束后再次核对原弹窗、目标和会话。成功沿原刷新与退出时序处理，失败保留输入。

操作成功或冲突失败后，原刷新同时覆盖工单履历、资产详情/状态历史、该资产工单及排班，等待刷新完成后再反馈；不同会话或已卸载页面的迟到结果不刷新或关闭当前表单。失败保留输入和独立创建的原操作引用，不把重读当作重试命令。详情展示原创建、开始、提交及最近结论时点，缺时点明确未记录；原结论字段也用于取消，不据此宣称已通过验收，不从状态补造历史时间。

历史读取先核当前工单在原经营空间及资料范围内可见，再按该工单的原日志标识查询最近200条记录；同空间其他工单的活动不占用这200条名额。时间相同的记录按原稳定标识排序，不据此重写或推断事件因果。

新建表单支持归还处置或独立资产二选一。独立养护通过 `GET /rental/v1/work-order-assets` 获取当前资料范围内的最小资产投影，不授予完整资产资料读取权；`POST /rental/v1/work-orders` 提交 `assetId`、`operationId`、原工单类型及原因。独立创建在原幂等事务内核对资产、处理人、已有分配及未分配预约容量；普通养护不覆盖已有订单冲突。

从资产或排班进入时，列表用 `assetId` 定位同一资产的工单与归还处置；详情、历史及返回列表保留该定位。有创建权限的操作人员点击“新建工单”后，原表单切至独立养护并带入资产，仍须当前受权候选和可用状态核定；加载、失权或状态变化不允许提交，也不会自动改选其他资产或执行创建。工单详情的排班入口另核资产页面权限。查询参数、卡片和工单读取权均不代替创建权限，原操作号、未知结果恢复及服务端库存冲突检查保持。

[独立创建恢复](manual-creation.ts)在发送前将原操作号和资产标识写入浏览器存储，不保存原因、附件或凭据。关闭、刷新及重新登录后，同一租户/空间/账号仍可核对；会话、权限或范围变化后的旧请求不能清除引用或导航。Web Locks 保持多页面互斥，存储不可用、损坏、被占用或缺少该浏览器能力时，阻止新的独立创建，原归还处置流程不受影响。原键未核清前仅提供只读回查，关闭弹窗、超时和查无收据均不会换键重发，也不自动重放认证失败的创建请求。

`GET /rental/v1/work-order-creation-receipt?assetId=...` 携带原 `Idempotency-Key`，复用 `work_order.create_manual` 幂等账。需要当前 Core 准入与 `rental-core:maintenance:view`，并核原创建者、当前租户/空间及原工单地点/本人范围。返回 `RentalWorkOrderCreationReceipt`：`committed` 只含原操作号、资产与工单标识，工单后继状态从现有详情读取；`unknown` 表示尚无可确认收据，不证明未创建。权限撤回或事实不符时拒绝返回，浏览器继续保留原引用。该读口不新增停用后的善后权限或独立业务账。

独立来源沿原派工、开始、提交和验收流程。取消只结束工单，保留维护限制；验收通过后，仅在没有其他工单、归还隔离或有效分配，并且最新状态来源仍可追溯到已验收的独立工单时，解除这组工单施加的隔离。手工停用、检查与其他来源不会被覆盖。此入口暂用于立即开始、等待实际验收的养护；计划区间、延期与紧急停用另沿车辆管控合同扩展。

页面以原归还处置、独立资产养护和人工管控来源区分展示。工单列表只为本次受权工单投影原管控标识、状态、开始时间及冻结验收要求，不扩大到其他管控。关联管控的工单验收不释放管控；详情提供当前受权的原管控导航，未来开始与取消仍由服务端核验。独立养护的验收选项为“通过验收”，并说明工单完成与库存恢复分别核定；归还处置保留原周转缓冲入口。来源不完整时不推定为独立管控。页面不以验收按钮文案或工单完成状态证明车辆已恢复可租。

### 预防养护到期安排

[计划编辑](PreventiveDraftFields.tsx)按项目选择到期自动安排，默认由员工处理。发布人须有相应地点的发布、安排和工单处理权限，并在[启用前复核](PreventiveDecision.tsx)单独确认自动安排的项目。批次及仅限本人数据的发布人不能启用自动安排。

[到期作业](../../src/preventive-automatic.ts)核对原发布人、当前生效版本和周期，只创建普通工单。遇到预约冲突时保留待办和拒绝结果。需紧急停租时，由具备独立权限的员工另行办理。取消后人工另排的工单显示在当前周期下，后台和员工端仍能通过[同一原号查询](../../clients/preventive-maintenance.ts)核对首次自动安排。结果未知时继续读原收据。

### 用料与外协

从[工单详情](MaintenanceWorkOrdersPage.tsx)或[员工工单](../../../../apps/staff-miniprogram/src/pages/work-order/index.ts)进入“用料与外协”。计划养护还需核对实际执行的项目。[原始凭证](../../clients/staff/preventive-material-options.ts)按地点列出独立耗材领用和已确认采购行，登记时核对各工单、各项目累计用量。撤销仅解除关联。费用仍按已确认工单成本归账。

人工委托填写服务商、原委托单号和具体任务。[委托预览](PreventiveMaterialFacts.tsx)只展示该次任务，不授予服务商登录或附件权限。附件须已提交到当前工单。登记结果未知时，在原工单查询原操作号。

### 按养护项目验收

在列表、看板或工单详情选择“核对养护项目”。[工单页](MaintenanceWorkOrdersPage.tsx)按原安排识别逐项验收，[验收页](PreventiveReview.tsx)重新读取当次提交和原项目。处理人不能自行验收。通过的项目更新自己的基线，返工项仍需重新提交。读数以原检查和更正记录为准，换表或倒退缺少依据时先核实。验收不会解除其他管控。

批次按本期到期数量隔离。首次通过一部分时，[库存流水](../../src/postgres-preventive-lot.ts)只放回本次合格数量，工单转回处理中。取消后重新安排沿用原周期余量。每次通过的份额按自己的基线计算下次到期日。后台和员工端按原号查询当次通过数、当时累计数和余量，当前进度另从原工单读取。经营报表按每段实际隔离量计时。

工单完成后可从验收页查看同一资产或批次的“成本与支出”。[批次归属](../../src/postgres-asset-lot-work.ts)核对原安排、交接数量和验收流水。结算按原工单确认一次，实际支付另查原资金记录。未确认或未能定位批次的成本单列待核，不按同店同型号均摊。

### 数量清洁分批验收与恢复

原归还检查生成的数量型清洁工单从“开始处理”进入“提交验收”。处理人提交清洁结果后，验收人在列表、看板或详情选择“分批验收”，按本次通过的件数登记。部分验收后工单保持待验收，余下部分可以继续验收或退回处理。只有全部通过才完成工单并开放原费用入口。单件资产、其他工单和旧整批验收记录沿原流程办理。

在工单详情或“归还处置”选择“分批恢复”。验收需要工单查看和验收权限，恢复还需要库存管理权限。服务端在原租户、经营空间、地点和本人范围内核对原订单、预占、检查、归还批次、同处置其他工单、隔离流水与库存余额。原周转缓冲结束后，每次只能恢复已验未恢复的数量。已开始分批的处置拒绝整批验收通过和整批恢复。取消前须核清已验待恢复份额，取消后仍隔离未验数量，确认无法修复时可从原处置核销剩余量。

以同一地点的 100 顶帐篷为例，清洁 20 顶与维修 10 顶各有原处置。其余 70 顶已可用且无其他预占或限制时，清洁验收 8 顶后仍有 70 顶可用，恢复 8 顶后为 78 顶，再验收并恢复 12 顶后为 90 顶。维修 10 顶始终单独隔离。

| 原工单接口 | 约定 |
| --- | --- |
| `GET /api/rental/v1/work-orders` | `cleaning` 返回共享修订 `revision`、累计验收 `acceptedQuantity`、未验 `unacceptedQuantity`、已验待恢复 `awaitingRestoreQuantity`、已恢复 `restoredQuantity` 和 `bufferUntil` |
| `POST /api/rental/v1/work-orders/{id}/cleaning/accept` | 例如 `{"operationId":"8be1118c-13e1-4596-93d2-bde27212ce2e","expectedRevision":0,"quantity":8,"reason":"清洁复检通过"}`。后台同时提交原工单 `submittedAt` 作为 `expectedSubmittedAt`，防止签署已变更的处理结果 |
| `POST /api/rental/v1/work-orders/{id}/cleaning/restore` | 例如 `{"operationId":"ca65c4ce-e2f5-47aa-b4ce-344ef77ac038","expectedRevision":1,"quantity":8,"reason":"核对原清洁验收并回库"}`。后续两次操作使用各自的新 UUID 和最新修订，依次为 2、3 |
| `GET /api/rental/v1/work-orders/{id}/cleaning/operations/{operationId}?action=accept` | 恢复操作改用 `action=restore`。`committed` 只代表原次成功，`rejected` 保留业务拒绝和原修订，`unknown` 继续按原键读取。以工单列表重读当前进度 |

浏览器在发送前按租户、空间和账号保留操作引用，跨标签页由 Web Locks 互斥。关闭、刷新、断线和会话变化后，先核对原操作。原键对应一次动作和一组参数。服务端在[原幂等事务](../../src/work-order-cleaning-application.ts)内按订单、处置、工单和库存余额顺序加锁。[分次核对](../../src/postgres-work-order-cleaning.ts)沿 `work_order.cleaning` 收据和原库存流水复算进度。每笔 `maintenance_release` 使用 `disposition:{处置ID}:maintenance-release:{操作UUID}`，取 `createdAt` 和 `-maintenanceDelta` 作为实际恢复时点与数量。处置 `restoredAt` 仅记录最后全部恢复的时点。恢复沿用已完成工单的原验收版本，后续费用可继续关联。

### 既有检查

在依赖就绪的仓库根目录运行前端类型与已有定向冒烟。

```powershell
npx --no-install tsc -p packages/rental-core/admin/tsconfig.json
node --no-compilation-cache --test tests/admin-work-order-board.test.cjs
```

[既有冒烟](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/tests/admin-work-order-board.test.cjs>)覆盖原流转门槛、筛选后个人排序、旧宿主薄适配、弹窗退出与提交、重复提交、迟到校验，以及保留看板的实际键盘处理。浏览器、真实 HTTP/数据库与标准组合验收按实际环境核对；公共接入步骤见[Core接入手册](<https://github.com/JinPen-G/Nativark/blob/1999dd8bb0cb84f07a6ef16935853aa895835ba0/packages/core-contracts/README.md#%E4%BA%94%E6%AD%A5%E5%BF%AB%E9%80%9F%E6%8E%A5%E5%85%A5>)。

## 养护日程

从预防性养护进入[门店日程](PreventiveSchedule.tsx)，按到期营业日分组或切换列表。日期、状态共同筛选同一份数量，分次验收各自回到对应工单。未取得部分来源时，本批会提示待核。未显示的项目仍可能到期。单件档案仅查询该件资产。

商业延期须在计划中填写依据和最晚起点，启用时单独确认。拖动待办和选择拟定时间均打开[原安排表单](PreventiveDecision.tsx)。合并项目采用各项共同允许的时间，强制项目不能延期。服务端重新核对旧待办、生效政策、证照和原预约。计划结束时间只是预计值，验收后还需按原管控办解除。失联后用原号回读工单。

## 已验收工单成本

已开通资产生命周期 Pro 的经营空间可在已完成工单详情登记结算成本。每份工单保存原币种、签发方、凭证号、行号、含税金额、其中税额、服务期间和分类依据。操作员可按权限保存、提交、退回、确认或追加更正。分类合计必须等于凭证行合计。确认后，原签发方、凭证号和行号的组合保留在原工单，其他工单不能重复消费。页面按营业时区展示服务期间，可查看最近 50 次修订及前后记录。

普通查询与提交同时核验工单读取权、成本权限和当前工单与资产范围。付款由财务流程办理。响应丢失可在工单页核对本人原操作号，商户停用该 Pro 方向后仍可按当前权限核原收据。[成本存储](../../prisma/README.md#养护工单成本)

同一笔结算涉及多件单件资产时，在一张成本记录中选择受益工单，包含当前工单。每件资产对应一张已验收工单。可按资产件数均分，也可逐件填写实际服务分钟数。系统以稳定的资产标识顺序分配尾差，逐件保存权重、总额、资本化及日常费用。比如 100 元按 2 比 1 分配为 66.67 和 33.33 元。更正可重新分摊，历史修订与原操作恢复继续检查当时参与的工单和资产是否在当前可见范围内。

在成本详情选择截至时点可查看当时已确认的修订及逐件分摊。查询依据实际登记时间，同一毫秒按修订先后选最后一次记录，后续更正保留在当前视图。历史结果按当前工单、资产及参与分摊的对象范围核验。
