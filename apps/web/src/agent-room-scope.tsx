import { useId, useState, type Dispatch, type SetStateAction } from "react";
import {
  agentJoinsRoom,
  withAgentRoom,
  type LocalAgent,
  type RoomSummary,
  type Participant,
  type AgentRoomScope,
} from "@superhive/protocol";
import { Checkbox, Radio } from "./checkbox";
import { Button } from "./button";
import { t } from "./i18n";

type Rooms = { rooms: RoomSummary[]; current: string };
export function waitingForRoom(agent: LocalAgent, rooms?: RoomSummary[]) {
  return (
    agent.status === "starting" &&
    rooms &&
    rooms.length > 0 &&
    !rooms.some((room) => !room.archivedAt && agentJoinsRoom(agent.roomScope, room.id))
  );
}

export function AgentRoomPicker({
  rooms,
  current,
  value,
  onChange,
  disabled,
}: Rooms & {
  value: AgentRoomScope | undefined;
  onChange: (scope: AgentRoomScope) => void;
  disabled: boolean;
}) {
  const name = useId();
  const selected = value?.mode === "selected";
  const active = rooms.filter((room) => !room.archivedAt);
  return (
    <fieldset className="agent-room-picker" disabled={disabled}>
      <legend>{t("加入房间")}</legend>
      <label>
        <Radio
          name={name}
          checked={!selected}
          onChange={() => onChange({ mode: "all", except: [] })}
        />
        {t("全部未归档房间（含以后新建的房间）")}
      </label>
      <label>
        <Radio
          name={name}
          checked={selected}
          onChange={() => onChange({ mode: "selected", rooms: [current] })}
        />
        {t("指定房间")}
      </label>
      {selected || value?.except.length ? (
        <div className="agent-room-list">
          {active.map((room) => (
            <label key={room.id}>
              <Checkbox
                checked={agentJoinsRoom(value, room.id)}
                onChange={(event) => onChange(withAgentRoom(value, room.id, event.target.checked))}
              />
              <span>
                {room.name}
                {room.name !== room.id && " #" + room.id}
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {!active.some((room) => agentJoinsRoom(value, room.id)) && (
        <small>{t("未选中任何房间，Agent 将等待加入。")}</small>
      )}
      {value?.mode === "all" && value.except.length > 0 && (
        <small>{t("已排除未勾选的房间，仍会自动加入新房间。")}</small>
      )}
    </fieldset>
  );
}

export function AgentRoomSettings({
  rooms,
  current,
  agent,
  save,
}: Rooms & { agent: LocalAgent; save: (id: string, scope: AgentRoomScope) => Promise<void> }) {
  const [draft, setDraft] = useState<AgentRoomScope>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit() {
    if (!draft) return;
    setBusy(true);
    setError(undefined);
    try {
      await save(agent.id, draft);
      setDraft(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <AgentRoomPicker
        rooms={rooms}
        current={current}
        value={draft ?? agent.roomScope}
        onChange={setDraft}
        disabled={busy}
      />
      {draft && (
        <Button type="button" disabled={busy} onClick={() => void submit()}>
          {busy ? t("保存中…") : t("保存房间范围")}
        </Button>
      )}
      {error && (
        <p className="local-agent-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

type Changes = Record<string, boolean>;
export function RoomAgentPicker({
  agents,
  participants,
  roomId,
  changes,
  setChanges,
  disabled,
}: {
  agents: LocalAgent[];
  participants: Participant[];
  roomId: string | undefined;
  changes: Changes;
  setChanges: Dispatch<SetStateAction<Changes>>;
  disabled: boolean;
}) {
  const members = participants.filter(
    (member) =>
      member.roomId === roomId && member.type === "agent" && (!member.hidden || member.roomBlocked),
  );
  const guestNames = new Set(
    members.filter((m) => m.access).map((m) => m.username.toLocaleLowerCase()),
  );
  const choices = agents
    .filter((a) => !guestNames.has(a.name.toLocaleLowerCase()))
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      join: roomId ? agentJoinsRoom(agent.roomScope, roomId) : agent.roomScope?.mode !== "selected",
    }));
  const managed = new Set(choices.map((a) => a.name.toLocaleLowerCase()));
  for (const member of members) {
    if (!managed.has(member.username.toLocaleLowerCase()))
      choices.push({ id: member.id, name: member.username, join: !member.roomBlocked });
  }
  if (!choices.length) return null;
  return (
    <fieldset className="agent-room-picker" disabled={disabled}>
      <legend>{t("房间 Agent")}</legend>
      <div className="agent-room-list">
        {choices.map(({ id, name, join }) => (
          <label key={id}>
            <Checkbox
              checked={changes[id] ?? join}
              onChange={(event) => {
                const checked = event.target.checked;
                setChanges((previous) => {
                  const next = { ...previous };
                  if (checked === join) delete next[id];
                  else next[id] = checked;
                  return next;
                });
              }}
            />
            <span>@{name}</span>
          </label>
        ))}
      </div>
      <small>
        {roomId
          ? t("取消勾选会移出该 Agent 并阻止它重新加入，仅影响这个房间。")
          : t("勾选要加入新房间的本机 Agent。")}
      </small>
    </fieldset>
  );
}
