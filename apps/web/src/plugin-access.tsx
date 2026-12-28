import { useState } from "react";
import {
  pluginGroups,
  pluginOperations,
  type LocalPlugin,
  type PluginApproval,
  type PluginGroup,
  type PluginOperation,
  type PluginRoom,
  type PluginSummary,
} from "@superhive/protocol";
import { Button } from "./button";
import { Select } from "./select";
import { Checkbox } from "./checkbox";
import { getLocale, t } from "./i18n";
import { confirmAction } from "./confirm-dialog";

export type PluginRoomOption = { id: string; name: string; createdAt: string };

export function pluginDisplayName(plugin: Pick<LocalPlugin, "nameEn" | "name" | "id">) {
  return (getLocale() === "en" ? plugin.nameEn : undefined) ?? plugin.name ?? plugin.id;
}

export function panelTitle(panel: PluginSummary["panels"][number]) {
  return getLocale() === "en" ? (panel.titleEn ?? panel.title) : panel.title;
}

export function reviewedApproval(plugin: LocalPlugin): PluginApproval | undefined {
  const { revision, approvalVersion } = plugin;
  if (!revision || !approvalVersion) return;
  return { revision, approvalVersion, previous: plugin.grant?.grantedAt ?? null };
}

type AccessProps = {
  plugin: LocalPlugin;
  rooms: PluginRoomOption[];
  others: LocalPlugin[];
  busy: boolean;
  saving?: boolean;
  openRoom?: ((room: PluginRoomOption) => void) | undefined;
  save: (approval: PluginApproval) => void;
};

export function PluginAccessEditor(props: AccessProps) {
  const { plugin, rooms } = props;
  const previous = (plugin.grant?.rooms ?? []).filter((r) =>
    rooms.some((room) => room.id === r.roomId && r.createdAt === room.createdAt),
  );
  const [selected, setSelected] = useState(previous[0]?.roomId ?? rooms[0]?.id);
  const current = rooms.find((room) => room.id === selected) ?? rooms[0];
  if (!current) return <p className="settings-note">{t("请先创建房间。")}</p>;
  const approval = reviewedApproval(plugin);
  if (!approval) return null;
  // 同清单重装也要清空旧权限草稿，保留正在编辑的房间。
  return (
    <RoomPermissions
      key={approval.approvalVersion}
      {...props}
      approval={approval}
      previous={previous}
      current={current}
      onSelect={setSelected}
    />
  );
}

function RoomPermissions({
  plugin,
  approval,
  rooms,
  others,
  openRoom,
  busy,
  saving,
  save,
  previous,
  current,
  onSelect,
}: AccessProps & {
  approval: PluginApproval;
  previous: PluginRoom[];
  current: PluginRoomOption;
  onSelect: (id: string) => void;
}) {
  const [drafts, setDrafts] = useState<Map<string, PluginRoom>>(new Map());
  // 清单变更后只批准当前房间，不用旧授权替其他房间同意新增权限。
  const approved = plugin.state === "enabled" ? previous : [];
  const existing = approved.find((room) => room.roomId === current.id);
  const pinned = others.find((item) =>
    item.grant?.rooms?.some(
      (room) => room.roomId === current.id && room.createdAt === current.createdAt && room.pin,
    ),
  );
  const sideTab = plugin.panels?.find((p) => p.placement === "side-tab");
  const operations = pluginOperations.filter(
    (op) =>
      op === "read" || plugin.resources?.some((r) => r.actions.some((a) => a.operation === op)),
  );
  const draft = drafts.get(current.id);
  const active = (draft?.createdAt === current.createdAt ? draft : undefined) ??
    existing ?? {
      roomId: current.id,
      createdAt: current.createdAt,
      pin: Boolean(sideTab && !pinned),
      owner: operations.filter((op) => op !== "delete"),
      guest: [],
      agent: [],
      guestAgent: [],
    };
  const update = (next: PluginRoom) => setDrafts(new Map(drafts).set(current.id, next));
  const groupLabels = {
    owner: t("房主"),
    agent: t("房主的 Agent"),
    guest: t("访客"),
    guestAgent: t("访客的 Agent"),
  };
  const labels = { read: t("查看"), create: t("新建"), update: t("修改"), delete: t("删除") };
  const toggle = (group: PluginGroup, op: PluginOperation) => {
    const previous: PluginOperation[] = active[group];
    const next = previous.includes(op)
      ? op === "read"
        ? []
        : previous.filter((right) => right !== op)
      : [...new Set<PluginOperation>(["read", ...previous, op])];
    update({ ...active, [group]: next });
  };
  const commit = (next: PluginRoom[]) => save({ ...approval, rooms: next });
  const remaining = approved.filter((r) => r.roomId !== current.id);
  const apply = () => {
    const next = [...remaining, active].map((r) => {
      const room = { ...r, pin: !!sideTab && r.pin && !(r.roomId === current.id && pinned) };
      for (const group of pluginGroups) {
        room[group] =
          !plugin.guests && (group === "guest" || group === "guestAgent")
            ? []
            : r[group].filter((op) => operations.includes(op));
      }
      return room;
    });
    commit(next);
  };
  return (
    <div className="plugin-access">
      <Select
        aria-label={t("启用房间")}
        value={current.id}
        onChange={onSelect}
        disabled={busy}
        options={rooms.map((room) => ({
          value: room.id,
          label: room.name === room.id ? "#" + room.id : room.name + " · #" + room.id,
          ...(approved.some((r) => r.roomId === room.id) ? { tag: t("已启用") } : {}),
        }))}
      />
      <table aria-label={t("房间权限")}>
        <thead>
          <tr>
            <th scope="col">{t("成员组")}</th>
            {operations.map((op) => (
              <th key={op} scope="col">
                {labels[op]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pluginGroups
            .filter((g) => plugin.guests || g === "owner" || g === "agent")
            .map((group) => (
              <tr key={group}>
                <th scope="row">{groupLabels[group]}</th>
                {operations.map((op) => (
                  <td key={op}>
                    {group === "owner" && op === "read" ? (
                      t("始终")
                    ) : (
                      <Checkbox
                        aria-label={groupLabels[group] + " · " + labels[op]}
                        checked={(active[group] as PluginOperation[]).includes(op)}
                        disabled={busy}
                        onChange={() => toggle(group, op)}
                      />
                    )}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
      {sideTab &&
        (pinned ? (
          <small>
            {t("已固定「{0}」，本面板放在「插件」里。", { 0: pluginDisplayName(pinned) })}
          </small>
        ) : (
          <label>
            <Checkbox
              checked={active.pin}
              disabled={busy}
              onChange={() => update({ ...active, pin: !active.pin })}
            />
            {t("固定「{0}」到侧栏", {
              0: getLocale() === "en" ? (sideTab.titleEn ?? sideTab.title) : sideTab.title,
            })}
          </label>
        ))}
      {plugin.state === "needs-approval" && previous.length > 1 && (
        <p className="settings-note">{t("清单已变更，请逐个房间重新批准。")}</p>
      )}
      {/* 只有保存过的配置可以直接打开，编辑草稿时先保留「保存权限」。 */}
      {openRoom && existing?.owner.includes("read") && active === existing && (
        <div className="plugin-open-banner">
          <span>
            {t("已在 #{0} 启用，面板在右侧栏「{1}」。", {
              0: current.id,
              1: existing.pin && sideTab ? panelTitle(sideTab) : t("插件"),
            })}
          </span>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => openRoom(current)}>
            {t("去房间打开")}
          </Button>
        </div>
      )}
      <div className="plugin-row-actions">
        {existing && remaining.length > 0 && (
          <Button
            size="sm"
            tone="danger"
            disabled={busy}
            onClick={async () => {
              if (
                await confirmAction({
                  title: t("在 #{0} 停用？", { 0: current.id }),
                  message: t("关闭房间里的插件，已有记录会保留。"),
                  confirmLabel: t("停用"),
                  danger: true,
                })
              )
                commit(remaining);
            }}
          >
            {t("在此房间停用")}
          </Button>
        )}
        <Button size="sm" variant="primary" loading={saving} disabled={busy} onClick={apply}>
          {plugin.state === "needs-approval"
            ? plugin.grant
              ? t("重新批准")
              : t("批准并启用")
            : existing
              ? t("保存权限")
              : t("在此房间启用")}
        </Button>
      </div>
    </div>
  );
}
