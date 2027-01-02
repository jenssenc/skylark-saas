/** 员工业务客户端入口。宿主端口与调用链见同目录 README.md。 */
export { createRentalStaffMiniProgramWaitlistApi as createRentalStaffWaitlistApi } from "../waitlist";
export type * from "../../src/waitlist";
export { createRentalStaffCycleApi, matchesCycleRefusal } from "../recurring-rental";
export { cycleQuoteBreakdown, cycleQuoteText } from "../cycle-pricing";
export { cycleBalance, cycleBalanceText, cycleCashLabel } from "../cycle-balance";
export { cycleFulfillment, cycleUnassignedUsage, cycleUsageStatus } from "../cycle-fulfillment";
export { currentCycleReschedule, cycleRescheduleProposalId, cycleReschedulePreview } from "../cycle-reschedule";
export type * from "../../src/recurring-rental";
export { canArrangePreventive, createRentalStaffPreventiveApi, matchesPreventiveWork, preventiveArrangementTarget,
  preventiveProjectComplete } from "../preventive-maintenance";
export type * from "../../src/preventive-maintenance";
export { matchesPreventiveSchedule, preventiveDates } from "./preventive-schedule";
export type * from "../../src/preventive-execution";
export type * from "../../src/preventive-materials";
export { createRentalStaffDispatchApi, type DispatchNotificationTemplate } from "./dispatch";
export type * from "../../src/transport-dispatch";
export { createRentalStaffClaimsApi } from "./inspection-claims";
export type * from "../../src/inspection-claims";
export type * from "../../src/inspection-claim-fund-links";
export { createRentalStaffClaimMaterialsApi, type ClaimMaterialReader } from "../inspection-claim-materials";
export type * from "../../src/inspection-claim-materials";
export { createRentalStaffInsuranceApi } from "../rental-insurance";
export type * from "../../src/rental-insurance";
export { createRentalStaffInsuranceClaimsApi } from "../insurance-claims";
export type * from "../../src/insurance-claim";
export { materialOptions, type PartChoice } from "./preventive-material-options";
export {
  createRentalStaffOrdersApi,
  type RentalOrderInternalNote,
  type StaffOfflinePaymentRegistration,
  type CreateStaffOfflinePaymentInput,
} from "./orders";
export { createRentalStaffAssetsApi } from "./assets";
export { createRentalStaffAssetAccountingApi } from "./asset-accounting";
export type { AssetPeriodTarget, AssetPeriodView, AssetTimeFilter, AssetTimeQuery, AssetTimeReport, AssetTimeReportRow, AssetTimeVersion, AssetUtilizationView } from "@rental-os/rental-core";
export type * from "../../src/asset-exit";
export { createRentalStaffPartnerApi } from "./partners";
export type * from "../../src/partner-assets";
export { createRentalStaffWorkOrdersApi } from "./workOrders";
export { createRentalStaffCustomersApi, matchCustomer } from "./customers";
export { createRentalStaffWorkbenchApi } from "./workbench";
export { createRentalStaffDirectoryApi } from "./directory";
export { createRentalStaffReviewsApi } from "./reviews";
export type {
  RentalStaffRequestOptions,
  RentalStaffRequest,
  RentalStaffClientPorts,
  RentalStaffAction,
  RentalStaffOrdersPorts,
  RentalStaffAssetsPorts,
} from "./ports";
export { createRentalStaffAuthApi, type RentalStaffAuthPorts } from "./auth";
export { createRentalStaffUploadsApi } from "./uploads";
export type { RentalStaffUploadsPorts, StaffUploadStage, StaffUploadReference, StaffUploadHooks, LocalStaffImage } from "./uploads";
export { createRentalStaffEntryActionApi, STAFF_ORDER_ENTRY_CODES, type RentalStaffEntryActionPorts, type RentalStaffEntryActionSession, type StaffOrderEntryCode, type StaffEntryActionApi } from "./ai-entry-actions";
export { createRentalStaffInspectionTaskApi, type RentalStaffInspectionTaskPorts, type StaffInspectionTaskApi } from "./ai-inspection-tasks";
export { createRentalStaffSceneCatalogApi, type RentalStaffSceneCatalogPorts } from "./ai-scene-catalog";
export { createRentalStaffInspectionTransport, type RentalStaffInspectionTransportPorts } from "./inspection-transport";
export { inspectionRows, inspectionResults, type InspectionFieldRow } from "./inspection-form";
export { createRentalStaffLabels, type RentalStaffLabelsPorts, type Tone, type OrderTabKey } from "./labels";
export { createRentalStaffPresenters, type RentalStaffPresentersPorts, type OrderCard } from "./presenters";
export { createRentalStaffScan, type RentalStaffScanPorts, type ScanKind, type ScanResult, type ScanHistoryEntry } from "./scan";
export { createRentalStaffContext, type RentalStaffContextPorts, type Terminology, type WorkspaceContext } from "./context";
export { createRentalStaffSubscriptionAccess, STAFF_ACTIONS, STAFF_FEATURE_BINDINGS, type RentalStaffSubscriptionAccessPorts, type StaffAction, type AccessDecision, type FeatureBinding } from "./subscription-access";
