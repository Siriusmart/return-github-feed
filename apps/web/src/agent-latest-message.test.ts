import type { ChatMessage } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchLatestAgentMessage,
  findLatestAgentMessage,
  indexLatestAgentMessages,
  isAgentLatestCandidate,
} from "./agent-latest-message";

const at = "2026-12-24T09:00:00.000Z";

function msg(seq: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    roomId: "build",
    seq,
    senderId: "00000000-0000-4000-8000-0000000000aa",
    senderName: "rd-agy",
    senderType: "agent",
    content: `message ${seq}`,
    mentions: [],
    traceId: "00000000-0000-4000-8000-0000000000ff",
    hopCount: 0,
    createdAt: at,
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isAgentLatestCandidate & findLatestAgentMessage", () => {
  it("keeps agent replies, questions, progress and delegations, and skips deleted/human/system kinds", () => {
    expect(isAgentLatestCandidate(msg(1), "RD-AGY")).toBe(true);
    expect(isAgentLatestCandidate(msg(2, { kind: "question" }), "rd-agy")).toBe(true);
    expect(isAgentLatestCandidate(msg(3, { kind: "progress" }), "rd-agy")).toBe(true);
    expect(isAgentLatestCandidate(msg(4, { kind: "delegation" }), "rd-agy")).toBe(true);

    expect(isAgentLatestCandidate(msg(5, { deletedAt: at }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(6, { senderType: "human" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(7, { kind: "receipt" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(8, { kind: "notice" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(9, { kind: "topic" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(10, { kind: "schedule" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(11, { kind: "mail" }), "rd-agy")).toBe(false);
    expect(isAgentLatestCandidate(msg(12, { senderName: "other" }), "rd-agy")).toBe(false);
  });

  it("picks the highest seq in the requested session or across sessions", () => {
    const s1 = "00000000-0000-4000-8000-0000000000s1".replace("s1", "a1");
    const messages = [
      msg(10, { senderName: "Grok" }),
      msg(15, { senderName: "Grok", sessionId: s1 }),
      msg(18, { senderName: "Grok", kind: "receipt" }),
      msg(19, { senderName: "Grok", deletedAt: at }),
      msg(20, { senderName: "Grok", roomId: "other" }),
    ];

    expect(findLatestAgentMessage(messages, "build", "grok", undefined)?.seq).toBe(10);
    expect(findLatestAgentMessage(messages, "build", "grok", s1)?.seq).toBe(15);
    expect(findLatestAgentMessage(messages, "build", "grok", "any")?.seq).toBe(15);

    const indexed = indexLatestAgentMessages(messages, "build", undefined);
    expect(indexed.get("grok")?.seq).toBe(10);
    expect(indexLatestAgentMessages(messages, "build", s1).get("grok")?.seq).toBe(15);
  });
});

describe("fetchLatestAgentMessage", () => {
  it("paginates past server-generated receipts/notices until finding a real agent message", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          messages: [
            msg(30, { senderName: "Grok", kind: "receipt" }),
            msg(29, { senderName: "Grok", kind: "notice" }),
          ],
          hasMore: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          messages: [
            msg(28, { senderName: "Grok", kind: "receipt" }),
            msg(27, { senderName: "Grok", content: "review report" }),
          ],
          hasMore: false,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const found = await fetchLatestAgentMessage({
      base: "http://127.0.0.1:8787",
      authToken: "tok",
      roomId: "build",
      senderName: "Grok",
    });

    expect(found.message?.seq).toBe(27);
    expect(found.truncated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("roomId=build&sender=Grok&limit=20");
    expect(String(fetchMock.mock.calls[1]![0])).toContain("beforeSeq=29");
  });

  it("queries current session first and falls back to whole room when current session has none", async () => {
    const s1 = "00000000-0000-4000-8000-0000000000a1";
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ messages: [], hasMore: false }))
      .mockResolvedValueOnce(
        jsonResponse({
          messages: [msg(50, { senderName: "Codex" })],
          hasMore: false,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const found = await fetchLatestAgentMessage({
      base: "http://127.0.0.1:8787",
      authToken: "tok",
      roomId: "build",
      senderName: "Codex",
      sessionScope: s1,
      fallbackRoom: true,
    });

    expect(found.message?.seq).toBe(50);
    expect(found.truncated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(`sessionId=${s1}`);
    expect(String(fetchMock.mock.calls[1]![0])).not.toContain("sessionId=");
  });

  it("reuses room-wide result without a second request when an older server ignores sessionId", async () => {
    const s1 = "00000000-0000-4000-8000-0000000000a1";
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        messages: [msg(88, { senderName: "Codex" })],
        hasMore: false,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const found = await fetchLatestAgentMessage({
      base: "http://127.0.0.1:8787",
      authToken: "tok",
      roomId: "build",
      senderName: "Codex",
      sessionScope: s1,
      fallbackRoom: true,
    });

    expect(found.message?.seq).toBe(88);
    expect(found.truncated).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("marks truncated when the 5-page cap is reached with hasMore=true", async () => {
    let seq = 200;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse({
        messages: [msg(seq--, { senderName: "Grok", kind: "receipt" })],
        hasMore: true,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const found = await fetchLatestAgentMessage({
      base: "http://127.0.0.1:8787",
      authToken: "tok",
      roomId: "build",
      senderName: "Grok",
    });

    expect(found).toEqual({ message: undefined, truncated: true });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
