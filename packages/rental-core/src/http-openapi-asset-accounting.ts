/** 期间预览、同版导出、经营办理与本人原收据。读权和每次办理权限由原业务事务分别核验。 */
import { ASSET_ACCOUNTING_EXPORT, ASSET_ACCOUNTING_VIEW, ASSET_PERIOD_ACTIONS, ASSET_PERIOD_METRICS, ASSET_PERIOD_SOURCES, ASSET_PERIOD_WRITES,
  type AssetDepreciation, type AssetPeriodView, type AssetPeriodAmounts, type AssetPeriodEntry, type AssetPeriodHandover } from "./asset-accounting-period";
import { ASSET_EXIT_TYPES } from "./asset-exit";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { ASSET_REPORT_BASES, ASSET_REPORT_TAX_BASES, type AssetReport, type AssetReportRow } from "./asset-accounting-report";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_COMPENSATION_SCHEMA } from "./http-openapi-asset-compensation";

const obj = (fields: Record<string,SchemaObject>, optional: string[] = []) => objectOf(fields,Object.keys(fields).filter(key => !optional.includes(key)),false);
const arr = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const opt = (item: SchemaObject): SchemaObject => ({ ...item, nullable: true });
const en = (...values: string[]): SchemaObject => ({ type: "string",enum: values });
const str = (maxLength: number): SchemaObject => ({ type: "string",minLength: 1,maxLength });
const id = { type: "string",pattern: ASSET_PROFILE_ID_PATTERN }, kind = en("asset","lot"), target = obj({ kind,id });
const month = { type: "string",pattern: "^[1-9][0-9]{3}-(0[1-9]|1[0-2])$" }, at = { type: "string",format: "date-time" };
const date = { type: "string",format: "date" }, timeZone = str(100), flag = { type: "boolean" }, evidence = str(1000);
const revision = { type: "integer",minimum: 1 }, version = { type: "integer",minimum: 0 }, months = { ...revision,maximum: 600 };
const amount = { type: "number",multipleOf: 0.01 }, positive = { ...amount,minimum: 0.01,maximum: 1_000_000_000 };
const money = { ...positive,minimum: 0 }, previewToken = { type: "string",pattern: "^[0-9a-f]{64}$" };
const action = en(...ASSET_PERIOD_ACTIONS), uuid = { type: "string",format: "uuid" };
const operationId = { type: "string",pattern: "^[A-Za-z0-9_-]{1,128}$" };
const reference = { kind: en("receipt","work_order","transport"),id,revision,classification: en("capital","expense") };
const proof = { source: obj(reference),occurredAt: at,amount: positive,reference: str(200),evidence };
const shared = { month,previewToken,operationId,confirmed: { type: "boolean",enum: [true] },reason: str(500) };
const dep = { method: en("straight_line"),startDate: date,months,residual: money,impairment: money,evidence };
const frozen = { ...dep,revision,basis: amount,before: amount,timeZone,recordedAt: at };
const handover = obj({ exitId: uuid, revision, type: en(...ASSET_EXIT_TYPES), handedOverAt: at, recordedAt: at,
  quantity: revision, remainingQuantity: version, bookValue: opt(amount), residual: opt(amount), saleAmount: opt(positive),
  saleTaxBasis: opt(en("tax_included","tax_excluded","exempt")), saleDifference: opt(amount), netReceived: opt(amount),
  outstanding: opt(amount) } satisfies Record<keyof AssetPeriodHandover,SchemaObject>);
const policy = { closeEnabled: flag,allowPartial: flag };
const entry = obj({ source: en(...ASSET_PERIOD_SOURCES),sourceId: id,key: str(2048),revision: str(128),
  metric: en(...ASSET_PERIOD_METRICS),amount,occurredAt: at,recordedAt: at,month,recordedMonth: month } satisfies Record<keyof AssetPeriodEntry,SchemaObject>);
const fields: (keyof AssetPeriodAmounts)[] = [...ASSET_PERIOD_METRICS,"contribution","afterDepreciation","netCash"];
const snapshot = obj({ version,observedAt: at,amounts: obj(Object.fromEntries(fields.map(key => [key,opt(amount)]))),
  entries: arr(entry),gaps: arr(str(200)),compensations: arr(ASSET_COMPENSATION_SCHEMA) },["compensations"]);
const receipt = { action,target,operationId };
const reportFields = { kind,fromMonth: month,throughMonth: month,basis: en(...ASSET_REPORT_BASES),
  locationId: id,itemGroupId: id,targetId: id,gap: str(100) };
const required = ["kind","fromMonth","throughMonth","basis"];
const reportParameters = Object.entries(reportFields).map(([name,schema]) => ({ name,in: "query" as const,schema,required: required.includes(name) }));
const amounts = obj(Object.fromEntries(fields.map(key => [key,opt(amount)])));
const breakdown = { currency: en(...RENTAL_CURRENCY_CODES),taxBasis: en(...ASSET_REPORT_TAX_BASES),amounts };
export const ASSET_PERIOD_SCHEMAS: Record<string,SchemaObject> = {
  AssetReport: obj({ filter: objectOf(reportFields,required,false),startAt: at,endAt: at,observedAt: at,timeZone,previewToken,canExport: flag,
    page: revision,pageSize: version,total: version,gaps: arr(obj({ code: str(200),count: revision })),
    groups: arr(objectOf({ ...breakdown,targets: revision,periods: revision,incomplete: version,
      amountPeriods: { ...objectOf(Object.fromEntries(fields.map(key => [key,version])),[],false),
        description: "各可见指标参与合计的有值对象月数，零值计入，分母为 periods。完整性沿 incomplete 和 gaps 核对。" }
    } satisfies Record<keyof AssetReport["groups"][number],SchemaObject>,
    [...Object.keys(breakdown),"targets","periods","incomplete"],false)),
    rows: arr(obj({ ...breakdown,target,label: str(300),locationId: id,itemGroupId: id,month,version: opt(version),gaps: arr(str(200)),
      pending: version,observedAt: at } satisfies Record<keyof AssetReportRow,SchemaObject>))
  } satisfies Record<keyof AssetReport,SchemaObject>),
  AssetPeriodCommand: { oneOf: [obj({ ...shared,action: en("policy"),...policy,evidence }),obj({ ...shared,action: en("close"),acknowledgePartial: flag }),
    obj({ ...shared,action: en("adjust"),adjustmentMonth: month }),obj({ ...shared,action: en("depreciation"),...dep }),
    obj({ ...shared,action: en("spend"),...proof }),obj({ ...shared,action: en("refund","reverse"),...proof,originalId: uuid })] },
  AssetPeriodReceipt: { oneOf: [obj({ status: en("unknown") }),obj({ ...receipt,status: en("committed"),revision,eventId: uuid }),
    obj({ ...receipt,status: en("rejected"),message: str(500) })] },
  AssetPeriodView: obj({ target,label: str(300),itemGroupId: id,locationId: id,unit: str(191),quantity: revision,currency: en(...RENTAL_CURRENCY_CODES),
    month,timeZone,startAt: at,endAt: at,observedAt: at,activatedAt: opt(at),exitedAt: opt(at),previewToken,revision: version,allowedActions: arr(action),
    canExport: flag,policy: opt(obj({ ...policy,revision,timeZone })),costs: arr(objectOf({ ...reference,amount,serviceFrom: at,serviceTo: at,recordedAt: at,
      paid: opt(amount),outstanding: amount,taxBasis: en("tax_included","unspecified"),status: en("confirmed","reversed") },
      [...Object.keys(reference),"amount","serviceFrom","serviceTo","recordedAt","paid","outstanding","taxBasis"],false)),
    payments: arr(objectOf({ ...proof,id: uuid,action: en("spend","refund","reverse"),originalId: opt(uuid),recordedAt: at,
      originLotId: uuid,originAmount: positive },[...Object.keys(proof),"id","action","originalId","recordedAt"],false)),
    handovers: arr(handover),
    depreciation: opt(obj({ policies: arr(objectOf({ ...frozen,quantity: revision,sourceCapital: amount },Object.keys(frozen),false)),
      expense: amount,impairment: amount,accumulated: amount,bookValue: opt(amount),remainingQuantity: version,
      remainingBookValue: amount,remainingResidual: amount,disposedBookValue: opt(amount),
      schedule: arr(obj({ month,days: version,calendarDays: revision,quantityDays: version,
        expense: amount,impairment: amount,bookValue: opt(amount),revision })) } satisfies Record<keyof AssetDepreciation,SchemaObject>)),
    payback: obj({ status: en("incomplete","not_applicable","uncovered","covered","uncovered_again"),firstCoveredAt: opt(date),
      investment: opt(amount),netReturned: opt(amount),remaining: opt(amount) }),closed: opt(snapshot),adjusted: opt(snapshot),current: snapshot,
    adjustments: arr(obj({ month,adjustmentMonth: month,revision,recordedAt: at,entries: arr(entry) })),recorded: arr(entry),pendingAdjustment: arr(entry),
    recordedCompensations: arr(ASSET_COMPENSATION_SCHEMA)
  } satisfies Record<keyof AssetPeriodView,SchemaObject>,["recordedCompensations"])
};
const path = "/api/rental/v1/asset-accounting/{kind}/{id}";
const route = { name: "kind",in: "path" as const,required: true,schema: kind };
const query = (name: string,schema: SchemaObject) => ({ name,in: "query" as const,required: true,schema });
const read = { tag: "RentalCore",method: "get" as const,permissions: [ASSET_ACCOUNTING_VIEW],responseSchema: "AssetPeriodView" };
export const ASSET_PERIOD_OPERATIONS: ContractOperation[] = [
  { ...read,path: "/api/rental/v1/asset-accounting-report",operationId: "assetReport",responseSchema: "AssetReport",
    summary: "按经营对象、月份、归属地点、型号和待核原因汇总，明细独立分页",
    parameters: [...reportParameters,{ ...query("page",{ ...revision,maximum: 100000 }),required: false },
      { ...query("pageSize",{ ...revision,maximum: 100 }),required: false }] },
  { ...read,path: "/api/rental/v1/asset-accounting-report/export",operationId: "exportAssetReport",responseSchema: "AssetReport",
    summary: "重核当前权限并导出同版经营汇总与全部筛选明细",permissions: [ASSET_ACCOUNTING_EXPORT],
    parameters: [...reportParameters,query("previewToken",previewToken)] },
  { ...read,path,operationId: "assetPeriod",summary: "按原经营对象核对服务月、登记月、已结版和待核差额",parameters: [route,query("month",month)] },
  { ...read,path: path+"/export",operationId: "exportAssetPeriod",summary: "按同一范围和原预览版本导出已授权明细",permissions: [ASSET_ACCOUNTING_EXPORT],
    parameters: [route,query("month",month),query("previewToken",previewToken)] },
  { method: "post",tag: "RentalCore",path: path+"/commands",operationId: "commandAssetPeriod",summary: "核对期间策略、结账、差异、管理折旧及原支出凭证",
    permissions: [...new Set(Object.values(ASSET_PERIOD_WRITES))],requestSchema: "AssetPeriodCommand",responseSchema: "AssetPeriodReceipt",parameters: [route] },
  { ...read,path: path+"/operations/{operationId}",operationId: "assetPeriodReceipt",summary: "按本人原操作号核对办理结果",responseSchema: "AssetPeriodReceipt",
    parameters: [route,query("action",action)] }
];
