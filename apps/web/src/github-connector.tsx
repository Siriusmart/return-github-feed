import { useCallback, useEffect, useState } from "react";
import {
  githubRepositorySchema,
  type GithubRoom,
  type GithubConnection,
} from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { confirmAction } from "./confirm-dialog";
import { t } from "./i18n";
import { Input } from "./input";
import { serverError } from "./server-text";

type Room = GithubRoom & { name: string };
type State = { enabled: boolean; connections: GithubConnection[] };

export function useGithubConnections(base: string, token: string) {
  const [state, setState] = useState<State>();
  const [error, setError] = useState<string>();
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
        throw new Error(serverError(result) ?? t("请求失败 ({0})", { 0: response.status }));
      return result;
    },
    [base, token],
  );

  const reload = useCallback(async () => {
    try {
      setState(await request("GET"));
      setError(undefined);
    } catch (reason) {
      setError(String(reason));
    }
  }, [request]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const change = async (method: "POST" | "PATCH" | "DELETE", id?: string, body?: unknown) => {
    await request(method, id, body);
    await reload();
  };
  return {
    connections: state?.connections ?? [],
    enabled: state?.enabled !== false,
    error,
    change,
    reload,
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
  connectedOnly = false,
}: {
  github: ReturnType<typeof useGithubConnections>;
  rooms: Room[];
  connectedOnly?: boolean;
}) {
  const [editing, setEditing] = useState<GithubConnection | "new" | undefined>();
  const [repository, setRepository] = useState("");
  const [selected, setSelected] = useState<GithubRoom[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const adding = editing === "new";
  const valid = githubRepositorySchema.safeParse(repository).success;
  const start = (connection?: GithubConnection) => {
    setEditing(connection ?? "new");
    setRepository(connection?.repository ?? "");
    setSelected(connection?.rooms ?? []);
    setError(undefined);
  };
  const save = async (disconnect?: GithubConnection) => {
    if (
      disconnect &&
      !(await confirmAction({
        title: t("断开 {0}？", { 0: disconnect.repository }),
        message: t(
          "所有房间将失去此仓库的访问权限，正在等待的跟踪将停止。GitHub 上的运行不受影响。",
        ),
        confirmLabel: t("断开"),
        danger: true,
      }))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      if (disconnect) await github.change("DELETE", disconnect.id);
      else if (editing === "new")
        await github.change("POST", undefined, { repository: repository.trim(), rooms: selected });
      else if (editing) await github.change("PATCH", editing.id, { rooms: selected });
      setEditing(undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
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
  return (
    <div className="connector-accounts">
      {!connectedOnly && !editing && (
        <div className="connector-accounts-head">
          <h4 className="connectors-heading">{t("公开仓库")}</h4>
          <Button size="sm" onClick={() => start()}>
            {t("添加公开仓库")}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="room-dialog-error">
          {error}
        </p>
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
                autoFocus={adding}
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
          <div role="group" aria-label={t("可用房间")}>
            <h4 className="connectors-heading">{t("可用房间")}</h4>
            <div className="github-rooms">
              {roomOptions.map((room) => (
                <label key={room.id}>
                  <Checkbox
                    checked={selected.some((r) => match(r, room))}
                    disabled={busy}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selected, { id: room.id, createdAt: room.createdAt }]
                          : selected.filter((r) => !match(r, room)),
                      )
                    }
                  />
                  {room.name}
                </label>
              ))}
            </div>
          </div>
          <p className="connectors-empty">
            {adding
              ? t("请至少选择一个房间。新房间不会自动获得授权。")
              : t("移除房间会停止该房间的跟踪，重新授权不会恢复。")}
          </p>
          <div className="dialog-actions">
            <Button
              disabled={busy}
              onClick={() => {
                setEditing(undefined);
                setError(undefined);
              }}
            >
              {t("取消")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!valid || (adding && !selected.length) || busy}
            >
              {adding ? t("验证并连接") : t("保存")}
            </Button>
          </div>
        </form>
      ) : (
        github.connections.length > 0 && (
          <ul className="im-cards" aria-label="GitHub">
            {github.connections.map((connection) => (
              <li className="im-card mail-card" key={connection.id}>
                <div className="im-card-head">
                  <GithubMark />
                  <div className="im-card-title">
                    <strong>{connection.repository}</strong>
                    <small>GitHub Actions</small>
                  </div>
                  <div className="im-card-actions">
                    <Button size="sm" disabled={busy} onClick={() => start(connection)}>
                      {t("修改房间")}
                    </Button>
                    <Button
                      size="sm"
                      tone="danger"
                      disabled={busy}
                      onClick={() => void save(connection)}
                    >
                      {t("断开")}
                    </Button>
                  </div>
                </div>
                <div className="mail-rooms" role="group" aria-label={t("可用房间")}>
                  {connection.rooms.length ? (
                    connection.rooms.map((r) => (
                      <span key={r.id} className="mail-room-chip">
                        # {rooms.find((room) => match(r, room))?.name ?? r.id}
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
