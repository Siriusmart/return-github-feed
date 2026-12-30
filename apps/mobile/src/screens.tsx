import { useMemo, useState } from "react";
import { View, ScrollView, FlatList } from "react-native";
import { randomUUID } from "expo-crypto";
import { LIMITS, type InvocationStatus, type QuestionSpec } from "@superhive/protocol";
import type {
  MobileArtifact,
  MobileRoom,
  MobileSync,
  MobileTask,
} from "@superhive/protocol/mobile";
import { roomIdentifier, roomTitle, submissionId, toggleOption, type Client } from "./client";
import {
  Avatar,
  Badge,
  Button,
  Empty,
  Field,
  Footer,
  Icon,
  Label,
  RoomId,
  questionStyle,
  Tap,
  grow,
  page,
  relative,
  row,
  usePalette,
} from "./ui";

type Choice = QuestionSpec["options"][number];
type Preset = { option: Choice; attempts: number };
export type Screen =
  | { type: "inbox" | "rooms" | "files" | "account" }
  | { type: "task"; room: string; task: string; questionId?: string; preset?: Preset }
  | { type: "room"; room: string; focus?: string; before?: number }
  | { type: "preview"; file: MobileArtifact };
export type Navigate = (screen: Screen, replace?: boolean) => void;
export type Actions = {
  client: Client;
  busy: boolean;
  disabled: boolean;
  perform: (operation: () => Promise<void>) => Promise<boolean>;
  go: Navigate;
};
const names: Record<InvocationStatus, string> = {
  waiting_human: "等你回答",
  queued: "排队中",
  running: "进行中",
  cancelling: "停止中",
  completed: "已完成",
  blocked: "等你放行",
  timed_out: "结果未知",
  failed: "执行失败",
  cancelled: "已停止",
};
function tone(status: InvocationStatus) {
  if (status === "failed" || status === "timed_out") return "bad";
  if (status === "blocked" || status === "waiting_human") return "warn";
  if (status === "completed") return "done";
  return status === "running" || status === "queued" ? "running" : "muted";
}
function taskPage(job: MobileTask, option?: Choice): Screen {
  return {
    type: "task",
    room: job.roomId,
    task: job.id,
    questionId: job.question?.id,
    preset: option && { option, attempts: job.attempts },
  };
}
function TaskRow({
  room,
  rooms,
  job,
  go,
}: {
  room: MobileRoom;
  rooms: readonly MobileRoom[];
  job: MobileTask;
  go: Navigate;
}) {
  const p = usePalette();
  const heading = job.question?.content || job.summary || names[job.status];
  const agent = room.agents.find((a) => a.username === job.agentName);
  return (
    <Tap
      label={roomTitle(room, rooms) + " " + job.agentName + " " + names[job.status] + " " + heading}
      onPress={() => go(taskPage(job))}
      style={
        job.question
          ? questionStyle(p)
          : {
              gap: 6,
              paddingVertical: 12,
              borderBottomWidth: 1,
              borderColor: p.divider,
            }
      }
    >
      <View style={row}>
        <Avatar name={job.agentName} avatar={agent?.avatar} />
        <Label bold style={grow} lines={1}>
          {job.agentName}
        </Label>
        <Badge text={names[job.status]} tone={tone(job.status)} />
        <Label size={12} color={p.muted}>
          {relative(job.updatedAt)}
        </Label>
      </View>
      {heading !== names[job.status] && (
        <Label lines={3} bold={!!job.question}>
          {heading}
        </Label>
      )}
      <View style={row}>
        <Label style={grow} lines={1} size={13} color={p.muted}>
          # {room.name}
        </Label>
        <Icon name="next" size={16} color={p.muted} />
      </View>
      <RoomId id={roomIdentifier(room, rooms)} />
    </Tap>
  );
}
export function Inbox({ data, go }: { data: MobileSync; go: Navigate }) {
  const p = usePalette();
  const jobs = useMemo(
    () =>
      data.rooms
        .flatMap((room) => room.tasks.map((job) => ({ room, job })))
        .sort((a, b) => b.job.updatedAt.localeCompare(a.job.updatedAt)),
    [data],
  );
  const pending = jobs
    .filter((i) => ["waiting_human", "failed", "blocked", "timed_out"].includes(i.job.status))
    .sort((a, b) => Number(!!b.job.question) - Number(!!a.job.question));
  const running = jobs.filter((i) => ["running", "queued", "cancelling"].includes(i.job.status));
  const done = jobs.filter((i) => i.job.status === "completed").slice(0, 5);
  const entries = [...pending, ...running, ...done];
  return (
    <FlatList
      contentContainerStyle={page}
      data={entries}
      keyExtractor={(i) => i.job.id}
      ListHeaderComponent={
        <>
          <View style={row}>
            <Label bold size={20}>
              待我处理
            </Label>
            <View
              style={{
                backgroundColor: pending.length ? p.selected : p.surface,
                paddingHorizontal: 7,
                minWidth: 22,
                borderRadius: 11,
                alignItems: "center",
              }}
            >
              <Label size={14} bold color={pending.length ? p.amber : p.muted}>
                {pending.length}
              </Label>
            </View>
          </View>
          {!pending.length && (
            <Empty
              icon="check"
              title="暂时没有待处理"
              hint={data.rooms.length ? "有新问题时会显示在这里。" : "请在电脑上检查已授权的房间。"}
            />
          )}
        </>
      }
      renderItem={({ item }) => (
        <>
          {item === running[0] && (
            <Label bold size={16}>
              进行中
            </Label>
          )}
          {item === done[0] && (
            <Label bold size={16}>
              最近完成
            </Label>
          )}
          <TaskRow job={item.job} room={item.room} rooms={data.rooms} go={go} />
        </>
      )}
      ListFooterComponent={
        !entries.length && data.rooms.length ? (
          <Button icon="chat" label="去房间" quiet onPress={() => go({ type: "rooms" }, true)} />
        ) : undefined
      }
    />
  );
}
export function Rooms({ data, go }: { data: MobileSync; go: Navigate }) {
  const p = usePalette();
  const [q, setQ] = useState("");
  return (
    <View style={grow}>
      <View style={page}>
        <Label bold size={20}>
          房间
        </Label>
        {data.rooms.length > 8 && (
          <Field
            placeholder="搜索房间"
            accessibilityLabel="搜索房间"
            value={q}
            onChangeText={setQ}
          />
        )}
      </View>
      <FlatList
        data={data.rooms.filter((r) =>
          (r.name + " " + r.id).toLowerCase().includes(q.trim().toLowerCase()),
        )}
        contentContainerStyle={{ paddingHorizontal: 16 }}
        ListEmptyComponent={<Empty icon="chat" title={q ? "没有匹配的房间" : "没有已授权的房间"} />}
        renderItem={({ item: r }) => {
          const title = roomTitle(r, data.rooms);
          const busy = r.agents.filter((a) => a.status === "busy").length;
          const idle = r.agents.filter((a) => a.status === "online").length;
          return (
            <Tap
              label={title}
              onPress={() => go({ type: "room", room: r.id })}
              style={[row, { paddingVertical: 13, borderColor: p.divider, borderBottomWidth: 1 }]}
            >
              <Label color={p.muted} size={19}>
                #
              </Label>
              <View style={[grow, { gap: 5 }]}>
                <Label bold size={16} lines={2}>
                  {r.name}
                </Label>
                <RoomId id={roomIdentifier(r, data.rooms)} />
                <Label color={p.muted} size={13} lines={2}>
                  {!r.agents.length
                    ? "还没有 Agent"
                    : idle +
                      " 空闲 · " +
                      busy +
                      " 忙碌 · " +
                      (r.agents.length - idle - busy) +
                      " 离线"}
                </Label>
              </View>
              {r.unread && <Badge text="未读" tone="running" />}
              <Icon name="next" color={p.muted} size={18} />
            </Tap>
          );
        }}
      />
    </View>
  );
}
export function QuestionChoices({
  options,
  selected,
  disabled,
  choose,
}: {
  options: readonly Choice[];
  selected?: readonly string[];
  disabled: boolean;
  choose: (option: Choice) => void;
}) {
  const p = usePalette();
  return options.map((option) => {
    const picked = selected?.includes(option.key);
    return (
      <Tap
        key={option.key}
        label={option.label}
        selected={picked}
        disabled={disabled}
        style={[
          row,
          {
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: picked ? p.amber : p.questionLine,
            backgroundColor: picked ? p.selected : p.bg,
          },
        ]}
        onPress={() => choose(option)}
      >
        <Label bold size={14} color={p.amber}>
          {option.key}
        </Label>
        <Label bold={picked} style={grow}>
          {option.label}
        </Label>
        {picked && <Icon name="check" size={18} color={p.amber} />}
      </Tap>
    );
  });
}

export function Task({
  preset,
  room,
  job,
  actions,
  canAct,
}: {
  preset?: Preset;
  room: MobileRoom;
  job: MobileTask;
  actions: Actions;
  canAct: boolean;
}) {
  const p = usePalette();
  // 在房间里点选只预填当前轮次的原题，仍需在这里确认才发出。
  const [selected, setSelected] = useState<string[]>(() => {
    if (!canAct || !preset || preset.attempts !== job.attempts) return [];
    const { key, label } = preset.option;
    return job.question?.question?.options.some((o) => o.key === key && o.label === label)
      ? [key]
      : [];
  });
  const [other, setOther] = useState("");
  const [stopAttempt, setStopAttempt] = useState<number>();
  const confirm = stopAttempt === job.attempts;
  const attempts = useMemo(() => submissionId(randomUUID), []);
  const { client, perform, busy, disabled, go } = actions;
  const question = job.question;
  const multi = question?.question?.multiple ?? false;
  const options = question?.question?.options ?? [];
  const viewRoom = (focus?: string) => go({ type: "room", room: room.id, focus }, true);
  async function submit() {
    if (!question || disabled) return;
    const answer = {
      type: "question.answer" as const,
      questionMessageId: question.id,
      selected,
      other: other.trim() || undefined,
    };
    const ok = await perform(() =>
      client.act(room.id, { ...answer, clientMessageId: attempts.get(answer) }),
    );
    if (ok) viewRoom();
  }
  const canStop = canAct && ["queued", "running", "waiting_human"].includes(job.status);
  return (
    <>
      <ScrollView contentContainerStyle={page} keyboardShouldPersistTaps="handled">
        {question?.context ? (
          <View style={{ padding: 12, backgroundColor: p.surface, borderRadius: 8, gap: 4 }}>
            <Label size={13} bold color={p.muted}>
              原始任务
            </Label>
            <Label size={14} color={p.muted} selectable>
              {question.context}
            </Label>
          </View>
        ) : null}
        <View style={row}>
          <Avatar
            name={job.agentName}
            avatar={room.agents.find((a) => a.username === job.agentName)?.avatar}
          />
          <Label bold style={grow}>
            {job.agentName}
          </Label>
          <Badge text={names[job.status]} tone={tone(job.status)} />
        </View>
        {question ? (
          <View style={questionStyle(p)}>
            <Label bold size={16} selectable>
              {question.content}
            </Label>
            {multi && (
              <Label size={13} color={p.muted}>
                可多选
              </Label>
            )}
            <QuestionChoices
              options={options}
              selected={selected}
              disabled={!canAct || busy}
              choose={(option) => {
                setSelected(toggleOption(selected, option.key, multi));
                if (!multi) setOther("");
              }}
            />
            {canAct && (
              <Field
                multiline
                maxLength={LIMITS.maxQuestionOtherLength}
                placeholder={options.length ? "填写其他方案" : "输入回答"}
                accessibilityLabel="输入回答"
                editable={!busy}
                value={other}
                onChangeText={(v) => {
                  setOther(v);
                  if (!multi && v.trim()) setSelected([]);
                }}
              />
            )}
          </View>
        ) : (
          <>
            <Label bold size={20}>
              第 {job.attempts} 轮
            </Label>
            {!!job.summary && <Label selectable>{job.summary}</Label>}
            {job.status === "blocked" && (
              <Label color={p.muted}>请在电脑上查看限制和批准请求。</Label>
            )}
          </>
        )}
        <Tap
          label="查看原消息"
          disabled={busy}
          style={row}
          onPress={() => viewRoom(question?.id ?? job.replyMessageId ?? job.messageId)}
        >
          <Label style={grow} color={p.muted}>
            查看原消息
          </Label>
          <Icon name="next" size={17} color={p.muted} />
        </Tap>
        {canStop &&
          (confirm ? (
            <View style={{ gap: 8 }}>
              <Label>将停止第 {stopAttempt} 轮，包括合并处理的其他消息。</Label>
              <Button
                danger
                label="确认停止这一轮"
                disabled={disabled}
                onPress={async () => {
                  if (
                    await perform(() =>
                      client.act(room.id, {
                        type: "stop",
                        invocationId: job.id,
                        attempts: stopAttempt,
                      }),
                    )
                  )
                    viewRoom();
                }}
              />
              <Button
                quiet
                label="取消"
                disabled={busy}
                onPress={() => setStopAttempt(undefined)}
              />
            </View>
          ) : (
            <Tap
              label="停止任务"
              disabled={disabled}
              style={row}
              onPress={() => setStopAttempt(job.attempts)}
            >
              <Label style={grow} color={p.danger}>
                停止任务
              </Label>
              <Icon name="stop" size={18} color={p.danger} />
            </Tap>
          ))}
      </ScrollView>
      {question && (
        <Footer>
          {canAct ? (
            <>
              <Button
                icon="send"
                label="确认回答"
                disabled={disabled || (!selected.length && !other.trim()) || confirm}
                busy={busy}
                onPress={submit}
              />
              <Label color={p.muted} size={12} style={{ textAlign: "center" }}>
                回答将同步到房间，由 {job.agentName} 继续处理
              </Label>
            </>
          ) : (
            <Label color={p.muted}>当前为只读，请在电脑上回答。</Label>
          )}
        </Footer>
      )}
    </>
  );
}

export function fileSize(n: number) {
  return n >= 1048576
    ? (n / 1048576).toFixed(1) + " MB"
    : Math.max(1, Math.round(n / 1024)) + " KB";
}
export function FileRow({
  file,
  go,
  source,
  identifier,
}: {
  file: MobileArtifact;
  go: Navigate;
  source?: string;
  identifier?: string;
}) {
  const p = usePalette();
  return (
    <Tap
      label={[identifier, source, file.name].filter(Boolean).join(" ")}
      style={[row, { paddingVertical: 13, borderBottomWidth: 1, borderColor: p.divider }]}
      onPress={() => go({ type: "preview", file })}
    >
      <Icon
        name={file.kind === "image" ? "image" : file.mime.startsWith("video/") ? "play" : "file"}
        color={p.muted}
        size={25}
      />
      <View style={[grow, { gap: 5 }]}>
        <Label bold lines={2}>
          {file.name}
        </Label>
        <Label size={13} color={p.muted} lines={2}>
          {source ? "# " + source + " · " + file.senderName + " · " : ""}
          {fileSize(file.size)}
        </Label>
        <RoomId id={identifier} />
      </View>
      <Icon name="next" size={17} color={p.muted} />
    </Tap>
  );
}
export function Files({ data, go }: { data: MobileSync; go: Navigate }) {
  const [q, setQ] = useState("");
  return (
    <View style={grow}>
      <View style={page}>
        <Label size={20} bold>
          产物
        </Label>
        <Field
          value={q}
          accessibilityLabel="搜索文件"
          placeholder="搜索最近的文件"
          onChangeText={setQ}
        />
      </View>
      <FlatList
        contentContainerStyle={{ paddingHorizontal: 16 }}
        data={data.artifacts?.filter((a) => a.name.toLowerCase().includes(q.trim().toLowerCase()))}
        ListEmptyComponent={<Empty icon="folder" title={q ? "未找到文件" : "还没有产物"} />}
        ListFooterComponent={
          <Label
            size={12}
            style={{ textAlign: "center", paddingVertical: 12 }}
            color={usePalette().muted}
          >
            每个房间最近 50 个附件
          </Label>
        }
        renderItem={({ item }) => {
          const room = data.rooms.find((r) => r.id === item.roomId);
          return (
            <FileRow
              file={item}
              go={go}
              source={room?.name}
              identifier={room && roomIdentifier(room, data.rooms)}
            />
          );
        }}
      />
    </View>
  );
}
export { taskPage };
