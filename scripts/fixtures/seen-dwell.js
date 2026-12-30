/* global window, document, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：完成提醒要真看到了才收起（rd #12422）。
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/seen-dwell.js --action wait:1500
// 页面加载时在沙箱里建好 #web 房间（已有就跳过）。「Agent 任务」快照里 #web 有三条在跑的活，加载后推来三条
// 「做完了」，右下角叠出三条完成提醒。#web 的房间快照里放进三条活各自的触发消息和回复，中间隔着一段别的讨论，
// 点第一条提醒跳到它的回复时，另外两条的回复不在视口里；往下滚到它们的回复上停一会儿才收起。
// window.__seenDwell.scrollTo(n) 把第 n 条（1~3）回复滚到对话流中间。
// 看过的提醒记在沙箱 Server 的已读状态里：默认每次加载换一批调用 ID，免得上一次截图看过的这次不再提醒；
// 地址加 ?seed=名字 固定这批 ID，用同一个 seed 再开一页就是「另一台设备」，在那边看过的这边不再出来。
(() => {
  const seed = new URLSearchParams(location.search).get("seed");
  const batch = seed
    ? [...seed].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9_000, 0) + 1_000
    : 1_000 + Math.floor(Math.random() * 9_000);
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const roomId = "web";
  const agents = ["rd-claude3", "rd-claude4", "rd-claude5"];
  const asks = [
    "把接入向导「未安装」那组改成一行三列",
    "确认错过完成提醒后还能找到结果",
    "状态栏的版本号点开后补上「检查更新」",
  ];
  const replies = [
    "改好了：未安装那组和已安装的用同一套列数，宽屏三列、窄屏一列。\n\n- 原因是 `.provider-missing-list` 的两列写在容器查询后面，把三列和一列都盖掉了\n- 加了一个按样式表先后顺序检查的测试\n- 宽、中、窄三种宽度都截了图",
    "点侧栏「跳转」，输入「完成未看」，选中任务就能定位结果。\n\n- 打开一条只收起这一条提醒\n- 右键房间可以把结果一起标为已看\n- 消息的未读状态单独保留",
    "补上了：点版本号弹出的面板里有「检查更新」，结果在右下角说。\n\n- 已是最新、被限流、没查成三种都有文案\n- 桌面端问客户端自己，网页问 Server\n- 从源码运行时只提示不检查",
  ];
  const filler = [
    "这块之前讨论过，先按现在的做法来",
    "我这边没问题",
    "截图里的间距看着有点挤，等合入后再看看",
    "顺便把文档里那段也对一下",
    "好的",
    "收到",
  ];

  // 消息按顺序排：每条活的触发消息、回复，中间隔几条别的讨论
  const messages = [];
  const say = (sender, content, extra = {}) => {
    const message = {
      id: uuid(10_000 + messages.length),
      roomId,
      seq: 0,
      traceId: uuid(11_000 + messages.length),
      hopCount: 0,
      mentions: [],
      createdAt: iso(40 - messages.length),
      sender,
      content,
      ...extra,
    };
    messages.push(message);
    return message;
  };
  const tasks = agents.map((agent, index) => {
    for (const line of filler) say("rd", line);
    const trigger = say("rd", `@${agent} ${asks[index]}`, { mentions: [agent] });
    const reply = say(agent, replies[index], { senderType: "agent", parentMessageId: trigger.id });
    return {
      id: uuid(batch * 100_000 + index),
      roomId,
      messageId: trigger.id,
      agentId: agent,
      agentName: agent,
      requesterName: "rd",
      requesterType: "human",
      status: "running",
      progress: "改代码",
      attempts: 1,
      createdAt: iso(30),
      updatedAt: iso(10),
      startedAt: iso(30),
      replyId: reply.id,
    };
  });
  for (const line of filler.slice(0, 3)) say("rd", line);

  const done = (task, index) => {
    const { replyId, ...rest } = task;
    return {
      ...rest,
      status: "completed",
      progress: undefined,
      replyMessageId: replyId,
      finishedAt: iso(1),
      updatedAt: new Date(now + index).toISOString(),
    };
  };
  const running = tasks.map((task) => {
    const { replyId, ...rest } = task;
    void replyId;
    return rest;
  });
  let finished = false;

  const listeners = new Set();
  const push = (invocation) => {
    const data = JSON.stringify({ type: "invocation.updated", invocation });
    for (const listener of listeners) listener(new MessageEvent("message", { data }));
  };
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type !== "message") return super.addEventListener(type, listener, options);
      listeners.add((event) => listener.call(this, event));
      return super.addEventListener(
        type,
        (event) => {
          const data = JSON.parse(event.data);
          if (data.type !== "room.snapshot" || data.self?.roomId !== roomId)
            return listener.call(this, event);
          const self = data.self;
          const extra = agents.map((username, index) => ({
            id: uuid(40_000 + index),
            roomId,
            username,
            type: "agent",
            status: "online",
            provider: "claude",
            joinedAt: iso(600),
            lastSeenAt: iso(1),
          }));
          data.participants = [...data.participants, ...extra];
          const idOf = (name) =>
            name === "rd" ? self.id : (extra.find((item) => item.username === name)?.id ?? uuid(1));
          const base = data.latestSeq;
          data.messages = [
            ...data.messages,
            ...messages.map(({ sender, senderType, ...item }, index) => ({
              ...item,
              seq: base + index + 1,
              senderId: idOf(sender),
              senderName: sender === "rd" ? self.username : sender,
              senderType: senderType ?? "human",
            })),
          ];
          data.invocations = [
            ...(data.invocations ?? []),
            ...tasks.map((task, index) => ({
              ...(finished ? done(task, index) : running[index]),
              agentId: idOf(task.agentName),
              requesterId: self.id,
              requesterName: self.username,
            })),
          ];
          data.latestSeq = base + messages.length;
          listener.call(this, new MessageEvent("message", { data: JSON.stringify(data) }));
        },
        options,
      );
    }
  };

  // 「Agent 任务」快照拉到之后再推「做完了」：先有执行中，推来的才算刚发生
  let pushed = false;
  const later = () => {
    if (pushed) return;
    pushed = true;
    window.setTimeout(() => {
      finished = true;
      tasks.forEach((task, index) => push(done(task, index)));
    }, 400);
  };

  const original = window.fetch.bind(window);
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  let ready;
  const ensureRoom = () =>
    (ready ??= (async () => {
      const meta = await original("/api/meta").then((response) => response.json());
      const token = meta.joinToken;
      if (!token) return;
      await original("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: roomId, name: roomId, createdBy: "rd" }),
      }).catch(() => undefined);
    })());

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    if (url === "/api/rooms" && (init.method ?? "GET") === "GET") await ensureRoom();
    if (url === "/api/invocations") {
      later();
      return json({
        invocations: finished ? [] : running,
        messages: [],
        onlineInvocationIds: finished ? [] : running.map((item) => item.id),
      });
    }
    return original(input, init);
  };

  window.__seenDwell = {
    /** 把第 n 条回复滚到对话流中间 */
    scrollTo(n) {
      const list = document.querySelector(".message-list");
      const root = list?.shadowRoot ?? list;
      root
        ?.querySelector(`[data-message-id="${tasks[n - 1].replyId}"]`)
        ?.scrollIntoView({ block: "center" });
    },
  };
})();
