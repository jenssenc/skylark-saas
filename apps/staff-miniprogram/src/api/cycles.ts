/** 员工周期协议只消费正式员工门面，空间、本人及地点变化后原响应失效。 */
import { createRentalStaffCycleApi } from "@rental-os/rental-core/clients/staff";
import { request } from "../core/http";
import { can, currentSession } from "../core/session";
export const cycles = createRentalStaffCycleApi({ request });
export const canPrepareCycleReschedule = () => canReadCycles() && can("rental-core:cycle:manage") && can("rental-os:order:operate");
export const canReviewCycleTermination = () => canPrepareCycleReschedule() && can("rental-os:finance:view");
export function canReadCycles() {
  const session = currentSession();
  return !!session?.user.id && !session.user.mustChangePassword && !!session.currentWorkspaceId
    && ["rental-core:cycle:view", "rental-os:order:view", "rental-os:member:view"].every(code => can(code));
}
