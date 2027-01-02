/** 保险外部调用的单次等待预算。取消信号与本地截止同时生效，迟到结果不进入原业务观察。
 * 只结束本地等待，不证明供应方撤销、原事务回滚或允许重发；核原号与落账仍由调用方办理。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { performance } from "node:perf_hooks";

export async function waitForInsuranceProvider<T>(
  invoke: (signal: AbortSignal, assertPending: () => void) => Promise<T>,
  milliseconds = 8000,
  prepare?: () => Promise<void>
): Promise<T> {
  const controller = new AbortController(), deadline = performance.now() + milliseconds;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = () => new ServiceUnavailableException("原保险服务等待超时，请保留原申请号核对");
  const assertPending = () => {
    controller.signal.throwIfAborted();
    if (performance.now() >= deadline) {
      const error = timeout();
      controller.abort(error);
      throw error;
    }
  };
  try {
    // 原派发前核权仍计入同一预算，但其事务必须等待真实结束，不能以本地超时冒充回滚。
    if (prepare) await prepare();
    assertPending();
    const result = await Promise.race([new Promise<never>((_, reject) => {
      timer = setTimeout(() => { const error = timeout(); reject(error); controller.abort(error); },
        Math.max(0, deadline - performance.now()));
    }), Promise.resolve().then(() => { assertPending(); return invoke(controller.signal, assertPending); })]);
    // 事件循环阻塞时完成微任务可能先于 timer；仍按原单调截止拒绝迟到结果。
    assertPending();
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}
