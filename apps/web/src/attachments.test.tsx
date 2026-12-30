// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachmentQuotaNotice } from "./attachment-storage";
import { utils, write } from "xlsx";
import {
  AttachmentLocalOpenContext,
  ComposerAttachments,
  FilePreview,
  Lightbox,
  MessageAttachments,
  formatBytes,
  nameForPastedFile,
  previewKind,
  useAttachmentQueue,
  wheelZoomFactor,
  type QueuedAttachment,
} from "./attachments";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 记录发出的上传请求，由测试决定何时完成 */
class FakeXhr {
  static instances: FakeXhr[] = [];
  upload = {
    onprogress: null as
      ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  responseText = "";
  url = "";
  headers: Record<string, string> = {};
  body: FormData | undefined;
  aborted = false;
  constructor() {
    FakeXhr.instances.push(this);
  }
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: FormData) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
  }
  respond(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

describe("附件上传队列", () => {
  it("凭证放在请求头里；上传完成后才交出附件 ID；失败可重试", () => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    vi.stubGlobal(
      "URL",
      Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }),
    );
    const { result } = renderHook(() =>
      useAttachmentQueue({ base: "http://hive", token: "secret", roomId: "general" }),
    );
    act(() => {
      result.current.add([new File(["hello"], "a.txt", { type: "text/plain" })]);
    });
    const request = FakeXhr.instances[0]!;
    expect(request.url).toBe("http://hive/api/rooms/general/attachments");
    expect(request.url).not.toContain("secret");
    expect(request.headers.Authorization).toBe("Bearer secret");
    expect(result.current.uploading).toBe(true);
    expect(result.current.readyIds).toEqual([]);

    act(() => request.respond(500, { error: "磁盘满了" }));
    expect(result.current.failed).toBe(true);
    expect(result.current.items[0]?.error).toBe("磁盘满了");

    act(() => result.current.retry(result.current.items[0]!.localId));
    const second = FakeXhr.instances[1]!;
    act(() => second.respond(201, { id: "att-1", name: "a.txt", kind: "text" }));
    expect(result.current.readyIds).toEqual(["att-1"]);
    expect(result.current.failed).toBe(false);
  });

  it("房间超额只提示一次，访客联系房主，原图留在原会话重试；别的 413 不误报", () => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:original" }));
    const { result, rerender } = renderHook(
      (sessionId: string) =>
        useAttachmentQueue({ base: "", token: "test", roomId: "general", sessionId }),
      { initialProps: "one" },
    );
    const file = new File(["original"], "a.png", { type: "image/png" });
    act(() => {
      result.current.add([file, file, file]);
    });
    act(() => {
      FakeXhr.instances[0]!.respond(413, {
        code: "ROOM_ATTACHMENT_QUOTA",
        attachmentBytes: 1023,
        attachmentQuotaBytes: 1024,
      });
      FakeXhr.instances[1]!.respond(413, { code: "ROOM_ATTACHMENT_QUOTA" });
      FakeXhr.instances[2]!.respond(413, { code: "PENDING_ATTACHMENT_QUOTA", error: "待发超额" });
    });
    expect(result.current.items[2]?.quota).toBeUndefined();
    const notice = () => (
      <AttachmentQuotaNotice
        roomId="general"
        roomCreatedAt={undefined}
        local={undefined}
        items={result.current.items}
        updateQuota={result.current.updateQuota}
      />
    );
    const view = render(notice());
    expect(screen.getByRole("alert").textContent).toContain("已用 1023 B / 1.0 KB");
    expect(screen.getByText(/请联系房主/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "管理空间" })).toBeNull();
    rerender("other");
    view.rerender(notice());
    expect(screen.queryByRole("alert")).toBeNull();
    rerender("one");
    act(() => result.current.updateQuota(0, 2048));
    view.rerender(notice());
    expect(screen.getByText("空间已更新，请重试上传")).toBeTruthy();
    const first = result.current.items[0]!;
    expect(first.file).toBe(file);
    act(() => {
      result.current.retry(first.localId);
      result.current.retry(first.localId);
    });
    expect(FakeXhr.instances).toHaveLength(4);
    const request = FakeXhr.instances[3]!;
    expect((request.body?.get("file") as File).size).toBe(file.size);
    act(() => request.respond(201, { id: "new" }));
    expect(result.current.items[0]?.quota).toBeUndefined();
    expect(result.current.items[0]?.previewUrl).toBe("blob:original");
    expect(result.current.readyIds).toEqual(["new"]);
  });

  it("没发出去的消息放回输入框：已上传的附件原样放回，不重新上传、不重复", () => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { result } = renderHook(() =>
      useAttachmentQueue({ base: "http://hive", token: "t", roomId: "general" }),
    );
    const uploaded = {
      id: "00000000-0000-4000-8000-00000000a001",
      name: "截图.png",
      mime: "image/png",
      size: 1024,
      kind: "image" as const,
      sha256: "a".repeat(64),
      roomId: "general",
      expiresAt: "2026-12-02T00:00:00.000Z",
    };
    act(() => result.current.restore([uploaded]));
    act(() => result.current.restore([uploaded]));
    expect(FakeXhr.instances).toHaveLength(0);
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({ status: "done", name: "截图.png" });
    expect(result.current.readyIds).toEqual([uploaded.id]);
    expect(result.current.readyAttachments).toEqual([uploaded]);
  });

  it("超过单个文件或件数上限的不加入，并给出提示", () => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { result } = renderHook(() =>
      useAttachmentQueue({ base: "http://hive", token: "t", roomId: "general" }),
    );
    const big = new File(["x"], "big.bin");
    Object.defineProperty(big, "size", { value: 21 * 1024 * 1024 });
    let notice: string | undefined;
    act(() => {
      notice = result.current.add([big]);
    });
    expect(notice).toContain("超过 20 MB");
    expect(result.current.items).toHaveLength(0);
    act(() => {
      notice = result.current.add(
        Array.from({ length: 12 }, (_, index) => new File(["x"], `f${index}.txt`)),
      );
    });
    expect(result.current.items).toHaveLength(10);
    expect(notice).toContain("最多 10 个");
  });
});

describe("待发附件", () => {
  it("两个文件超额时保留文件名和各自的操作，队列旁只显示一次房间提示", () => {
    const items: QueuedAttachment[] = ["A.txt", "乙-周报-修订版.txt"].map((name) => ({
      localId: name,
      file: new File(["x"], name),
      name,
      size: 1,
      status: "error",
      progress: 0,
      error: "房间附件空间不足",
      quota: { used: 1024, limit: 1024 },
    }));
    const onRetry = vi.fn();
    const onRemove = vi.fn();
    render(
      <>
        <AttachmentQuotaNotice
          roomId="general"
          roomCreatedAt={undefined}
          local={undefined}
          items={items}
          updateQuota={vi.fn()}
        />
        <ComposerAttachments items={items} onRemove={onRemove} onRetry={onRetry} />
      </>,
    );
    expect(screen.getByText("房间附件空间不足").closest('[role="alert"]')).toBeTruthy();
    const cards = screen.getAllByRole("listitem");
    for (const [index, item] of items.entries()) {
      const card = within(cards[index]!);
      expect(card.getByText(item.name)).toBeTruthy();
      expect(card.getByText("上传失败")).toBeTruthy();
      fireEvent.click(card.getByRole("button", { name: `重试上传 ${item.name}` }));
      expect(onRetry).toHaveBeenLastCalledWith(item.localId);
    }
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "移除 A.txt" }));
    expect(onRemove).toHaveBeenCalledWith("A.txt");
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("点击待发缩略图可预览本地原图、切换图片并关闭，保留附件", () => {
    const items: QueuedAttachment[] = ["a.png", "b.png"].map((name) => ({
      localId: name,
      file: new File(["x"], name, { type: "image/png" }),
      name,
      size: 1,
      status: "done",
      progress: 1,
      previewUrl: `blob:${name}`,
    }));
    const onRemove = vi.fn();
    render(<ComposerAttachments items={items} onRemove={onRemove} onRetry={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "查看图片 b.png" }));
    const viewer = screen.getByRole("dialog", { name: "b.png" });
    expect(within(viewer).getByRole("img").getAttribute("src")).toBe("blob:b.png");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(within(viewer).getByRole("img").getAttribute("src")).toBe("blob:a.png");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("显示进度、失败原因，可移除与重试", () => {
    const onRemove = vi.fn();
    const onRetry = vi.fn();
    const file = new File(["x"], "notes.md");
    const items: QueuedAttachment[] = [
      { localId: "1", file, name: "notes.md", size: 2048, status: "uploading", progress: 0.4 },
      {
        localId: "2",
        file,
        name: "bad.md",
        size: 10,
        status: "error",
        progress: 0,
        error: "没有上传权限",
      },
    ];
    render(<ComposerAttachments items={items} onRemove={onRemove} onRetry={onRetry} />);
    expect(screen.getByText("上传中 40%")).toBeTruthy();
    expect(screen.getByText("没有上传权限")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试上传 bad.md" }));
    fireEvent.click(screen.getByRole("button", { name: "移除 notes.md" }));
    expect(onRetry).toHaveBeenCalledWith("2");
    expect(onRemove).toHaveBeenCalledWith("1");
  });

  it("剪贴板截图起一个可读的名字；普通文件名保留", () => {
    expect(nameForPastedFile(new File(["x"], "image.png", { type: "image/png" }), 0)).toMatch(
      /^粘贴图片-\d{8}-\d{6}\.png$/,
    );
    expect(nameForPastedFile(new File(["x"], "设计稿.jpg", { type: "image/jpeg" }), 0)).toBe(
      "设计稿.jpg",
    );
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024 - 4)).toBe("1.0 MB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatBytes(1024 * 1024 * 1024 - 3790)).toBe("1.0 GB");
    expect(formatBytes(1024 * 1024 * 1024)).toBe("1.0 GB");
  });
});

describe("图片查看器", () => {
  const css = readFileSync(path.join(import.meta.dirname, "styles/attachments.css"), "utf8");

  function renderViewer() {
    const onIndex = vi.fn();
    const onClose = vi.fn();
    render(
      <Lightbox
        images={["a", "b", "c"].map((id) => ({ id, name: `${id}.png` }))}
        index={1}
        base=""
        token={undefined}
        src="blob:b"
        onIndex={onIndex}
        onClose={onClose}
      />,
    );
    return { onIndex, onClose };
  }

  it("切图、缩放和关闭的圆形按钮居中显示矢量图标，点击图标只触发对应操作", () => {
    render(<style>{css}</style>);
    const { onIndex, onClose } = renderViewer();
    const zoom = screen.getByRole("button", { name: "复位缩放" });
    for (const [name, diameter] of [
      ["上一张", "44px"],
      ["下一张", "44px"],
      ["缩小", "30px"],
      ["放大", "30px"],
      ["关闭", "36px"],
    ]) {
      const button = screen.getByRole("button", { name });
      const style = getComputedStyle(button);
      expect(style.width).toBe(style.height);
      expect(style.getPropertyValue("--diameter")).toBe(diameter);
      expect(style.padding).toBe("0px");
      expect(style.borderRadius).toBe("50%");
      expect(style.display).toBe("grid");
      expect(style.placeItems).toBe("center");
      const icon = button.querySelector('svg[aria-hidden="true"]');
      expect(icon, name).not.toBeNull();
      fireEvent.click(icon!);
      if (name === "缩小") expect(zoom.textContent).toBe("67%");
      if (name === "放大") expect(zoom.textContent).toBe("100%");
    }
    expect(onIndex.mock.calls).toEqual([[0], [2]]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("窄屏关闭键避开大图，切图键贴底，缩放百分比从三位变两位时仍保留三位宽度", () => {
    // jsdom 不按视口宽度应用媒体查询，在这里启用窄屏规则。
    render(<style>{css.replaceAll("@media (max-width: 720px)", "@media screen")}</style>);
    renderViewer();
    const close = getComputedStyle(screen.getByRole("button", { name: "关闭" }));
    const viewer = getComputedStyle(screen.getByRole("dialog"));
    // 8px 上边距加 36px 圆钮，舞台还要在这之下，并给桌面窗口按钮留位。
    expect(close.top).toBe("8px");
    expect(viewer.padding).toContain("calc(48px + var(--titlebar-safe-top, 0px))");
    for (const name of ["上一张", "下一张"]) {
      const style = getComputedStyle(screen.getByRole("button", { name }));
      expect(style.gridRow).toBe("2");
      expect(style.alignSelf).toBe("end");
    }
    const zoom = screen.getByRole("button", { name: "复位缩放" });
    const width = getComputedStyle(zoom).width;
    expect(width).toContain("3ch");
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(zoom.textContent).toBe("67%");
    expect(getComputedStyle(zoom).width).toBe(width);
  });

  it("达到缩放上下限时，焦点留在预览中，禁用按钮说明原因", () => {
    renderViewer();
    const viewer = screen.getByRole("dialog");
    const zoomOut = screen.getByRole("button", { name: "缩小" });
    const zoomIn = screen.getByRole("button", { name: "放大" });
    zoomOut.focus();
    for (let i = 0; i < 2; i++) fireEvent.click(zoomOut);
    expect(zoomOut).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(viewer);
    expect(screen.getByRole("button", { name: "缩小", description: "已缩至最小" })).toBe(zoomOut);
    zoomIn.focus();
    for (let i = 0; i < 7; i++) fireEvent.click(zoomIn);
    expect(zoomIn).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(viewer);
    expect(screen.getByRole("button", { name: "放大", description: "已放至最大" })).toBe(zoomIn);
  });

  it("同一条消息的多张图可以用方向键切换，并能放大缩小与复位", async () => {
    let made = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["x"], { type: "image/png" }))),
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => `blob:${++made}` }));
    const image = (id: string, name: string) => ({
      id,
      name,
      kind: "image" as const,
      mime: "image/png",
      size: 10,
      sha256: "0".repeat(64),
    });
    render(
      <MessageAttachments
        attachments={[
          image("00000000-0000-4000-8000-0000000000f1", "a.png"),
          image("00000000-0000-4000-8000-0000000000f2", "b.png"),
          image("00000000-0000-4000-8000-0000000000f3", "c.png"),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    const first = await screen.findByRole("button", { name: "查看图片 a.png" });
    await vi.waitFor(() => expect(first).toHaveProperty("disabled", false));
    first.focus();
    fireEvent.click(first);
    const viewer = await screen.findByRole("dialog", { name: "a.png" });
    expect(viewer.textContent).toContain("1 / 3");
    expect(document.activeElement).toBe(viewer);
    // 和 3D 消息预览一样，只在可见按钮间循环。jsdom 不做实际布局。
    for (const button of within(viewer).getAllByRole("button"))
      Object.defineProperty(button, "getClientRects", { value: () => [{}] });
    fireEvent.keyDown(viewer, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(viewer).getByRole("button", { name: "关闭" }));

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(await screen.findByRole("dialog", { name: "b.png" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    // 第一张往前是最后一张
    expect(await screen.findByRole("dialog", { name: "c.png" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "+" });
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("150%");
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("225%");
    fireEvent.keyDown(window, { key: "0" });
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("100%");
    // 100% 是整张放进可视区；还能再缩小到一半
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "-" });
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("50%");
    expect(screen.getByRole("button", { name: "缩小" })).toHaveProperty("disabled", true);

    // 触控板捏合是一串带 ctrlKey 的小 wheel 事件：按滚动量平滑缩放，并拦住浏览器自己的页面缩放
    fireEvent.keyDown(window, { key: "0" });
    for (let i = 0; i < 10; i += 1) {
      expect(fireEvent.wheel(viewerOf("c.png"), { deltaY: -2, ctrlKey: true })).toBe(false);
    }
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("113%");

    // 快速连续捏合（一帧里好几个事件）：以指针为中心累乘，指针下那一点始终不动，不会来回抖
    fireEvent.keyDown(window, { key: "0" });
    act(() => {
      for (let i = 0; i < 30; i += 1) {
        fireEvent.wheel(viewerOf("c.png"), {
          deltaY: -5,
          ctrlKey: true,
          clientX: 100,
          clientY: 40,
        });
      }
    });
    const zoomed = viewerOf("c.png").querySelector("img")!;
    const [, x, y, scale] = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\(([\d.]+)\)/
      .exec(zoomed.style.transform)!
      .map(Number);
    // jsdom 里舞台中心在 (0, 0)：指针点 (100, 40) 缩放后仍在原处 ⇒ 平移 = 指针 × (1 - 倍数)
    expect(x).toBeCloseTo(100 * (1 - scale!), 3);
    expect(y).toBeCloseTo(40 * (1 - scale!), 3);
    expect(zoomed.classList.contains("wheeling")).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(first);
  });

  it("放大后父组件重新渲染（房间里来了新消息）不会把缩放复位", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["x"], { type: "image/png" }))),
    );
    let made = 0;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => `blob:zoom-${++made}` }));
    const attachments = () => [
      {
        id: "00000000-0000-4000-8000-0000000000d7",
        name: "shot.png",
        kind: "image" as const,
        mime: "image/png",
        size: 10,
        sha256: "0".repeat(64),
      },
    ];
    const view = render(
      <MessageAttachments attachments={attachments()} base="http://hive" token="t" />,
    );
    const open = await screen.findByRole("button", { name: "查看图片 shot.png" });
    await vi.waitFor(() => expect(open).toHaveProperty("disabled", false));
    fireEvent.click(open);
    await screen.findByRole("dialog", { name: "shot.png" });
    fireEvent.keyDown(window, { key: "+" });
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("150%");
    // 每次重新渲染都是新的数组、新的对象，内容不变
    view.rerender(<MessageAttachments attachments={attachments()} base="http://hive" token="t" />);
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("150%");
    view.rerender(<MessageAttachments attachments={attachments()} base="http://hive" token="t2" />);
    expect(screen.getByRole("button", { name: "复位缩放" }).textContent).toBe("150%");
  });
});

const viewerOf = (name: string) => screen.getByRole("dialog", { name });

describe("滚轮缩放倍数", () => {
  it("按滚动量连续缩放：捏合的小事件缩得慢，鼠标滚轮一格约 1.2 倍，单次有上限", () => {
    expect(wheelZoomFactor({ deltaY: -2, deltaMode: 0, ctrlKey: true })).toBeCloseTo(1.012, 3);
    expect(wheelZoomFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false })).toBeCloseTo(1.197, 3);
    expect(wheelZoomFactor({ deltaY: 100, deltaMode: 0, ctrlKey: false })).toBeLessThan(1);
    // Firefox 按行滚动：3 行折算成 48px
    expect(wheelZoomFactor({ deltaY: -3, deltaMode: 1, ctrlKey: false })).toBeCloseTo(1.09, 2);
    expect(wheelZoomFactor({ deltaY: -2000, deltaMode: 0, ctrlKey: true })).toBeCloseTo(
      Math.exp(0.22),
      5,
    );
  });
});

describe("文件预览", () => {
  const file = (id: string, name: string, kind: "text" | "file", mime: string) => ({
    id,
    name,
    kind,
    mime,
    size: 20,
    sha256: "0".repeat(64),
  });

  it.each(["图片", "文件"])("3D 消息详情中的%s预览接管 Tab，关闭后回到原附件", async (kind) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("预览内容")),
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:studio-preview" }));
    const image = {
      id: "00000000-0000-4000-8000-0000000000f7",
      name: "图.png",
      kind: "image" as const,
      mime: "image/png",
      size: 10,
      sha256: "0".repeat(64),
    };
    render(
      <MessageAttachments
        studio
        attachments={[
          image,
          { ...image, id: "00000000-0000-4000-8000-0000000000f8", name: "另一张.png" },
          file("00000000-0000-4000-8000-0000000000f9", "稿.txt", "text", "text/plain"),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    const trigger = screen.getByRole("button", {
      name: kind === "图片" ? "查看图片 图.png" : "预览 稿.txt",
    });
    await vi.waitFor(() => expect(trigger).toHaveProperty("disabled", false));
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    const close = within(dialog).getByRole("button", { name: "关闭" });
    expect(document.activeElement).toBe(close);
    // jsdom 没有布局，模拟可见的预览工具栏。
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    for (const button of buttons)
      Object.defineProperty(button, "getClientRects", { value: () => [{}] });
    fireEvent.keyDown(close, { key: "Tab" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0]!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(close);
    // 点击正文后，下一次 Tab 仍留在预览内。
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(close);
    if (kind === "图片") {
      fireEvent.keyDown(close, { key: "ArrowRight" });
      expect(screen.getByRole("dialog", { name: "另一张.png" })).toBe(dialog);
      fireEvent.keyDown(close, { key: "Escape" });
    } else fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("Markdown、代码和 PDF 在页面内预览，其他文件照旧下载", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("# 对比报告\n\n结论在这里")),
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview" }));
    render(
      <MessageAttachments
        attachments={[
          file("00000000-0000-4000-8000-0000000000a1", "report.md", "text", "text/markdown"),
          file("00000000-0000-4000-8000-0000000000a2", "spec.pdf", "file", "application/pdf"),
          file("00000000-0000-4000-8000-0000000000a3", "data.zip", "file", "application/zip"),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 report.md" }));
    const dialog = await screen.findByRole("dialog", { name: "预览 report.md" });
    // Markdown 渲染器按需加载，机器忙时第一次可能要多等一会
    expect(
      await screen.findByRole("heading", { name: "对比报告" }, { timeout: 5_000 }),
    ).toBeTruthy();
    expect(dialog.textContent).toContain("结论在这里");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "预览 spec.pdf" }));
    await vi.waitFor(() => expect(document.querySelector("iframe.file-preview-pdf")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // 不能预览的照旧是下载
    expect(screen.getByRole("button", { name: "下载 data.zip" })).toBeTruthy();
  });

  it("预览顶部能停到右侧栏：弹窗关掉交给 onDock；停靠时不是弹窗、不接管 Esc，能放大回弹窗", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("# 方案\n\n正文")),
    );
    const report = file("00000000-0000-4000-8000-0000000000d9", "plan.md", "text", "text/markdown");
    const onDock = vi.fn();
    const { unmount } = render(
      <MessageAttachments attachments={[report]} base="http://hive" token="t" onDock={onDock} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 plan.md" }));
    await screen.findByRole("dialog", { name: "预览 plan.md" });
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏打开" }));
    expect(onDock).toHaveBeenCalledWith(report);
    expect(screen.queryByRole("dialog")).toBeNull();
    unmount();

    // 不给 onDock 就没有这个按钮（例如代码面板里的预览）
    render(<MessageAttachments attachments={[report]} base="http://hive" token="t" />);
    fireEvent.click(screen.getByRole("button", { name: "预览 plan.md" }));
    await screen.findByRole("dialog", { name: "预览 plan.md" });
    expect(screen.queryByRole("button", { name: "在右侧栏打开" })).toBeNull();
    cleanup();

    const onClose = vi.fn();
    const onUndock = vi.fn();
    render(
      <FilePreview
        attachment={report}
        base="http://hive"
        token="t"
        docked
        onClose={onClose}
        onUndock={onUndock}
        notice={<button type="button">有新版本</button>}
      />,
    );
    expect(await screen.findByRole("heading", { name: "方案" }, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "有新版本" })).toBeTruthy();
    // 停靠时只有「放大成弹窗」，没有铺满窗口的放大
    expect(screen.queryByRole("button", { name: "放大预览" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "放大成弹窗" }));
    expect(onUndock).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭侧栏预览" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("记住上次在右侧栏看：之后点文件直接停到右侧栏，放大成弹窗改回弹窗，关掉不算改", async () => {
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("# 方案\n\n正文")),
    );
    const report = file("00000000-0000-4000-8000-0000000000da", "plan.md", "text", "text/markdown");
    const onDock = vi.fn();
    render(
      <MessageAttachments attachments={[report]} base="http://hive" token="t" onDock={onDock} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 plan.md" }));
    await screen.findByRole("dialog", { name: "预览 plan.md" });
    fireEvent.click(screen.getByRole("button", { name: "在右侧栏打开" }));
    expect(localStorage.getItem("superhive.preview-docked")).toBe("1");

    // 再点文件：不弹窗，直接交给 onDock
    onDock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "预览 plan.md" }));
    expect(onDock).toHaveBeenCalledWith(report);
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();

    // 没有右侧栏可停（不给 onDock）时照旧弹窗
    render(<MessageAttachments attachments={[report]} base="http://hive" token="t" />);
    fireEvent.click(screen.getByRole("button", { name: "预览 plan.md" }));
    await screen.findByRole("dialog", { name: "预览 plan.md" });
    cleanup();

    const onClose = vi.fn();
    render(
      <FilePreview
        attachment={report}
        base="http://hive"
        token="t"
        docked
        onClose={onClose}
        onUndock={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "关闭侧栏预览" }));
    expect(localStorage.getItem("superhive.preview-docked")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "放大成弹窗" }));
    expect(localStorage.getItem("superhive.preview-docked")).toBeNull();
  });

  it("音视频在页面内播放：老附件只记了 octet-stream 也按扩展名认出来，并按正确的类型交给播放器", async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob([new Uint8Array([0, 0, 0, 0x18])]))),
    );
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          blobs.push(blob);
          return `blob:media-${blobs.length}`;
        },
        revokeObjectURL: () => {},
      }),
    );
    render(
      <MessageAttachments
        attachments={[
          file(
            "00000000-0000-4000-8000-0000000000c1",
            "bird.mp4",
            "file",
            "application/octet-stream",
          ),
          file("00000000-0000-4000-8000-0000000000c2", "voice.mp3", "file", "audio/mpeg"),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 bird.mp4" }));
    const video = await vi.waitFor(() => {
      const element = document.querySelector<HTMLVideoElement>("video.file-preview-video");
      if (!element) throw new Error("no video");
      return element;
    });
    expect(video.getAttribute("src")).toMatch(/^blob:media-/);
    expect(video.hasAttribute("controls")).toBe(true);
    expect(blobs.at(-1)?.type).toBe("video/mp4");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    fireEvent.click(screen.getByRole("button", { name: "预览 voice.mp3" }));
    await vi.waitFor(() =>
      expect(document.querySelector(".file-preview-audio audio")).toBeTruthy(),
    );
  });

  it("附件已经没了：给了说明就显示说明（按保留设置删的），没给照旧报读取失败", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 404 })),
    );
    const gone = file("00000000-0000-4000-8000-0000000000b1", "old.md", "text", "text/markdown");
    const { unmount } = render(
      <FilePreview
        attachment={gone}
        base="http://hive"
        token="t"
        onClose={vi.fn()}
        goneText="附件已按保留设置删除。"
      />,
    );
    const status = await screen.findByText("附件已按保留设置删除。");
    expect(status.classList.contains("danger")).toBe(false);
    unmount();
    const other = file("00000000-0000-4000-8000-0000000000b2", "old2.md", "text", "text/markdown");
    render(<FilePreview attachment={other} base="http://hive" token="t" onClose={vi.fn()} />);
    expect(await screen.findByText("无法读取附件（404）")).toBeTruthy();
  });

  it("本机房主能在预览顶部用本机应用打开、在文件夹中显示；程序类只能显示；失败在标题下说明", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("# 方案")),
    );
    const report = file("00000000-0000-4000-8000-0000000000a7", "plan.md", "text", "text/markdown");
    // 没有本机能力（远程设备、访客）：没有这两个按钮
    const { unmount } = render(
      <FilePreview attachment={report} base="http://hive" token="t" onClose={vi.fn()} />,
    );
    expect(screen.getByRole("button", { name: "下载" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "用本机应用打开" })).toBeNull();
    expect(screen.queryByRole("button", { name: /中显示$/ })).toBeNull();
    unmount();

    const action = vi.fn(async () => {});
    const withLocal = (attachment: ReturnType<typeof file>) => (
      <AttachmentLocalOpenContext.Provider value={action}>
        <FilePreview attachment={attachment} base="http://hive" token="t" onClose={vi.fn()} />
      </AttachmentLocalOpenContext.Provider>
    );
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const view = render(withLocal(report));
    fireEvent.click(screen.getByRole("button", { name: "用本机应用打开" }));
    fireEvent.click(screen.getByRole("button", { name: "在访达中显示" }));
    expect(action.mock.calls).toEqual([
      [report, "open"],
      [report, "reveal"],
    ]);

    action.mockRejectedValueOnce(new Error("附件文件已被清理。"));
    fireEvent.click(screen.getByRole("button", { name: "用本机应用打开" }));
    expect(await screen.findByText("附件文件已被清理。")).toBeTruthy();

    // 程序、脚本：直接打开会运行代码，只给显示
    platform.mockReturnValue("Win32");
    const script = file(
      "00000000-0000-4000-8000-0000000000a8",
      "setup.exe",
      "file",
      "application/octet-stream",
    );
    view.rerender(withLocal(script));
    expect(screen.queryByRole("button", { name: "用本机应用打开" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "在资源管理器中显示" }));
    expect(action).toHaveBeenLastCalledWith(script, "reveal");
    platform.mockRestore();
  });

  it("PDF 在页面内预览：老附件只记了 octet-stream 也按扩展名认出来，按 application/pdf 交给查看器", async () => {
    const blobs: Blob[] = [];
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => new Response(new Blob(["%PDF-1.4"], { type: "application/octet-stream" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          blobs.push(blob);
          return `blob:pdf-${blobs.length}`;
        },
        revokeObjectURL: () => {},
      }),
    );
    render(
      <MessageAttachments
        attachments={[
          file(
            "00000000-0000-4000-8000-0000000000d1",
            "old.PDF",
            "file",
            "application/octet-stream",
          ),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 old.PDF" }));
    const frame = await vi.waitFor(() => {
      const element = document.querySelector<HTMLIFrameElement>("iframe.file-preview-pdf");
      if (!element) throw new Error("no pdf frame");
      return element;
    });
    expect(frame.getAttribute("src")).toBe(`blob:pdf-${blobs.length}`);
    expect(blobs.at(-1)?.type).toBe("application/pdf");
    // 只向服务端取一次文件，不再 fetch(blob:)：生产环境 CSP 的 connect-src 不含 blob:
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "http://hive/api/attachments/00000000-0000-4000-8000-0000000000d1",
    ]);
  });

  it("Office 文档在页面内预览；超过大小上限的不下载，提示并给出下载", async () => {
    const book = utils.book_new();
    utils.book_append_sheet(
      book,
      utils.aoa_to_sheet([
        ["城市", "温度"],
        ["上海", 18.5],
      ]),
      "天气",
    );
    const xlsx = write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () => new Response(xlsx),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x" }));
    const huge = {
      ...file(
        "00000000-0000-4000-8000-0000000000e2",
        "huge.pptx",
        "file",
        "application/octet-stream",
      ),
      size: 60 * 1024 * 1024,
    };
    render(
      <MessageAttachments
        attachments={[
          file(
            "00000000-0000-4000-8000-0000000000e1",
            "weather.xlsx",
            "file",
            "application/octet-stream",
          ),
          huge,
        ]}
        base="http://hive"
        token="t"
      />,
    );
    expect(previewKind(huge)).toBe("office");
    fireEvent.click(screen.getByRole("button", { name: "预览 weather.xlsx" }));
    const dialog = await screen.findByRole("dialog", { name: "预览 weather.xlsx" });
    // 表格渲染器按需加载，机器忙时第一次可能要多等一会
    const table = await within(dialog).findByRole("table", { name: "天气" }, { timeout: 10_000 });
    expect(table.textContent).toContain("18.5");
    // 文件只取一次，交给 OfficePreview，不再按文本读
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));

    fireEvent.click(screen.getByRole("button", { name: "预览 huge.pptx" }));
    const second = await screen.findByRole("dialog", { name: "预览 huge.pptx" });
    const alert = within(second).getByRole("alert");
    expect(alert.textContent).toContain("文件超过 50.0 MB");
    expect(within(alert).getByRole("button", { name: "下载" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("HTML 默认显示渲染后的页面（sandbox iframe、不同源），可切到源码，新窗口打开会重新申请预览链接", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/preview")) {
          return new Response(
            JSON.stringify({ url: `/api/attachment-previews/tok${calls.length}` }),
          );
        }
        return new Response("<h1>Hello</h1>");
      }),
    );
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:preview" }));
    const opened = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const open = vi.fn(() => opened);
    vi.stubGlobal("open", open);
    render(
      <MessageAttachments
        attachments={[
          file("00000000-0000-4000-8000-0000000000b1", "page.html", "text", "text/plain"),
        ]}
        base="http://hive"
        token="t"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "预览 page.html" }));
    const frame = await vi.waitFor(() => {
      const element = document.querySelector<HTMLIFrameElement>("iframe.file-preview-page");
      if (!element) throw new Error("no iframe");
      return element;
    });
    expect(frame.getAttribute("src")).toMatch(/^http:\/\/hive\/api\/attachment-previews\/tok/);
    expect(frame.getAttribute("sandbox")).toBe(
      "allow-scripts allow-popups allow-forms allow-modals",
    );
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(calls).toContainEqual({
      url: "http://hive/api/attachments/00000000-0000-4000-8000-0000000000b1/preview",
      method: "POST",
    });

    // 切到源码：按 html 高亮的代码
    fireEvent.click(screen.getByRole("radio", { name: "源码" }));
    expect(document.querySelector("iframe.file-preview-page")).toBeNull();
    await vi.waitFor(() =>
      expect(document.querySelector(".file-preview-text code")?.textContent).toContain("<h1>"),
    );

    // 新窗口打开：同步开窗、切断 opener，再换一个新的预览链接跳过去
    const before = calls.filter((call) => call.url.endsWith("/preview")).length;
    fireEvent.click(screen.getByRole("button", { name: "新窗口打开" }));
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(opened.opener).toBeNull();
    await vi.waitFor(() =>
      expect(opened.location.href).toMatch(/^http:\/\/hive\/api\/attachment-previews\/tok/),
    );
    expect(calls.filter((call) => call.url.endsWith("/preview")).length).toBe(before + 1);

    // 放大：铺满窗口，选择记在本机，再点还原
    const backdrop = () => document.querySelector(".file-preview-backdrop")!;
    expect(backdrop().classList.contains("maximized")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "放大预览" }));
    expect(backdrop().classList.contains("maximized")).toBe(true);
    expect(localStorage.getItem("superhive.preview-maximized")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "还原大小" }));
    expect(backdrop().classList.contains("maximized")).toBe(false);
    expect(localStorage.getItem("superhive.preview-maximized")).toBeNull();
  });
});
