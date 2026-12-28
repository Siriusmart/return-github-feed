import { useState } from "react";
import {
  PLUGIN_MAX_ROOMS,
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
import { ControlRow } from "./control-row";
import { Input } from "./input";
import { Select, SELECT_FILTER_THRESHOLD } from "./select";
import { Checkbox } from "./checkbox";
import { Tooltip } from "./tooltip";
import { getLocale, t } from "./i18n";
import { confirmAction } from "./confirm-dialog";

export type PluginRoomOption = { id: string; name: string; createdAt: string };
type Access = Omit<PluginRoom, "roomId" | "createdAt">;

function roomLabel(room: PluginRoomOption) {
  return room.name === room.id ? "#" + room.id : room.name + " · #" + room.id;
}

// 全选保存当时的房间身份。刷新后新建的房间（含同名重建）都需要重新勾选。
function roomKey(room: PluginRoomOption) {
  return room.id + ":" + room.createdAt;
}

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
  const active = new Map(rooms.map((r) => [r.id, r.createdAt]));
  const previous = (plugin.grant?.rooms ?? []).filter(
    (r) => !active.has(r.roomId) || active.get(r.roomId) === r.createdAt,
  );
  const pending = new Set(
    plugin.pendingRooms?.filter((r) => active.get(r.roomId) === r.createdAt).map((r) => r.roomId),
  );
  const [selected, setSelected] = useState(
    previous.find((r) => active.has(r.roomId))?.roomId ??
      pending.values().next().value ??
      rooms[0]?.id,
  );
  const current = rooms.find((room) => room.id === selected) ?? rooms[0];
  if (!current) return <p className="settings-note">{t("请先创建房间。")}</p>;
  const approval = reviewedApproval(plugin);
  if (!approval) return null;
  // 同清单重装也要清空旧权限草稿，保留正在编辑的房间。
  return (
    <RoomPermissions
      key={[
        approval.approvalVersion,
        plugin.revision,
        plugin.grant?.grantedAt,
        plugin.state,
        !!plugin.pendingRooms?.length,
      ].join(":")}
      {...props}
      approval={approval}
      previous={previous}
      pending={pending}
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
  pending,
  current,
  onSelect,
}: AccessProps & {
  approval: PluginApproval;
  previous: PluginRoom[];
  pending: Set<string>;
  current: PluginRoomOption;
  onSelect: (id: string) => void;
}) {
  const [drafts, setDrafts] = useState<Map<string, Access>>(new Map());
  const [batch, setBatch] = useState<{ keys: Set<string>; access: Access }>();
  const approved = plugin.state === "enabled" ? previous : [];
  const review =
    plugin.state === "needs-approval" && !!(plugin.grant || plugin.pendingRooms?.length);
  const enabled = new Set(approved.map((r) => r.roomId));
  const available = rooms.filter((r) => !enabled.has(r.id) && !pending.has(r.id));
  const existing = approved.find((room) => room.roomId === current.id);
  const pins = new Map<string, LocalPlugin>();
  for (const item of others)
    for (const r of item.grant?.rooms ?? [])
      if (r.pin) pins.set(r.roomId + ":" + r.createdAt, item);
  const pinned = pins.get(roomKey(current));
  const sideTab = plugin.panels?.find((p) => p.placement === "side-tab");
  const operations = pluginOperations.filter(
    (op) =>
      op === "read" || plugin.resources?.some((r) => r.actions.some((a) => a.operation === op)),
  );
  const defaults: Access = {
    pin: !!sideTab,
    owner: operations.filter((op) => op !== "delete"),
    guest: [],
    agent: [],
    guestAgent: [],
  };
  const active = batch?.access ?? drafts.get(roomKey(current)) ?? existing ?? defaults;
  const update = (access: Access) => {
    if (batch) setBatch({ ...batch, access });
    else setDrafts(new Map(drafts).set(roomKey(current), access));
  };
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
  // 服务端已剔除删除、同名重建的旧记录。追加时带回归档配置，防止提交前房间已恢复。
  const remaining = batch ? approved : approved.filter((r) => r.roomId !== current.id);
  const targets = batch ? available.filter((r) => batch.keys.has(roomKey(r))) : [current];
  // 归档房间在服务端原样保留，也计入上限。
  const capacity = PLUGIN_MAX_ROOMS - approved.length;
  const overLimit = (!!batch || !existing) && targets.length > capacity;
  const disabledReason = overLimit
    ? t("每个插件最多启用 {0} 个房间，本次最多选 {1} 个。", {
        0: PLUGIN_MAX_ROOMS,
        1: capacity,
      })
    : !targets.length
      ? t("请先勾选房间。")
      : undefined;
  const apply = () => {
    if (busy || disabledReason || (batch && review)) return;
    const access = { ...active };
    for (const group of pluginGroups) {
      access[group] =
        !plugin.guests && (group === "guest" || group === "guestAgent")
          ? []
          : active[group].filter((op) => operations.includes(op));
    }
    if (batch && !existing) onSelect(targets[0]!.id);
    // 接口替换整份授权。只向新增或正在编辑的房间应用草稿，其余授权原样保留。
    commit([
      ...remaining,
      ...targets.map((room) => ({
        ...access,
        roomId: room.id,
        createdAt: room.createdAt,
        pin: !!sideTab && access.pin && !pins.has(roomKey(room)),
      })),
    ]);
  };
  return (
    <div className="plugin-access">
      <ControlRow>
        {batch ? (
          <small>{t("所选房间使用相同权限。")}</small>
        ) : (
          <Select
            aria-label={t("启用房间")}
            value={current.id}
            onChange={onSelect}
            disabled={busy}
            options={rooms.map((room) => ({
              value: room.id,
              label: roomLabel(room),
              ...(enabled.has(room.id)
                ? { tag: t("已启用") }
                : pending.has(room.id)
                  ? { tag: t("待重审") }
                  : {}),
            }))}
          />
        )}
        {!review && (batch || available.length > 1) && (
          <Button
            disabled={busy}
            onClick={() => setBatch(batch ? undefined : { keys: new Set(), access: defaults })}
          >
            {batch ? t("返回单个房间") : t("批量启用")}
          </Button>
        )}
      </ControlRow>
      {batch && (
        <BatchRooms
          rooms={available}
          selected={batch.keys}
          count={targets.length}
          pins={sideTab ? pins : undefined}
          disabled={busy}
          onChange={(keys) => setBatch({ ...batch, keys })}
        />
      )}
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
        (!batch && pinned ? (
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
            {batch && targets.some((r) => pins.has(roomKey(r))) && (
              <small>{t("跳过已有固定面板的房间")}</small>
            )}
          </label>
        ))}
      {review && <p className="settings-note">{t("清单已变更，请逐个房间重新批准。")}</p>}
      {!review && pending.size > 0 && (
        <p className="settings-note">{t("标为「待重审」的房间需单独批准。")}</p>
      )}
      {overLimit && (
        <p className="settings-note warning" role="alert">
          {disabledReason}
        </p>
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
        {!batch && existing && rooms.some((r) => r.id !== current.id && enabled.has(r.id)) && (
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
        <Tooltip content={disabledReason}>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={busy || !!disabledReason}
            onClick={apply}
          >
            {batch
              ? t("批准并启用 {0} 个房间", { 0: targets.length })
              : review || pending.has(current.id)
                ? t("重新批准")
                : plugin.state === "needs-approval"
                  ? t("批准并启用")
                  : existing
                    ? t("保存权限")
                    : t("在此房间启用")}
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

function BatchRooms({
  rooms,
  selected,
  count,
  pins,
  disabled,
  onChange,
}: {
  rooms: PluginRoomOption[];
  selected: Set<string>;
  count: number;
  pins: Map<string, LocalPlugin> | undefined;
  disabled: boolean;
  onChange: (keys: Set<string>) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const visible = needle
    ? rooms.filter((room) => roomLabel(room).toLocaleLowerCase().includes(needle))
    : rooms;
  const checked = visible.filter((room) => selected.has(roomKey(room))).length;
  const toggle = (items: PluginRoomOption[], add: boolean) => {
    const keys = new Set(selected);
    for (const room of items) {
      if (add) keys.add(roomKey(room));
      else keys.delete(roomKey(room));
    }
    onChange(keys);
  };
  return (
    <div className="plugin-batch" role="group" aria-label={t("启用房间")}>
      {(rooms.length > SELECT_FILTER_THRESHOLD || query) && (
        <Input
          type="search"
          aria-label={t("过滤房间")}
          placeholder={t("过滤房间")}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
      )}
      <div className="plugin-batch-head">
        <label>
          <Checkbox
            ref={(input) => {
              if (input) input.indeterminate = checked > 0 && checked < visible.length;
            }}
            checked={checked > 0 && checked === visible.length}
            disabled={disabled || !visible.length}
            onChange={(event) => toggle(visible, event.target.checked)}
          />
          {needle ? t("全选筛选结果") : t("全选未启用的房间")}
        </label>
        <small aria-live="polite">
          {count > checked
            ? t("已选 {0} 个，含筛选外 {1} 个", { 0: count, 1: count - checked })
            : t("已选 {0} 个房间", { 0: count })}
        </small>
      </div>
      <div className="plugin-batch-list">
        {!visible.length && <p className="settings-note">{t("没有匹配结果")}</p>}
        {visible.map((room) => {
          const key = roomKey(room);
          const pinned = pins?.get(key);
          return (
            <label key={key}>
              <Checkbox
                aria-label={roomLabel(room)}
                checked={selected.has(key)}
                disabled={disabled}
                onChange={(event) => toggle([room], event.target.checked)}
              />
              <span>{roomLabel(room)}</span>
              {pinned && (
                <small>
                  {t("已固定「{0}」，本面板放在「插件」里。", { 0: pluginDisplayName(pinned) })}
                </small>
              )}
            </label>
          );
        })}
      </div>
    </div>
  );
}
