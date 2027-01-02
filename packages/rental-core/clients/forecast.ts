/** 分析读口及固定输入。保存失应答只查原号，不自动重投或执行业务。 */
import type { ForecastCaptureInput, ForecastCaptureReceipt, ForecastOriginal, ForecastRunListQuery, ForecastRunPage,
  ForecastSourceInput, ForecastSourceQuery, ForecastRun, ForecastEvaluationInput, ForecastEvaluationReceipt,
  ForecastAdviceGenerateInput, ForecastAdviceReceipt, ForecastAdviceListQuery, ForecastAdvicePage, ForecastAdvice,
  ForecastAdviceCommand, ForecastAdvicePrepareInput, ForecastAdviceObserveInput, ForecastAdviceOriginal,
  ForecastAdviceHistoryQuery, ForecastAdviceHistoryPage } from "../src/forecast";
export interface RentalForecastClientPorts {
  request<T>(path: string, input: { method: "GET" | "POST"; data?: unknown; idempotencyKey?: string; replayAfterRefresh: false }): Promise<T>;
}
export function createRentalForecastClient({ request }: RentalForecastClientPorts) {
  const base = "/rental/v1/forecast";
  const adviceCommand=<T>(action:string,data:{operationId:string})=>request<T>(base+"/advice/"+action,
    {method:"POST",data,idempotencyKey:data.operationId,replayAfterRefresh:false});
  return {
    advice: {
      generate:(data:ForecastAdviceGenerateInput)=>adviceCommand<ForecastAdviceReceipt>("generate",data),
      list:(data:ForecastAdviceListQuery)=>request<ForecastAdvicePage>(base+"/advice/list",{method:"POST",data,replayAfterRefresh:false}),
      detail:(id:string)=>request<ForecastAdvice>(base+"/advice/"+encodeURIComponent(id),{method:"GET",replayAfterRefresh:false}),
      history:(data:ForecastAdviceHistoryQuery)=>request<ForecastAdviceHistoryPage>(base+"/advice/history",{method:"POST",data,replayAfterRefresh:false}),
      view:(data:ForecastAdviceCommand)=>adviceCommand<ForecastAdviceReceipt>("view",data),
      ignore:(data:ForecastAdviceCommand)=>adviceCommand<ForecastAdviceReceipt>("ignore",data),
      prepare:(data:ForecastAdvicePrepareInput)=>adviceCommand<ForecastAdviceReceipt>("prepare",data),
      observe:(data:ForecastAdviceObserveInput)=>adviceCommand<ForecastAdviceReceipt>("observe",data),
      original:(id:string)=>request<ForecastAdviceOriginal>(base+"/advice/operations/"+encodeURIComponent(id),{method:"GET",replayAfterRefresh:false})
    },
    sources: (data: ForecastSourceQuery) => request<ForecastSourceInput>(base + "/sources", { method: "POST", data, replayAfterRefresh: false }),
    capture: (data: ForecastCaptureInput) => request<ForecastCaptureReceipt>(base + "/runs",
      { method: "POST", data, idempotencyKey: data.operationId, replayAfterRefresh: false }),
    list: (data: ForecastRunListQuery) => request<ForecastRunPage>(base + "/list", { method: "POST", data, replayAfterRefresh: false }),
    detail: (runId: string) => request<ForecastRun>(base + "/runs/" + encodeURIComponent(runId), { method: "GET", replayAfterRefresh: false }),
    evaluate: (data: ForecastEvaluationInput) => request<ForecastEvaluationReceipt>(base + "/evaluate", { method: "POST", data,
      idempotencyKey: data.operationId, replayAfterRefresh: false }),
    original: (operationId: string) => request<ForecastOriginal>(base + "/operations/" + encodeURIComponent(operationId), { method: "GET", replayAfterRefresh: false })
  };
}
