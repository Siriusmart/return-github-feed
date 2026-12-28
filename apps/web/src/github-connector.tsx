import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  GITHUB_ROOM_LIMIT,
  githubRepositorySchema,
  type GithubRoom,
  type GithubRoomChanges,
  type GithubConnection,
} from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { confirmAction } from "./confirm-dialog";
import { returnFocus, useReturnFocusOnClose } from "./focus-return";
import { t } from "./i18n";
import { Input } from "./input";
import { serverError } from "./server-text";
import { Tooltip } from "./tooltip";

type Room = GithubRoom & { name: string };
type State = { enabled: boolean; supportsRoomChanges?: boolean; connections: GithubConnection[] };
type PanelIssue =
  | { kind: "refresh" | "changed"; message: string }
  | { kind: "verify"; id: string; message: string };
type Disconnect = { connection: GithubConnection; index: number; button: HTMLButtonElement };
type Change =
  | { method: "POST"; body: { repository: string; rooms: GithubRoom[] } }
  | { method: "PATCH"; id: string; body: GithubRoomChanges }
  | { method: "DELETE"; id: string };

function message(reason: unknown) {
  if (reason instanceof TypeError || reason instanceof SyntaxError) return t("网络错误");
  return reason instanceof Error ? reason.message : String(reason);
}

export function useGithubConnections(base: string, token: string) {
  const [state, setState] = useState<State>();
  const [issue, setIssue] = useState<PanelIssue>();
  const issueAction = useRef<HTMLButtonElement>(null);
  // 详情和「已连接」共用同一份写入状态。切换页签会卸载原卡片。
  const [pending, setPending] = useState<Change>();
  const [disconnectError, setDisconnectError] = useState<{ id: string; message: string }>();
  const request = useCallback(
    async (method: string, id?: string, body?: unknown) => {
      const url = base + "/api/github/connections" + (id ? "/" + encodeURIComponent(id) : "");
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: "Bearer " + token,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (!response.ok)
        throw Object.assign(
          new Error(serverError(result) ?? t("请求失败 ({0})", { 0: response.status })),
          {
            status: response.status,
          },
        );
      return result;
    },
    [base, token],
  );

  // 首次加载可能比保存后的刷新更晚返回，旧列表和旧错误都不能覆盖新结果。
  const latestLoad = useRef(0);
  const reload = useCallback(
    async (saved = false, checkId?: string) => {
      const load = ++latestLoad.current;
      try {
        const next: State = await request("GET");
        if (!Array.isArray(next?.connections)) throw new Error(t("网络错误"));
        if (load !== latestLoad.current) return;
        setState(next);
        // 旧连接消失后表单会卸载，提示必须留在面板上。重连同名仓库也不能沿用旧表单。
        setIssue(
          checkId && !next.connections.some((c) => c.id === checkId)
            ? { kind: "changed", message: t("GitHub 连接已变更，本次修改未保存。") }
            : undefined,
        );
      } catch (reason) {
        if (load === latestLoad.current)
          setIssue(
            checkId
              ? {
                  kind: "verify",
                  id: checkId,
                  message: t("无法确认房间授权，请重试刷新后再修改。"),
                }
              : {
                  kind: "refresh",
                  message: saved ? t("更改已保存，GitHub 仓库列表刷新失败。") : message(reason),
                },
          );
      }
    },
    [request],
  );
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    // Firefox 可能到下一帧才把焦点从已禁用的保存按钮移回 body。
    const active = document.activeElement;
    if (issue?.kind === "verify" && (active === document.body || active?.matches(":disabled")))
      returnFocus(issueAction.current);
  }, [issue]);

  const change = async (update: Change) => {
    setPending(update);
    if (issue?.kind === "changed") setIssue(undefined);
    if (update.method === "DELETE") setDisconnectError(undefined);
    try {
      const result = await request(
        update.method,
        update.method === "POST" ? undefined : update.id,
        update.method === "DELETE" ? undefined : update.body,
      );
      if (update.method === "PATCH" && !Array.isArray(result?.rooms))
        throw new Error(t("网络错误"));
      // 已确认的写入不依赖后续 GET。刷新失败也不能再用撤销前的授权打开表单。
      setState((current) => {
        const previous = current ?? { enabled: true, connections: [] };
        const { connections } = previous;
        switch (update.method) {
          case "POST":
            // 先前的列表请求可能已读到这条新连接。
            if (!result?.id || connections.some((c) => c.id === result.id)) return current;
            return { ...previous, connections: [...connections, result] };
          case "PATCH":
            return {
              ...previous,
              connections: connections.map((c) =>
                c.id === update.id ? { ...c, rooms: result.rooms } : c,
              ),
            };
          case "DELETE":
            return { ...previous, connections: connections.filter((c) => c.id !== update.id) };
        }
      });
      void reload(true);
    } catch (reason) {
      if (update.method === "PATCH") {
        const status = reason instanceof Error && "status" in reason ? reason.status : undefined;
        // 写入可能已经生效。先读回真实授权再允许下一次增删，不能用提交前的授权 ID。
        // 保持 pending 到读取结束，也防止切页或重新打开表单绕过校验。
        setIssue(undefined);
        await reload(false, update.id);
        if (typeof status !== "number" || status >= 500 || status === 408)
          throw new Error(t("未收到保存确认，请核对房间授权后再保存。"));
      }
      if (update.method !== "DELETE") throw reason;
      setDisconnectError({ id: update.id, message: message(reason) });
    } finally {
      setPending(undefined);
    }
  };
  return {
    connections: state?.connections ?? [],
    enabled: state?.enabled !== false,
    supportsRoomChanges: state?.supportsRoomChanges,
    issue,
    issueAction,
    pending,
    disconnectError,
    change,
    resolveIssue: () => {
      if (issue?.kind === "changed") setIssue(undefined);
      else void reload(false, issue?.kind === "verify" ? issue.id : undefined);
    },
  };
}

export function GithubMark() {
  return (
    <span className="im-channel-mark github-mark" aria-hidden="true">
      <Icon name="github" />
    </span>
  );
}

export function GithubConnector({
  github,
  rooms,
  connectedTab,
}: {
  github: ReturnType<typeof useGithubConnections>;
  rooms: Room[];
  /** 已连接页没有添加入口，最后一张卡片移除后回到页签。 */
  connectedTab?: RefObject<HTMLButtonElement | null>;
}) {
  const [editingId, setEditingId] = useState<string>();
  const editing = editingId === "new" ? "new" : github.connections.find((c) => c.id === editingId);
  const [repository, setRepository] = useState("");
  // 只提交这次编辑中明确改动的授权，不能把未触碰的旧勾选写回另一窗口。
  const [changes, setChanges] = useState<GithubRoomChanges>({ add: [], remove: [] });
  const granted = editing && editing !== "new" ? editing.rooms : [];
  const add = changes.add.filter((r) => !granted.some((g) => g.id === r.id));
  const remove = granted.filter((g) => changes.remove.some((r) => r.grantId === g.grantId));
  const selected = [...granted.filter((g) => !remove.includes(g)), ...add];
  const [roomQuery, setRoomQuery] = useState("");
  const verifying = github.issue?.kind === "verify";
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const openedFrom = useReturnFocusOnClose(!!editing, (key) =>
    verifying
      ? github.issueAction.current
      : (openers.current.get(key) ?? openers.current.get("new") ?? connectedTab?.current),
  );
  const opener = (key: string) => (button: HTMLButtonElement | null) => {
    if (button) openers.current.set(key, button);
    else openers.current.delete(key);
  };
  const busy = !!github.pending || verifying;
  const disconnectingId = github.pending?.method === "DELETE" ? github.pending.id : undefined;
  const [error, setError] = useState<string>();
  const submitRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 请求期间表单控件被禁用。若用户没有主动移走焦点，失败后可直接重试。
    if (error && !busy && document.activeElement === document.body) returnFocus(submitRef.current);
  }, [busy, error]);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const afterDisconnect = useRef<Disconnect | null>(null);
  useLayoutEffect(() => {
    if (busy) return;
    if (!afterDisconnect.current) {
      // 从另一页进入时，原按钮已被卸载。只在焦点仍留在页签时滚到出错的卡片。
      if (document.activeElement?.getAttribute("role") === "tab")
        alertRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const { button, index } = afterDisconnect.current;
    afterDisconnect.current = null;
    // 等待期间用户已移到别处时，保留新焦点和滚动位置。
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    if (button.isConnected) {
      returnFocus(button);
      alertRef.current?.scrollIntoView?.({ block: "nearest" });
    } else {
      const next = github.connections[Math.min(index, github.connections.length - 1)];
      returnFocus(openers.current.get(next?.id ?? "new") ?? connectedTab?.current);
    }
  }, [busy, github.disconnectError, github.connections, connectedTab]);

  if (connectedTab && github.connections.length === 0) return null;
  const adding = editing === "new";
  const valid = githubRepositorySchema.safeParse(repository).success;
  // 零授权时没有 grantId 可用来判断服务端是否支持按增删修改。
  const supportsChanges = github.supportsRoomChanges ?? granted.length > 0;
  const legacy = !!editing && !adding && (!supportsChanges || granted.some((g) => !g.grantId));
  const limitExceeded = selected.length > GITHUB_ROOM_LIMIT;
  const blocked = legacy
    ? t("请更新 SuperHive 服务端后再修改房间授权。")
    : limitExceeded
      ? t("每个仓库最多可授权 {0} 个房间。", { 0: GITHUB_ROOM_LIMIT })
      : undefined;
  const problem = verifying ? undefined : (blocked ?? error);
  const warning = problem && (
    <p role="alert" className="room-dialog-error">
      {problem}
    </p>
  );
  const start = (connection?: GithubConnection) => {
    openedFrom(connection?.id ?? "new");
    setEditingId(connection?.id ?? "new");
    setRoomQuery("");
    setRepository(connection?.repository ?? "");
    setChanges({ add: [], remove: [] });
    setError(undefined);
  };
  const save = async (disconnect?: Disconnect) => {
    if (busy || (!disconnect && blocked)) return;
    if (
      disconnect &&
      !(await confirmAction({
        title: t("断开 {0}？", { 0: disconnect.connection.repository }),
        fallbackFocus: disconnect.button,
        message: t(
          "所有房间将失去此仓库的访问权限，正在等待的跟踪将停止。GitHub 上的运行不受影响。",
        ),
        confirmLabel: t("断开"),
        danger: true,
      }))
    )
      return;
    if (disconnect) afterDisconnect.current = disconnect;
    setError(undefined);
    try {
      if (disconnect) await github.change({ method: "DELETE", id: disconnect.connection.id });
      else if (editing === "new")
        await github.change({
          method: "POST",
          body: { repository: repository.trim(), rooms: add },
        });
      else if (editing)
        await github.change({ method: "PATCH", id: editing.id, body: { add, remove } });
      setEditingId(undefined);
    } catch (reason) {
      setError(message(reason));
    }
  };
  const match = (r: GithubRoom, room: GithubRoom) =>
    r.id === room.id && r.createdAt === room.createdAt;
  const roomOptions = [...rooms];
  if (editing && editing !== "new") {
    for (const room of editing.rooms) {
      if (!rooms.some((r) => match(r, room)))
        roomOptions.push({ ...room, name: room.id + " · " + t("已归档") });
    }
  }
  const searchable = roomOptions.length > 8;
  const query = searchable ? roomQuery.trim().toLowerCase() : "";
  const visibleRooms = query
    ? roomOptions.filter(
        (room) => room.name.toLowerCase().includes(query) || room.id.toLowerCase().includes(query),
      )
    : roomOptions;
  return (
    <div className="connector-accounts">
      {!connectedTab && !editing && (
        <div className="connector-accounts-head">
          <h4 className="connectors-heading">{t("公开仓库")}</h4>
          <Button ref={opener("new")} size="sm" disabled={busy} onClick={() => start()}>
            {t("添加公开仓库")}
          </Button>
        </div>
      )}
      {editing ? (
        <form
          className="mail-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="mail-field">
            <label>
              <span>{t("公开仓库")}</span>
              <Input
                autoFocus
                readOnly={!adding}
                autoComplete="off"
                spellCheck={false}
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
                disabled={busy}
                invalid={!!repository && !valid}
                placeholder="owner/repo"
              />
            </label>
            {repository && !valid && (
              <small className="im-failed">{t("请填写 owner/repo，不含网址或路径。")}</small>
            )}
          </div>
          {/* 旧服务只读，进入表单时就要看见原因，不应等用户滚过整份房间列表。 */}
          {legacy && warning}
          <div className="github-room-picker" role="group" aria-label={t("可用房间")}>
            <h4 className="connectors-heading">
              {t("可用房间")}
              {searchable && (
                <span className="connectors-count" aria-live="polite">
                  {selected.length >= GITHUB_ROOM_LIMIT
                    ? t("已选 {0} / {1} 个房间", { 0: selected.length, 1: GITHUB_ROOM_LIMIT })
                    : t("已选 {0} 个房间", { 0: selected.length })}
                </span>
              )}
            </h4>
            {searchable && (
              <Input
                type="search"
                aria-label={t("筛选房间")}
                placeholder={t("筛选房间")}
                value={roomQuery}
                disabled={busy}
                onChange={(event) => setRoomQuery(event.target.value)}
                onClear={() => setRoomQuery("")}
                onKeyDown={(event) => {
                  // 搜索框回车不能提交授权变更。
                  if (event.key === "Enter" && !event.nativeEvent.isComposing)
                    event.preventDefault();
                }}
              />
            )}
            <div className="github-rooms">
              {visibleRooms.length === 0 && (
                <span className="connectors-empty">
                  {query ? t("没有匹配结果") : t("暂无可用房间")}
                </span>
              )}
              {visibleRooms.map((room) => (
                <label key={room.id + ":" + room.createdAt}>
                  <Checkbox
                    checked={selected.some((r) => match(r, room))}
                    disabled={busy || legacy}
                    onChange={(event) => {
                      const { id, createdAt } = room;
                      const grant = granted.find((g) => match(g, room));
                      const next = {
                        add: add.filter((r) => r.id !== id),
                        remove: remove.filter((r) => r.id !== id),
                      };
                      if (event.target.checked && !grant) next.add.push({ id, createdAt });
                      if (!event.target.checked && grant) next.remove.push(grant);
                      setChanges(next);
                      setError(undefined);
                    }}
                  />
                  {room.name}
                </label>
              ))}
            </div>
          </div>
          {!legacy &&
            (warning || (
              <p className="connectors-empty">
                {!adding
                  ? t("移除房间会停止该房间的跟踪，重新授权不会恢复。")
                  : selected.length
                    ? t("新房间不会自动获得授权。")
                    : t("请至少选择一个房间。新房间不会自动获得授权。")}
              </p>
            ))}
          <div className="dialog-actions">
            <Button
              disabled={!!github.pending}
              onClick={() => {
                setEditingId(undefined);
                setError(undefined);
              }}
            >
              {t("取消")}
            </Button>
            <Tooltip content={verifying ? github.issue?.message : blocked}>
              <Button
                ref={submitRef}
                type="submit"
                variant="primary"
                aria-label={adding ? t("验证并连接") : t("保存")}
                loading={!!github.pending}
                disabled={!valid || (adding && !selected.length) || busy || !!blocked}
              >
                {adding ? t("验证并连接") : t("保存")}
              </Button>
            </Tooltip>
          </div>
        </form>
      ) : (
        github.connections.length > 0 && (
          <ul className="im-cards" aria-label="GitHub">
            {github.connections.map((connection, index) => (
              <li className="im-card mail-card github-card" key={connection.id}>
                <div className="im-card-head">
                  <GithubMark />
                  <div className="im-card-title">
                    <strong>{connection.repository}</strong>
                    <small>GitHub Actions</small>
                  </div>
                  <div className="im-card-actions">
                    <Button
                      ref={opener(connection.id)}
                      size="sm"
                      disabled={busy}
                      onClick={() => start(connection)}
                    >
                      {t("修改房间")}
                    </Button>
                    {/* 等待断开时保留按钮焦点，避免原生 disabled 让 Tab 跳出弹窗。 */}
                    <Button
                      size="sm"
                      tone="danger"
                      aria-disabled={busy}
                      aria-label={t("断开")}
                      onFocus={(event) => {
                        // 切换页签后用户仍可以用键盘聚焦正在断开的卡片。
                        if (disconnectingId === connection.id)
                          afterDisconnect.current = {
                            connection,
                            index,
                            button: event.currentTarget,
                          };
                      }}
                      onClick={(event) => {
                        if (!busy) void save({ connection, index, button: event.currentTarget });
                      }}
                    >
                      {disconnectingId === connection.id ? t("断开中…") : t("断开")}
                    </Button>
                  </div>
                </div>
                {github.disconnectError?.id === connection.id && (
                  <p ref={alertRef} role="alert" className="room-dialog-error">
                    {github.disconnectError.message}
                  </p>
                )}
                <div className="mail-rooms" role="group" aria-label={t("可用房间")}>
                  {connection.rooms.length ? (
                    connection.rooms.map((r) => (
                      <span key={r.id} className="mail-room-chip">
                        <span className="mail-room-name">
                          # {rooms.find((room) => match(r, room))?.name ?? r.id}
                        </span>
                      </span>
                    ))
                  ) : (
                    <small>{t("未授权任何房间")}</small>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}
