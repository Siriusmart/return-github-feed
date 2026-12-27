import { describe, expect, it } from "vitest";
import {
  artifactCategory,
  artifactGroupKey,
  artifactsQuerySchema,
  matchesArtifactFilter,
  roomWorkspaceSchema,
  isMentioned,
  maskNonMentionText,
  maskQuotedText,
  parseMentions,
  stripUnsafeCharacters,
  whiteboardArchiveRequestSchema,
  whiteboardRemovedEventSchema,
  roomClearRequestSchema,
  metaResponseSchema,
  chatMessageSchema,
  countsAsUnread,
  groupChatterOf,
  isGroupChatter,
  mentionsEveryone,
  AGENT_FEATURES,
  clientEventSchema,
  serverEventSchema,
  newSessionLocalAgentRequestSchema,
  localAgentNewSessionResponseSchema,
  participantSchema,
  invocationSchema,
} from "./index.js";

/** 一个合法的成员记录（换新会话那组用例往上面加字段） */
const participant = {
  id: "00000000-0000-4000-8000-000000000031",
  roomId: "general",
  username: "helper",
  type: "agent",
  status: "online",
  joinedAt: "2026-12-11T00:00:00.000Z",
  lastSeenAt: "2026-12-11T00:00:00.000Z",
};

it("房间变更兼容无删除信息的摘要，永久删除仅接受子话题 UUID", () => {
  const event = {
    type: "rooms.changed",
    room: {
      id: "general",
      name: "general",
      createdAt: participant.joinedAt,
      onlineCount: 1,
      latestSeq: 2,
    },
  };
  expect(serverEventSchema.parse(event)).toEqual(event);
  const removed = { ...event, deletedSessionId: "00000000-0000-4000-8000-000000000099" };
  expect(serverEventSchema.parse(removed)).toEqual(removed);
  expect(serverEventSchema.safeParse({ ...event, deletedSessionId: "main" }).success).toBe(false);
});

describe("feedback metadata wire compatibility", () => {
  const meta = {
    name: "SuperHive",
    roomId: "general",
    httpUrl: "https://example.com",
    wsUrl: "wss://example.com/ws",
    mcpUrl: "https://example.com/mcp",
  };
  it("accepts older metadata and strips unexpected diagnostic fields", () => {
    expect(metaResponseSchema.parse(meta)).toEqual(meta);
    expect(
      metaResponseSchema.parse({
        ...meta,
        feedback: {
          version: "0.4.8",
          commit: "abcdef0123456789",
          runMode: "source",
          token: "private",
        },
      }).feedback,
    ).toEqual({ version: "0.4.8", commit: "abcdef0123456789", runMode: "source" });
    expect(
      metaResponseSchema.safeParse({ ...meta, feedback: { version: "0.4.8", runMode: "unknown" } })
        .success,
    ).toBe(false);
  });
  it("carries the install kind when the Server reports it and tolerates older Servers without it", () => {
    expect(
      metaResponseSchema.parse({
        ...meta,
        feedback: { version: "0.9.2", runMode: "npm", install: "npx" },
      }).feedback,
    ).toEqual({ version: "0.9.2", runMode: "npm", install: "npx" });
    expect(
      metaResponseSchema.safeParse({
        ...meta,
        feedback: { version: "0.9.2", runMode: "npm", install: "apt" },
      }),
    ).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          feedback: { version: "0.9.2", runMode: "npm", install: undefined },
        }),
      }),
    );
  });
});

describe("whiteboard lifecycle wire compatibility", () => {
  const entry = { id: "00000000-0000-4000-8000-000000000001", updatedAt: "2026-11-16T00:00:00Z" };
  it("requires bounded, unique versioned selections", () => {
    expect(whiteboardArchiveRequestSchema.safeParse({ entries: [entry] }).success).toBe(true);
    for (const entries of [
      [],
      [entry, entry],
      [{ id: entry.id }],
      Array.from({ length: 201 }, () => entry),
    ]) {
      expect(whiteboardArchiveRequestSchema.safeParse({ entries }).success).toBe(false);
    }
  });
  it("still accepts legacy removal events without archive metadata", () => {
    expect(
      whiteboardRemovedEventSchema.parse({
        type: "whiteboard.removed",
        roomId: "general",
        entryId: entry.id,
      }),
    ).toEqual({ type: "whiteboard.removed", roomId: "general", entryId: entry.id });
  });
  it("defaults room clears to archive and validates optional complete-board versions", () => {
    expect(roomClearRequestSchema.parse({ username: " Alice " })).toEqual({
      username: "Alice",
      whiteboard: "archive",
    });
    expect(roomClearRequestSchema.safeParse({ username: "Alice", entries: [] }).success).toBe(true);
    expect(
      roomClearRequestSchema.safeParse({ username: "Alice", whiteboard: "keep" }).success,
    ).toBe(true);
    for (const input of [
      { username: "Alice", whiteboard: "delete" },
      { username: "Alice", entries: [entry, entry] },
      { username: "Alice", entries: [{ id: entry.id }] },
      { username: "Alice", whiteboard: "keep", entries: [] },
    ])
      expect(roomClearRequestSchema.safeParse(input).success).toBe(false);
  });
});

describe("automatic delivery and usage confirmation", () => {
  it("distinguishes a legacy busy signal, retry wait and an executing dispatch", () => {
    const busy = { type: "agent.typing", active: true };
    const messageId = "00000000-0000-4000-8000-000000000001";
    for (const event of [
      busy,
      { ...busy, turn: [] },
      { ...busy, turn: [{ messageId, attempt: 2 }] },
    ]) {
      expect(clientEventSchema.parse(event)).toEqual(event);
    }
    for (const invalid of [
      { messageId },
      { messageId, attempt: 0 },
      { messageId, attempt: 1.5 },
      { messageId: "bad", attempt: 1 },
    ]) {
      expect(clientEventSchema.safeParse({ ...busy, turn: [invalid] }).success).toBe(false);
    }
  });

  it("scopes reports, automatic replies and terminal acknowledgements to a positive dispatch attempt", () => {
    const messageId = "00000000-0000-4000-8000-000000000001";
    const report = { type: "invocation.report", messageId, attempt: 2, status: "completed" };
    const ack = { type: "invocation.report-ack", messageId, attempt: 2 };
    const reply = {
      type: "message.send",
      clientMessageId: "r",
      content: "ok",
      parentMessageId: messageId,
      parentAttempt: 2,
    };
    expect(clientEventSchema.parse(report)).toEqual(report);
    expect(serverEventSchema.parse(ack)).toEqual(ack);
    expect(clientEventSchema.parse(reply)).toEqual(reply);
    for (const attempt of [0, -1, 1.5, "2"]) {
      expect(clientEventSchema.safeParse({ ...report, attempt }).success).toBe(false);
      expect(serverEventSchema.safeParse({ ...ack, attempt }).success).toBe(false);
      expect(clientEventSchema.safeParse({ ...reply, parentAttempt: attempt }).success).toBe(false);
    }
  });

  it("keeps the parent guard and validates the per-turn usage id in both directions", () => {
    const id = "00000000-0000-4000-8000-000000000021";
    const reply = {
      type: "message.send",
      content: "done",
      clientMessageId: "reply",
      parentMessageId: id,
      requireActiveParent: true,
    };
    const report = {
      type: "invocation.report",
      messageId: id,
      status: "received",
      usageOnly: true,
      usageId: id,
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        peakContextTokens: 1,
        peakCacheWriteTokens: 0,
        requests: 1,
      },
    };
    const ack = { type: "invocation.usage-recorded", usageId: id };
    expect(clientEventSchema.parse(reply)).toEqual(reply);
    expect(clientEventSchema.parse(report)).toEqual(report);
    expect(serverEventSchema.parse(ack)).toEqual(ack);
    expect(clientEventSchema.safeParse({ ...report, usageId: "invalid" }).success).toBe(false);
    expect(serverEventSchema.safeParse({ ...ack, usageId: "invalid" }).success).toBe(false);
  });
});

it("only accepts numeric MCP tool statistics from the server", () => {
  expect(AGENT_FEATURES.mcpToolStats).toBe("mcp-tool-stats");
  const stats = { type: "agent.mcp-tool-stats", count: 0, bytes: 2 };
  expect(serverEventSchema.parse(stats)).toEqual(stats);
  expect(clientEventSchema.safeParse(stats).success).toBe(false);
  for (const change of [
    { count: -1 },
    { count: 1.5 },
    { bytes: "2" },
    { bytes: 1 },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { tools: ["private"] },
  ])
    expect(serverEventSchema.safeParse({ ...stats, ...change }).success).toBe(false);
});

describe("giving one agent a new session", () => {
  const requestId = "00000000-0000-4000-8000-000000000021";
  it("carries the request to the Bridge and its two answers back", () => {
    const request = { type: "agent.new-session", requestId };
    expect(serverEventSchema.parse(request)).toEqual(request);
    const ack = { type: "agent.new-session.ack", requestId, queued: true };
    expect(clientEventSchema.parse(ack)).toEqual(ack);
    expect(
      clientEventSchema.parse({ type: "agent.new-session.ack", requestId, queued: false }),
    ).toEqual({ type: "agent.new-session.ack", requestId, queued: false });
    expect(clientEventSchema.parse({ type: "agent.new-session.applied" })).toEqual({
      type: "agent.new-session.applied",
    });
    // 回答必须指明是哪次请求、是不是排在任务后面
    expect(
      clientEventSchema.safeParse({ type: "agent.new-session.ack", requestId, queued: "yes" })
        .success,
    ).toBe(false);
    expect(
      clientEventSchema.safeParse({ type: "agent.new-session.ack", requestId: "not-a-uuid" })
        .success,
    ).toBe(false);
    expect(AGENT_FEATURES.newSession).toBe("new-session");
  });
  it("takes the room and reports whether it is scheduled; members may carry the scheduled flag", () => {
    expect(newSessionLocalAgentRequestSchema.parse({ roomId: "build" })).toEqual({
      roomId: "build",
    });
    for (const input of [{}, { roomId: "" }, { roomId: "bad room!" }])
      expect(newSessionLocalAgentRequestSchema.safeParse(input).success).toBe(false);
    expect(localAgentNewSessionResponseSchema.safeParse({ agent: {}, queued: true }).success).toBe(
      false,
    );
    expect(participantSchema.safeParse({ ...participant, newSessionPending: true }).success).toBe(
      true,
    );
    // 旧客户端不传这个字段时照常解析
    expect(participantSchema.parse(participant)).not.toHaveProperty("newSessionPending");
  });
});

describe("mentions", () => {
  it("parses unicode names, de-duplicates case-insensitively, and ignores @all semantics", () => {
    expect(parseMentions("hi @frontend-agent @小王 and @Frontend-Agent")).toEqual([
      "frontend-agent",
      "小王",
    ]);
  });

  it("matches an exact username", () => {
    expect(isMentioned("hello @agent-a", "agent-a")).toBe(true);
    expect(isMentioned("hello @agent-ab", "agent-a")).toBe(false);
  });
});

describe("stripUnsafeCharacters", () => {
  it("removes control and bidi characters but keeps newlines, tabs and emoji joiners", () => {
    expect(stripUnsafeCharacters("a\u0000b\u001bc‮d⁦e\r\nf\tg")).toBe("abcde\nf\tg");
    expect(stripUnsafeCharacters("\u{1F469}‍\u{1F4BB} ok")).toBe("\u{1F469}‍\u{1F4BB} ok");
    expect(stripUnsafeCharacters("x y")).toBe("x\ny");
  });
});

describe("parseMentions 跳过代码", () => {
  it("行内代码与代码块里的提及不算，邮箱也不算", () => {
    expect(parseMentions("示例：正文开头写了 `@rd`，真正找 @alice")).toEqual(["alice"]);
    expect(parseMentions("``用 `@rd` 举例``")).toEqual([]);
    expect(parseMentions("```text\n@rd-codex 看下\n```\n@bob 你来")).toEqual(["bob"]);
    expect(parseMentions("~~~\n@rd\n")).toEqual([]);
    expect(parseMentions("未闭合的 ` 反引号 @carol")).toEqual(["carol"]);
    expect(parseMentions("邮件 me@example.com 与中文后直接@小明")).toEqual(["小明"]);
  });
});

describe("parseMentions 跳过引号和引用行", () => {
  it("「」『』“”‘’ 括起来的是举例，不算提及", () => {
    expect(parseMentions("开头写「@rd-claude2 …」就行，@bob 你来")).toEqual(["bob"]);
    expect(parseMentions("『@rd』 “@codex” ‘@kimi’")).toEqual([]);
    expect(parseMentions("他说「先找『@rd』再找 @codex」")).toEqual([]);
    expect(parseMentions("「a「@rd」b @codex」")).toEqual([]);
  });

  it("引号在 @ 后面、或紧贴在前后都不影响真的 @", () => {
    expect(parseMentions("@rd-claude 帮我看看「这个」")).toEqual(["rd-claude"]);
    expect(parseMentions("「标题」@rd-claude 看下")).toEqual(["rd-claude"]);
    expect(parseMentions("@rd-claude「这个」@bob")).toEqual(["rd-claude", "bob"]);
    expect(parseMentions("看下“这个”，中文后直接@小明")).toEqual(["小明"]);
    expect(parseMentions("「@rd」@bob「@codex」")).toEqual(["bob"]);
  });

  it("没闭合的引号按普通文字处理", () => {
    expect(parseMentions("看下「这个 @rd-claude")).toEqual(["rd-claude"]);
    expect(parseMentions("@bob 说的」不对 @carol")).toEqual(["bob", "carol"]);
    expect(parseMentions("「标题」看「下 @rd")).toEqual(["rd"]);
    // it’s 这种撇号是多出来的右引号，不影响配对
    expect(parseMentions("it’s @rd’s turn, ‘@codex’")).toEqual(["rd"]);
  });

  it("引号只在同一段里配对，跨空行不算", () => {
    expect(parseMentions("原话：「@rd 第一行\n第二行」")).toEqual([]);
    expect(parseMentions("左引号「\n\n@rd 看下\n\n右引号」")).toEqual(["rd"]);
  });

  it("行首 > 的引用行是转述，不算提及；下一行照常", () => {
    expect(parseMentions("> #12 · bob\n> @rd 说的\n\n@codex 你看下")).toEqual(["codex"]);
    expect(parseMentions(">@rd\n  > > @kimi\n@bob")).toEqual(["bob"]);
    expect(parseMentions("a > @rd")).toEqual(["rd"]);
    // 引用行里的左引号不会和下面的右引号配对
    expect(parseMentions("> 「原话\n@rd 看下」")).toEqual(["rd"]);
  });

  it("代码里的引号不参与配对", () => {
    expect(parseMentions("`「` @rd `」`")).toEqual(["rd"]);
    expect(parseMentions("「`@rd`」 @bob")).toEqual(["bob"]);
  });

  it("房间里误派的真实写法", () => {
    expect(
      parseMentions(
        "1. 绿色药丸「@rd-claude2 · 进行中」\n3. 原文像「@rd-claude5 【飞书免切房间…】rd #8784 原话：…」",
      ),
    ).toEqual([]);
    expect(
      parseMentions(
        "@rd-claude4 【重做】截图里第三条「@rd-claude2 · 已送达 … 由 @rd-claude 转交」",
      ),
    ).toEqual(["rd-claude4"]);
  });

  it("等长替换，其余文字位置不变", () => {
    const content = "> 引\n「@rd」\n`x` @bob";
    expect(maskNonMentionText(content)).toHaveLength(content.length);
    expect(maskNonMentionText(content).indexOf("@bob")).toBe(content.indexOf("@bob"));
    expect(maskQuotedText("a「b\nc」d")).toBe("a  \n  d");
  });
});

describe("roomWorkspaceSchema", () => {
  it("accepts POSIX, home, Windows drive and UNC absolute paths, rejects relative ones", () => {
    for (const ok of [
      "/srv/app",
      "~",
      "~/code",
      "~\\code",
      "C:\\Users\\me\\code",
      "d:/work",
      "\\\\server\\share\\x",
    ]) {
      expect(roomWorkspaceSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ["code", "C:code", "./x", "\\\\"]) {
      expect(roomWorkspaceSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("isResumableUnknown", () => {
  it("only lets a human continue unknowns the agent confirmed it no longer runs", async () => {
    const { isResumableUnknown } = await import("./index.js");
    const unknown = (key: string) => ({ status: "timed_out", detailText: { key } });
    expect(isResumableUnknown(unknown("bridge.crashedMidTurn"))).toBe(true);
    expect(isResumableUnknown(unknown("invocation.unacknowledged"))).toBe(true);
    for (const key of [
      "bridge.crashedRuntimeAlive",
      "bridge.alreadyEnded",
      "bridge.cancelNotPersisted",
      "bridge.steerEndRace",
      "invocation.stale",
    ])
      expect(isResumableUnknown(unknown(key)), key).toBe(false);
    expect(isResumableUnknown({ status: "failed", detailText: { key: "bridge.uncertain" } })).toBe(
      false,
    );
  });
});

describe("room artifacts", () => {
  const file = (
    name: string,
    kind: "image" | "text" | "file" = "file",
    mime = "application/octet-stream",
  ) => artifactCategory({ name, kind, mime });

  it("sorts attachments into image / document / code / data / archive / media / other", () => {
    expect(file("shot.png", "image", "image/png")).toBe("image");
    expect(file("report.pdf", "file", "application/pdf")).toBe("document");
    expect(file("README.md", "text", "text/markdown")).toBe("document");
    expect(file("page.html", "text", "text/plain")).toBe("document");
    expect(file("App.TSX", "text", "text/plain")).toBe("code");
    expect(file("Dockerfile", "text", "text/plain")).toBe("code");
    expect(file("diagram.svg", "text", "text/plain")).toBe("code");
    expect(file("rows.csv", "text", "text/csv")).toBe("data");
    expect(file("dist.tar.gz")).toBe("archive");
    expect(file("clip", "file", "video/mp4")).toBe("media");
    expect(file("notes", "text", "text/plain")).toBe("document");
    expect(file("blob.bin")).toBe("other");
  });

  it("filters, groups names case-insensitively per sender and validates queries", () => {
    expect(matchesArtifactFilter("code", "file")).toBe(true);
    expect(matchesArtifactFilter("image", "file")).toBe(false);
    expect(matchesArtifactFilter("image", "all")).toBe(true);
    expect(artifactGroupKey("a", "Report.MD")).toBe(artifactGroupKey("a", "report.md"));
    expect(artifactGroupKey("a", "report.md")).not.toBe(artifactGroupKey("b", "report.md"));
    expect(artifactsQuerySchema.parse({})).toEqual({ type: "all", q: "", limit: 60 });
    expect(artifactsQuerySchema.safeParse({ limit: "500" }).success).toBe(false);
    expect(artifactsQuerySchema.safeParse({ cursor: "1;drop" }).success).toBe(false);
  });
});

describe("飞书群闲聊", () => {
  const chatter = { via: { passive: true, chatter: true } };
  const shown = { via: { passive: true } };

  it("只认 passive 加 chatter 两个标记，旧消息、发给 Agent 的都不算", () => {
    expect(isGroupChatter(chatter)).toBe(true);
    expect(isGroupChatter(shown)).toBe(false);
    expect(isGroupChatter({ via: { chatter: true } })).toBe(false);
    expect(isGroupChatter({})).toBe(false);
  });

  it("房主发的、@ 房主、@ Agent、回复不算闲聊的消息都不算闲聊", () => {
    const base = { fromOwner: false, mentionsOwner: false, mentionsAgent: false };
    expect(groupChatterOf(base)).toBe(true);
    expect(groupChatterOf({ ...base, fromOwner: true })).toBe(false);
    // 群里别的机器人（智能体）发的：照常显示
    expect(groupChatterOf({ ...base, fromBot: true })).toBe(false);
    expect(groupChatterOf({ ...base, mentionsOwner: true })).toBe(false);
    expect(groupChatterOf({ ...base, mentionsAgent: true })).toBe(false);
    // 回复 Agent 的消息、房主在群里说的话：接着显示
    expect(groupChatterOf({ ...base, quoted: {} })).toBe(false);
    expect(groupChatterOf({ ...base, quoted: shown })).toBe(false);
    // 回复的本身就是闲聊：照样折叠
    expect(groupChatterOf({ ...base, quoted: chatter })).toBe(true);
  });

  it("@所有人 的几种写法都认", () => {
    expect(mentionsEveryone(["_all"])).toBe(true);
    expect(mentionsEveryone(["张三", "All"])).toBe(true);
    expect(mentionsEveryone(["所有人"])).toBe(true);
    expect(mentionsEveryone(["allen", "张三"])).toBe(false);
  });

  it("闲聊和系统提示不算新消息，@ 房主的群消息照旧算", () => {
    expect(countsAsUnread({})).toBe(true);
    expect(countsAsUnread(shown)).toBe(true);
    expect(countsAsUnread(chatter)).toBe(false);
    expect(countsAsUnread({ kind: "notice" })).toBe(false);
  });

  it("消息的 via 认得 chatter，旧版没有这个字段时照常解析", () => {
    const message = {
      id: "3f8a7d8e-1b6f-4c5d-9a77-4a2b6f0c1d2e",
      roomId: "zai",
      seq: 1,
      senderId: "6a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d",
      senderName: "张三",
      senderType: "human",
      content: "中午吃啥",
      mentions: [],
      traceId: "7b6a5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      hopCount: 0,
      createdAt: "2026-12-05T06:00:00.000Z",
    };
    const parsed = chatMessageSchema.parse({
      ...message,
      via: { channel: "feishu", passive: true, chatter: true },
    });
    expect(isGroupChatter(parsed)).toBe(true);
    expect(
      isGroupChatter(
        chatMessageSchema.parse({ ...message, via: { channel: "feishu", passive: true } }),
      ),
    ).toBe(false);
  });
});

describe("invocation appearance wire compatibility", () => {
  const baseInvocation = {
    id: "00000000-0000-4000-8000-000000000401",
    roomId: "build",
    messageId: "00000000-0000-4000-8000-000000000402",
    agentId: "00000000-0000-4000-8000-000000000403",
    agentName: "rd-agy",
    requesterName: "rd",
    requesterType: "human" as const,
    status: "running" as const,
    attempts: 1,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:01.000Z",
  };

  it("parses optional agentAvatar and agentProvider and degrades unrecognized values safely", () => {
    expect(invocationSchema.parse(baseInvocation)).toEqual(baseInvocation);
    expect(
      invocationSchema.parse({
        ...baseInvocation,
        agentAvatar: "zhipu",
        agentProvider: "omp",
      }),
    ).toMatchObject({ agentAvatar: "zhipu", agentProvider: "omp" });
    const unknown = invocationSchema.parse({
      ...baseInvocation,
      agentAvatar: "future-vendor",
      agentProvider: "bad provider name!",
    });
    expect(unknown.agentAvatar).toBeUndefined();
    expect(unknown.agentProvider).toBeUndefined();
  });
});
