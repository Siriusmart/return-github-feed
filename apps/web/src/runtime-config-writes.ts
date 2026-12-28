import type { RuntimeCredentialProvider } from "@superhive/protocol";
import type { LocalAgentsState, RuntimeConfigResult } from "./local-agents";

type Updated = (
  result: RuntimeConfigResult | undefined,
  change: "saved" | "reset" | "reread",
) => void;

/**
 * 每个运行时只有一份全局配置。返回列表会卸载详情页，但已经提交的请求仍要按顺序执行。
 * 写入成功时只通知仍打开的面板，不缓存配置。重新打开时等队列清空，再向服务端读一次。
 */
class RuntimeWrites {
  private tail: Promise<void> | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly updates = new Set<Updated>();

  busy = () => !!this.tail;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onUpdate(listener: Updated) {
    this.updates.add(listener);
    return () => {
      this.updates.delete(listener);
    };
  }

  run<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    const result = previous ? previous.then(action) : action();
    const finish = () => {
      if (this.tail !== current) return;
      this.tail = undefined;
      for (const listener of this.listeners) listener();
    };
    // 当前操作失败仍交给调用方处理，不能挡住后续写入或重新进入面板。
    const current = result.then(finish, finish);
    this.tail = current;
    if (!previous) for (const listener of this.listeners) listener();
    return result;
  }

  publish(next: RuntimeConfigResult | undefined, resetModels = false) {
    for (const listener of this.updates) listener(next, resetModels ? "reset" : "saved");
  }

  /** 写入失败时也可能已经改了配置。回读只对齐状态，不显示「已保存」。 */
  reconcile(next: RuntimeConfigResult | undefined) {
    for (const listener of this.updates) listener(next, "reread");
  }
}

// LocalAgentsState 随成员状态刷新会换对象，按稳定的 API 回调隔离不同连接。
const connections = new WeakMap<
  LocalAgentsState["updateRuntimeFields"],
  Map<RuntimeCredentialProvider, RuntimeWrites>
>();

export function runtimeWrites(
  api: Pick<LocalAgentsState, "updateRuntimeFields">,
  provider: RuntimeCredentialProvider,
) {
  let runtimes = connections.get(api.updateRuntimeFields);
  if (!runtimes) {
    runtimes = new Map();
    connections.set(api.updateRuntimeFields, runtimes);
  }
  let writes = runtimes.get(provider);
  if (!writes) {
    writes = new RuntimeWrites();
    runtimes.set(provider, writes);
  }
  return writes;
}
