/** 员工案件材料沿正式 SDK，仍由门面逐次核对原单、地点、案件和文件权限。 */
import { createRentalStaffClaimsApi, createRentalStaffClaimMaterialsApi,
  createRentalStaffInsuranceApi, createRentalStaffInsuranceClaimsApi } from "@rental-os/rental-core/clients/staff";
import { request } from "../core/http";

export const claims = createRentalStaffClaimsApi({ request });
export const claimInsurance = createRentalStaffInsuranceApi({ request });
export const insuranceClaims = createRentalStaffInsuranceClaimsApi({ request });
export const claimMaterials = createRentalStaffClaimMaterialsApi({ request,
  readBytes: (path, options) => request<ArrayBuffer>(path, { ...options, responseType: "arraybuffer" }) });
