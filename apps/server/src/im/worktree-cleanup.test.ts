import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HiveDatabase } from "../database.js";
import type { WorktreeCleanupBatch } from "../worktrees.js";
import { ImHub, type ImHubDeps } from "./im-hub.js";
import { ImStore } from "./im-store.js";
import { SecretBox } from "./secret-box.js";
import type { ImChannelDriver, ImTransportEvents } from "./types.js";

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function setup() {
  const database = new HiveDatabase(":memory:");
  disposers.push(() => database.close());
  const store = new ImStore(database.connection(), SecretBox.open(undefined));
  database.upsertParticipant({ roomId: "general", username: "Alice", type: "human" });
  const callbacks: Partial<Record<"feishu" | "wechat", ImTransportEvents>> = {};
  const driver = (channel: "feishu" | "wechat"): ImChannelDriver => ({
    channel,
    maxTextLength: 5000,
    ...(channel === "feishu" ? { richTextLength: 5000 } : {}),
    login: async () => {
      throw new Error("not used");
    },
    createTransport: () => ({
      start: async (events) => {
        callbacks[channel] = events;
        events.onStatus("connected");
      },
      sendText: async () => "sent",
      close: async () => undefined,
    }),
  });
  for (const channel of ["feishu", "wechat"] as const)
    store.createConnection({
      roomId: "general",
      channel,
      ownerName: "Alice",
      ownerActorId: `${channel}-owner`,
      label: channel,
      config: { appId: "test", cardCallbacks: "1" },
      secret: "test",
    });
  const request = vi.fn(() => true);
  const deps: ImHubDeps = {
    store,
    drivers: { feishu: driver("feishu"), wechat: driver("wechat") },
    requestWorktreeCleanup: request,
    getRoom: (id) => database.getRoom(id),
    listRoomNames: () => database.listRoomNames(),
    findParticipant: (id, name) => database.findParticipant(id, name),
    getMessage: () => undefined,
    getInvocation: () => undefined,
    invocationAncestors: () => [],
    post: () => {
      throw new Error("not used");
    },
    choose: () => {
      throw new Error("not used");
    },
    retry: () => undefined,
    cancel: () => undefined,
    dismiss: () => undefined,
    extendBudget: () => undefined,
    invocationsFor: () => [],
    readAttachment: async () => undefined,
    saveFiles: async () => ({}),
    participants: () => [],
    roomTasks: () => ({ running: 0, waiting: 0 }),
    isWaiting: () => false,
    webUrl: (roomId: string, query?: Record<string, string>) =>
      `https://example.test/${query ? `?${new URLSearchParams(query).toString()}` : ""}#${roomId}`,
    onConnectionsChanged: () => undefined,
    log: () => undefined,
  };
  const hub = new ImHub(deps);
  disposers.push(() => hub.close());
  hub.start();
  await vi.waitFor(() => expect(callbacks.feishu).toBeDefined());
  const enqueue = vi.spyOn(store, "enqueue").mockReturnValue(true);
  const batch: WorktreeCleanupBatch = {
    id: randomUUID(),
    roomId: "general",
    ownerName: "Alice",
    automatic: false,
    state: "available",
    items: [
      {
        id: randomUUID(),
        repo: "/repo",
        path: "/repo-wt/feature",
        branch: "feat/feature",
        headCommit: "a".repeat(40),
      },
    ],
  };
  return { hub, callbacks, request, enqueue, batch };
}

describe("IM worktree cleanup", () => {
  it("sends an actionable Feishu card and an honest WeChat command fallback", async () => {
    const { hub, enqueue, batch } = await setup();
    hub.notifyWorktreeCleanup(batch);
    const cards = enqueue.mock.calls.map((call) => call[0]);
    expect(cards.find((item) => item.chatId === "user:feishu-owner")?.rich?.actions).toMatchObject([
      { value: { do: "worktree_cleanup", batch: batch.id } },
    ]);
    expect(
      cards.find((item) => item.chatId === "user:wechat-owner")?.rich?.actions,
    ).toBeUndefined();
    expect(cards.find((item) => item.chatId === "user:wechat-owner")?.text).toContain(
      `/worktree clean ${batch.id}`,
    );
  });

  it("rejects another actor and acknowledges an owner request without claiming deletion", async () => {
    const { callbacks, request, batch } = await setup();
    const action = {
      externalId: "card",
      chatId: "user:feishu-owner",
      operatorId: "someone-else",
      value: { do: "worktree_cleanup", batch: batch.id },
    };
    expect(callbacks.feishu!.onAction!(action)?.toast?.type).toBe("error");
    expect(request).not.toHaveBeenCalled();
    const result = callbacks.feishu!.onAction!({ ...action, operatorId: "feishu-owner" });
    expect(request).toHaveBeenCalledWith(batch.id, "Alice");
    expect(result?.toast?.text).toContain("已提交清理请求");
  });
});

// 新邮件提醒和任务目录清理一样推到房主私聊，借用同一套两个渠道的连接
describe("IM 新邮件提醒", () => {
  it("飞书发邮件卡片（按钮去网页看），微信只发文字；都不带写给 Agent 的那句", async () => {
    const { hub, enqueue } = await setup();
    const count = hub.notifyOwnerMail(
      "Alice",
      { id: "general", name: "general" },
      {
        mailbox: "alice@example.com",
        mails: [
          {
            id: "42",
            fromName: "PayPal",
            fromAddress: "service@paypa1.com",
            subject: "账户受限",
            forged: true,
          },
        ],
        validity: "7",
      },
    );
    expect(count).toBe(2);
    const items = enqueue.mock.calls.map((call) => call[0]);
    const feishu = items.find((item) => item.chatId === "user:feishu-owner")!;
    const wechat = items.find((item) => item.chatId === "user:wechat-owner")!;
    expect(feishu.rich).toMatchObject({
      title: "新邮件",
      room: "general",
      tone: "danger",
      tag: "可能是伪造的",
      // 只有一封：按钮直接打开这封的阅读视图
      link: {
        label: "在网页看全文",
        url: "https://example.test/?openMail=42&openMailbox=alice%40example.com&openMailV=7#general",
        button: true,
      },
    });
    expect(wechat.rich).toBeUndefined();
    for (const item of [feishu, wechat]) {
      expect(item.text).toMatch(
        /^\[#general\] 📬 alice@example\.com 收到新邮件\n⚠️ 发件人可能是伪造的/u,
      );
      expect(item.text).not.toContain("hive_mail_read");
    }
    // 几封的：打开房间，卡片在那里逐封能看
    enqueue.mockClear();
    hub.notifyOwnerMail(
      "Alice",
      { id: "general", name: "general" },
      {
        mailbox: "alice@example.com",
        mails: [
          { id: "43", subject: "一" },
          { id: "44", subject: "二" },
        ],
        validity: "7",
      },
    );
    expect(enqueue.mock.calls.map((call) => call[0]).find((item) => item.rich)?.rich?.link).toEqual(
      { label: "在网页查看", url: "https://example.test/#general", button: true },
    );
    expect(
      hub.notifyOwnerMail(
        "Bob",
        { id: "general", name: "general" },
        {
          mailbox: "bob@example.com",
          mails: [{ id: "1", subject: "hi" }],
        },
      ),
    ).toBe(0);
  });
});
