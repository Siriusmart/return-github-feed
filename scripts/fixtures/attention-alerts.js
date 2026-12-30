/* global window, location, URL, URLSearchParams, Response, MessageEvent */
// 截图用的测试替身：右下角「需要你处理」的页面内提示，等你回答和几条完成提醒叠在一起的样子。
//   pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room build \
//     --init-script scripts/fixtures/attention-alerts.js --action wait:1500
// 页面加载时先用本机房主令牌在沙箱里建好几个房间（已有就跳过）。「Agent 任务」快照里有一条替 rd 转到
// #【内部】Z.AI 移动端 的活在等回答（发起方是 rd-claude，onBehalfOf 是 rd），刷新后提醒照样摆出来；
// 另有几条在别的房间执行中，加载后陆续推来「完成」，叠成一列，等你回答的留在最前。
// 地址加 ?alerts=here：当前房间 build 里 rd-claude2 刚停下来问人（推一条 invocation.updated），
// 正看着这个房间也弹；?alerts=question 只放那条等你回答的。
// ?alerts=decide 放两条等你决定的，?alerts=overflow 放四条，第四条折成「还有 1 条」。
// ?alerts=mixed 同一房间混排待回答、待放行和两条待决定，详情开头相似。
(() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("alerts") ?? "stack";
  const now = Date.now();
  const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const owner = { id: uuid(1), name: "rd" };

  const rooms = [
    ["build", "build"],
    ["zai", "【内部】Z.AI 移动端"],
    ["web", "web"],
    ["design", "设计评审"],
    ["docs", "docs"],
  ];

  const messages = [];
  const call = (roomId, agentName, status, extra = {}) => {
    const message = {
      id: uuid(10_000 + messages.length),
      roomId,
      seq: 10 + messages.length,
      senderId: owner.id,
      senderName: "rd",
      senderType: "human",
      content: `@${agentName} 继续`,
      mentions: [agentName],
      createdAt: iso(20),
    };
    messages.push(message);
    return {
      id: uuid(20_000 + messages.length),
      roomId,
      messageId: message.id,
      agentId: uuid(30_000 + messages.length),
      agentName,
      requesterId: owner.id,
      requesterName: "rd",
      requesterType: "human",
      onBehalfOf: owner,
      status,
      attempts: 1,
      createdAt: iso(20),
      updatedAt: iso(5),
      startedAt: iso(19),
      ...extra,
    };
  };

  // 替 rd 转过去的活：发起方记成 Agent，服务端带出实际替 rd 做
  const relayed = call("zai", "rd-claude", "waiting_human", {
    requesterId: uuid(2),
    requesterName: "rd-claude",
    requesterType: "agent",
    detail: "等人回答：Android 包先发内测还是直接上架？",
    finishedAt: iso(4),
  });
  const running = [
    call("web", "rd-claude3", "running", { progress: "跑测试" }),
    call("design", "rd-claude4", "running", { progress: "重截文档图" }),
    call("docs", "rd-claude5", "running", { progress: "改说明" }),
  ];
  const here = call("build", "rd-claude2", "running", { progress: "改提醒" });
  let active = [relayed, ...running];
  if (mode === "question") active = [relayed];
  if (mode === "here") active = [relayed, here];
  if (mode === "decide" || mode === "overflow") {
    const roomIds = mode === "decide" ? ["web", "docs"] : ["web", "docs", "build", "zai"];
    active = roomIds.map((roomId) =>
      call(roomId, "rd-claude", "failed", {
        detail: "上游模型服务出错，任务中断",
        finishedAt: iso(4),
      }),
    );
  }
  if (mode === "mixed") {
    active = [
      call("web", "Mira", "waiting_human", { detail: "等人回答，请确认素材" }),
      call("web", "Lin", "blocked", {
        blockReason: "guest_approval",
        detail: "等人放行，请核对请求",
      }),
      ...["Luna", "Echo"].map((name) =>
        call("web", name, "failed", { detail: "上游模型服务出错，任务中断", finishedAt: iso(4) }),
      ),
    ];
  }

  const listeners = new Set();
  const push = (invocation) => {
    const data = JSON.stringify({ type: "invocation.updated", invocation });
    for (const listener of listeners) listener(new MessageEvent("message", { data }));
  };
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    addEventListener(type, listener, options) {
      if (type === "message") listeners.add((event) => listener.call(this, event));
      return super.addEventListener(type, listener, options);
    }
  };

  // 快照拉到之后再推新状态：先有「执行中」，推来的才算刚发生
  let pushed = false;
  const later = () => {
    if (pushed) return;
    pushed = true;
    window.setTimeout(() => {
      if (mode === "here") {
        const asking = {
          ...here,
          status: "waiting_human",
          detail: "等人回答：提醒堆多了要不要合并？",
          progress: undefined,
          updatedAt: new Date().toISOString(),
        };
        active.splice(active.indexOf(here), 1, asking);
        push(asking);
        return;
      }
      running.forEach((item, index) => {
        if (!active.includes(item)) return;
        const done = {
          ...item,
          status: "completed",
          progress: undefined,
          finishedAt: new Date().toISOString(),
          updatedAt: new Date(Date.now() + index).toISOString(),
        };
        active.splice(active.indexOf(item), 1);
        push(done);
      });
    }, 400);
  };

  const original = window.fetch.bind(window);
  const json = (body) =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  let ready;
  const ensureRooms = () =>
    (ready ??= (async () => {
      const meta = await original("/api/meta").then((response) => response.json());
      const token = meta.joinToken;
      if (!token) return;
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
      for (const [id, name] of rooms) {
        await original("/api/rooms", {
          method: "POST",
          headers,
          body: JSON.stringify({ id, name, createdBy: "rd" }),
        }).catch(() => undefined);
      }
    })());

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
    if (url === "/api/rooms" && (init.method ?? "GET") === "GET") await ensureRooms();
    if (url === "/api/invocations") {
      later();
      return json({
        invocations: active,
        messages: messages.filter((item) => active.some((entry) => entry.messageId === item.id)),
        onlineInvocationIds: active.map((item) => item.id),
      });
    }
    return original(input, init);
  };
})();
