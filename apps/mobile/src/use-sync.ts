import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { MobileSync } from "@superhive/protocol/mobile";
import { ApiError, describeError, type Client } from "./client";

// 前台才同步。页面、账号或前后台状态改变时废弃旧请求，断线重试仅读取，不自动重放写操作。
export function useSync(client: Client, path: string, expired: () => void) {
  const [snapshot, setSnapshot] = useState<{ path: string; data: MobileSync }>();
  const [failure, setFailure] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const [active, setActive] = useState(AppState.currentState !== "background");
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      setActive(state === "active");
      if (state !== "active") setConnected(false);
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 5000;
    async function load() {
      try {
        const data = await client.sync(path);
        if (disposed) return;
        setSnapshot((prev) => (prev?.data === data && prev.path === path ? prev : { path, data }));
        setConnected(true);
        setFailure("");
        delay = 5000;
      } catch (error) {
        if (disposed) return;
        if (error instanceof ApiError && error.status === 401) {
          expired();
          return;
        }
        setFailure(describeError(error));
        setConnected(false);
        delay = Math.min(60000, delay * 2);
      }
      timer = setTimeout(load, delay);
    }
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [client, path, revision, active, expired]);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const perform = async (action: () => Promise<void>) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      refresh();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired();
      else {
        setError(describeError(e));
        refresh();
      }
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return {
    data: snapshot?.data,
    ready: snapshot?.path === path,
    connected,
    failure,
    refresh,
    perform,
    busy,
    error,
    dismiss: () => setError(""),
  };
}
