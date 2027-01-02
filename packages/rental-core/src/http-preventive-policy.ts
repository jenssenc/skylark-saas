/** 员工和经营后台共用同一组明确路径，项目动作和每项原件读权由应用复核。 */
import { PREVENTIVE_ARRANGE, PREVENTIVE_EDIT, PREVENTIVE_PUBLISH, PREVENTIVE_VIEW } from "./preventive-maintenance";

export function preventivePermission(method: string, path: string) {
  const verb = method.toUpperCase();
  if (verb === "GET" && /^\/rental\/v1\/preventive\/(?:(?:options|work|operations|executions|materials\/operations)\/[^/]+|plans\/[^/]+(?:\/versions\/[^/]+)?)$/u.test(path))
    return PREVENTIVE_VIEW;
  if (verb !== "POST") return;
  switch (path) {
    case "/rental/v1/preventive/materials/record": return "rental-core:maintenance:manage";
    case "/rental/v1/preventive/materials/task": return PREVENTIVE_ARRANGE;
    case "/rental/v1/preventive/materials":
    case "/rental/v1/preventive/list":
    case "/rental/v1/preventive/schedule":
    case "/rental/v1/preventive/asset-schedule":
    case "/rental/v1/preventive/preview": return PREVENTIVE_VIEW;
    case "/rental/v1/preventive/draft": return PREVENTIVE_EDIT;
    case "/rental/v1/preventive/activate":
    case "/rental/v1/preventive/disable": return PREVENTIVE_PUBLISH;
    case "/rental/v1/preventive/scan":
    case "/rental/v1/preventive/arrange": return PREVENTIVE_ARRANGE;
    case "/rental/v1/preventive/review": return "rental-core:maintenance:review";
  }
}
