/** 只计算各项目共同允许的最晚开始时刻。安排时由服务端另核生效版、实物和原管控。 */
import type { PreventiveProject } from "./preventive-maintenance";

export function commercialDeferralLimit(projects: readonly PreventiveProject[]): string | null {
  let limit = Infinity;
  for (const project of projects) {
    const policy = project.commercialDeferral;
    if (project.mandatory !== false || !policy || typeof policy.basis !== "string" || !policy.basis.trim()) return null;
    limit = Math.min(limit, Date.parse(policy.latestStartAt));
  }
  return Number.isFinite(limit) ? new Date(limit).toISOString() : null;
}
