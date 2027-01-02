/** 员工端沿当前空间办理实物接收、复检及签退。财务对账与权属接续由后台独立核权。 */
import type { PartnerAction, PartnerInput } from "../../src/partner-assets";
import { createRentalPartnerClient, type RentalPartnerClientPorts } from "../../src/partner-client";

type PhysicalInput = PartnerInput<"receive" | "inspect" | "return">;
function physical(action: PartnerAction) {
  return action === "receive" || action === "inspect" || action === "return";
}

export function createRentalStaffPartnerApi(ports: RentalPartnerClientPorts) {
  const client = createRentalPartnerClient(ports);
  return {
    list: client.list,
    assets: client.assets,
    async detail(id: string) {
      const view = await client.detail(id);
      if (view.accounts !== null || view.settlements !== null || view.ownershipChanges !== null
        || view.terms.fee !== null || view.versions.length) throw ports.staleContext();
      return view;
    },
    async command(id: string, input: PhysicalInput) {
      if (!physical(input.action) || input.action === "return" && input.ownershipChanges !== undefined) throw ports.staleContext();
      return client.command(id, input);
    },
    async original(id: string, operationId: string) {
      const result = await client.original(id, operationId);
      if (result.status !== "unknown" && !physical(result.action)) throw ports.staleContext();
      return result;
    }
  };
}
