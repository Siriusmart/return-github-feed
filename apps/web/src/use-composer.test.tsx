// @vitest-environment jsdom

import type { ChatMessage } from "@superhive/protocol";
import { storedUsernameKey, draftStorageKey } from "./app-storage";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopBridge, type DesktopPickedFile } from "./desktop-bridge";
import { pickedToFiles } from "./desktop-files";
import { resetHardwareKeyboardForTest } from "./touch-input";
import { useComposer } from "./use-composer";

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.superhiveDesktop;
  window.matchMedia = originalMatchMedia;
  resetHardwareKeyboardForTest();
});

/** 记录发出的上传请求，不真的发 */
class FakeXhr {
  static instances: FakeXhr[] = [];
  upload = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url = "";
  body: FormData | undefined;
  constructor() {
    FakeXhr.instances.push(this);
  }
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send(body: FormData) {
    this.body = body;
  }
  abort() {}
}

const terminal = Object.fromEntries(
  ["create", "write", "resize", "kill", "onData", "onExit", "onNewRequest"].map((name) => [
    name,
    () => () => undefined,
  ]),
);

function renderComposer(roomId = "build") {
  return renderHook(() =>
    useComposer({
      username: "rd",
      currentRoomId: roomId,
      participants: [],
      messages: [],
      invocations: new Map(),
      autoSaveDraft: false,
      sendShortcut: "enter",
      richComposer: false,
      currentLeadAgent: undefined,
      base: "http://hive",
      authToken: "t",
      socketRef: { current: undefined },
    }),
  );
}

function fileInput() {
  const input = document.createElement("input");
  input.type = "file";
  const click = vi.spyOn(input, "click").mockImplementation(() => undefined);
  return { input, click };
}

it("恢复回答草稿时重新核对目标，提问失效、没加载或不再有权回答时禁止发送", () => {
  const question: ChatMessage = {
    id: "requested",
    kind: "question",
    roomId: "general",
    seq: 1,
    senderId: "helper",
    senderName: "Helper",
    senderType: "agent",
    content: "请补充说明",
    mentions: [],
    hopCount: 0,
    traceId: "run",
    createdAt: "2026-12-15T00:00:00Z",
    approval: { requestId: "request", tool: "test", ask: "text" },
  };
  const send = vi.fn();
  const interceptCommand = vi.fn(() => true);
  const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
  const mount = (loaded: boolean, allowed: boolean) =>
    renderHook(() =>
      useComposer({
        username: "rd",
        currentRoomId: "general",
        participants: [],
        messages: loaded ? [question] : [],
        invocations: new Map(),
        actionableApprovals: new Set(allowed ? [question.id] : []),
        autoSaveDraft: true,
        sendShortcut: "enter",
        richComposer: false,
        currentLeadAgent: undefined,
        base: "http://hive",
        authToken: "t",
        socketRef: { current: socket },
        interceptCommand,
      }),
    );
  localStorage.setItem(storedUsernameKey, "rd");
  try {
    const first = mount(true, true);
    act(() => {
      first.result.current.answerQuestion(question);
      first.result.current.setDraft("/run 保留文字");
    });
    first.unmount();
    for (const loaded of [true, false]) {
      const { result, unmount } = mount(loaded, false);
      expect(result.current.draft).toBe("/run 保留文字");
      expect(result.current.answerNotice).toBeTruthy();
      expect(result.current.canSend).toBe(false);
      act(() => result.current.sendMessage());
      expect(send).not.toHaveBeenCalled();
      expect(interceptCommand).not.toHaveBeenCalled();
      unmount();
    }
    const { result } = mount(true, true);
    expect(result.current.answering?.id).toBe(question.id);
    act(() => result.current.sendMessage());
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![0] as string)).toMatchObject({
      replyToMessageId: question.id,
      content: "/run 保留文字",
    });
    expect(interceptCommand).not.toHaveBeenCalled();
    expect(localStorage.getItem(draftStorageKey("rd", "general"))).toBeNull();
  } finally {
    localStorage.clear();
  }
});

describe("附件按钮选文件", () => {
  it("浏览器里照旧点开 <input type=file>", () => {
    const { result } = renderComposer();
    const { input, click } = fileInput();
    result.current.fileInputRef.current = input;
    act(() => result.current.openFilePicker());
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("桌面端走系统选文件窗口：只给房间 ID，读回来的文件进上传队列，不再点 input", async () => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const pick = vi.fn(async () => ({
      canceled: false,
      files: [
        {
          name: "notes.md",
          type: "text/markdown",
          size: 5,
          data: new TextEncoder().encode("hello"),
        },
      ],
    }));
    window.superhiveDesktop = { version: 1, platform: "darwin", terminal, files: { pick } };
    const { result } = renderComposer("build");
    const { input, click } = fileInput();
    result.current.fileInputRef.current = input;
    act(() => result.current.openFilePicker());
    expect(pick).toHaveBeenCalledWith({ roomId: "build", multiple: true });
    await waitFor(() => expect(result.current.attachmentQueue.items).toHaveLength(1));
    expect(click).not.toHaveBeenCalled();
    const item = result.current.attachmentQueue.items[0]!;
    expect(item.name).toBe("notes.md");
    expect(item.size).toBe(5);
    expect(FakeXhr.instances[0]?.url).toBe("http://hive/api/rooms/build/attachments");
    const sent = FakeXhr.instances[0]?.body?.get("file") as File;
    expect(sent.type).toBe("text/markdown");
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(sent);
    });
    expect(text).toBe("hello");
  });

  it("桌面端取消时什么都不加；超出上限没读的照常提示", async () => {
    const pick = vi
      .fn()
      .mockResolvedValueOnce({ canceled: true, files: [] })
      .mockResolvedValueOnce({
        canceled: false,
        files: [{ name: "huge.iso", type: "", size: 30 * 1024 * 1024, skipped: "too-large" }],
      });
    window.superhiveDesktop = { version: 1, platform: "darwin", terminal, files: { pick } };
    const { result } = renderComposer();
    await act(async () => result.current.openFilePicker());
    expect(result.current.attachmentQueue.items).toHaveLength(0);
    expect(result.current.attachmentNotice).toBeUndefined();
    await act(async () => result.current.openFilePicker());
    await waitFor(() => expect(result.current.attachmentNotice).toContain("huge.iso"));
    expect(result.current.attachmentQueue.items).toHaveLength(0);
  });

  it("桌面端这条路出错（比如来源校验没过）时退回 <input type=file>", async () => {
    const pick = vi.fn(async () => {
      throw new Error("Forbidden");
    });
    window.superhiveDesktop = { version: 1, platform: "darwin", terminal, files: { pick } };
    const { result } = renderComposer();
    const { input, click } = fileInput();
    result.current.fileInputRef.current = input;
    act(() => result.current.openFilePicker());
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  });

  it("老版本桌面端没有 files：照旧点 input；形状不对的 files 被丢掉，终端不受影响", () => {
    window.superhiveDesktop = { version: 1, platform: "darwin", terminal };
    const { result } = renderComposer();
    const { input, click } = fileInput();
    result.current.fileInputRef.current = input;
    act(() => result.current.openFilePicker());
    expect(click).toHaveBeenCalledTimes(1);

    const bridge = desktopBridge({ version: 1, platform: "darwin", terminal, files: { pick: 1 } });
    expect(bridge?.terminal).toBe(terminal);
    expect(bridge?.files).toBeUndefined();
  });
});

describe("pickedToFiles", () => {
  it("读了的变成 File，没读的按原因给提示", () => {
    const picked: DesktopPickedFile[] = [
      { name: "a.png", type: "image/png", size: 2, data: new Uint8Array([1, 2]) },
      { name: "b.bin", type: "", size: 1, skipped: "count" },
    ];
    const { files, notice } = pickedToFiles(picked);
    expect(files).toHaveLength(1);
    expect(files[0]?.name).toBe("a.png");
    expect(files[0]?.type).toBe("image/png");
    expect(notice).toContain("10");
    expect(pickedToFiles([{ name: "c", type: "", size: 1, skipped: "total" }]).notice).toContain(
      "50 MB",
    );
    expect(pickedToFiles([]).notice).toBeUndefined();
  });
});

describe("插件的 / 命令", () => {
  it("插件认领的命令不发出去、清空输入框；没认领的照常发", () => {
    const send = vi.fn();
    const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
    const intercept = vi.fn((content: string) => content.startsWith("/roll"));
    const { result } = renderHook(() =>
      useComposer({
        username: "rd",
        currentRoomId: "build",
        participants: [],
        messages: [],
        invocations: new Map(),
        autoSaveDraft: false,
        sendShortcut: "enter",
        richComposer: false,
        currentLeadAgent: undefined,
        base: "http://hive",
        authToken: "t",
        socketRef: { current: socket },
        interceptCommand: intercept,
      }),
    );
    act(() => result.current.setDraft("/roll 2d6"));
    act(() => result.current.sendMessage());
    expect(intercept).toHaveBeenCalledWith("/roll 2d6");
    expect(send).not.toHaveBeenCalled();
    expect(result.current.draft).toBe("");
    act(() => result.current.setDraft("/unknown 你好"));
    act(() => result.current.sendMessage());
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![0] as string)).toMatchObject({
      content: "/unknown 你好",
    });
  });
});

describe("引用回复", () => {
  const original = {
    id: "00000000-0000-4000-8000-000000000002",
    roomId: "build",
    seq: 12,
    senderId: "w",
    senderName: "worker",
    senderType: "agent" as const,
    content: "结论：@rd 可以合\n第二行",
    mentions: ["rd"],
    traceId: "t",
    hopCount: 0,
    createdAt: "2026-11-26T04:00:00.000Z",
  };
  function renderWithSocket() {
    const send = vi.fn();
    const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
    const view = renderHook(() =>
      useComposer({
        username: "rd",
        currentRoomId: "build",
        participants: [],
        messages: [],
        invocations: new Map(),
        autoSaveDraft: false,
        sendShortcut: "enter",
        richComposer: false,
        currentLeadAgent: undefined,
        base: "http://hive",
        authToken: "t",
        socketRef: { current: socket },
      }),
    );
    return { ...view, send };
  }

  it("引用块插到开头、原文的 @ 不再生效、补上 @Agent，发送带上 quotedMessageId", () => {
    const { result, send } = renderWithSocket();
    act(() => result.current.setDraft("我的想法"));
    act(() => result.current.quoteMessage(original, { mention: "worker" }));
    expect(result.current.draft).toBe(
      "> #12 · worker\n> 结论：＠rd 可以合\n> 第二行\n\n@worker 我的想法",
    );
    act(() => result.current.sendMessage());
    expect(JSON.parse(send.mock.calls[0]![0] as string)).toMatchObject({
      content: "> #12 · worker\n> 结论：＠rd 可以合\n> 第二行\n\n@worker 我的想法",
      quotedMessageId: original.id,
    });
    expect(result.current.quoting).toBeUndefined();
  });

  it("删掉了引用块再发，就不带引用关系", () => {
    const { result, send } = renderWithSocket();
    act(() => result.current.quoteMessage(original, { selection: "第二行" }));
    expect(result.current.draft).toBe("> #12 · worker\n> 第二行\n\n");
    act(() => result.current.setDraft("算了，不引用了"));
    act(() => result.current.sendMessage());
    expect(JSON.parse(send.mock.calls[0]![0] as string).quotedMessageId).toBeUndefined();
  });
});

describe("输入框挂载自动聚焦", () => {
  function mockMedia(matching: string[]) {
    window.matchMedia = ((query: string) => ({
      matches: matching.includes(query),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
  }

  it("纯触屏（只用手指）跳过自动聚焦，带鼠标/触控板或仅 hover: none 的桌面设备照常聚焦", () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (cb(0), 0));
    try {
      // 1. 纯触屏：不自动聚焦（避免一进页面就弹软键盘）
      mockMedia(["(hover: none)", "(hover: none) and (pointer: coarse)"]);
      const touchFocus = vi.fn();
      const touchView = renderComposer();
      act(() =>
        touchView.result.current.attachComposer({
          focus: touchFocus,
        } as unknown as Parameters<typeof touchView.result.current.attachComposer>[0]),
      );
      expect(touchFocus).not.toHaveBeenCalled();

      // 2. Windows 触屏本 / 接键鼠平板（同时有 any-pointer: fine 或仅 hover: none）：照常自动聚焦
      for (const queries of [
        ["(hover: none)"],
        ["(hover: none)", "(hover: none) and (pointer: coarse)", "(any-pointer: fine)"],
        ["(hover: none)", "(hover: none) and (pointer: coarse)", "(any-hover: hover)"],
      ]) {
        mockMedia(queries);
        const focus = vi.fn();
        const view = renderComposer();
        act(() =>
          view.result.current.attachComposer({
            focus,
          } as unknown as Parameters<typeof view.result.current.attachComposer>[0]),
        );
        expect(focus, queries.join(", ")).toHaveBeenCalledTimes(1);
      }
    } finally {
      raf.mockRestore();
    }
  });
});
