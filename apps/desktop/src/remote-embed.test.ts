import { describe, expect, it } from "vitest";
import {
  EMBED_PARAM,
  embedBounds,
  embedHostDetail,
  embedHostScript,
  embedNavigateUrl,
  embedUrl,
  parseEmbedFrame,
  parseRemoteJump,
  parseRemoteSessionTarget,
  remoteJumpScript,
  remoteSessionScript,
  sameRemotePage,
  withoutEmbedParam,
  type EmbedFrame,
} from "./remote-embed.js";

const frame = (patch: Partial<EmbedFrame> = {}): EmbedFrame => ({
  x: 260,
  y: 0,
  width: 940,
  height: 760,
  viewportWidth: 1200,
  viewportHeight: 800,
  obscured: false,
  roomsCollapsed: false,
  insetRight: 0,
  theme: "light",
  ...patch,
});

describe("parseEmbedFrame", () => {
  it("收本机页面报的位置：形状对就照收，null 是「现在没有这一块」", () => {
    expect(parseEmbedFrame(frame())).toEqual(frame());
    expect(parseEmbedFrame(null)).toBeNull();
    // 老页面没带 insetRight：当 0
    const { insetRight: _drop, ...noInset } = frame();
    void _drop;
    expect(parseEmbedFrame(noInset)).toEqual(frame());
  });

  it("形状不对整份不要：不是数、太大、负的宽高、不认识的主题", () => {
    expect(parseEmbedFrame(undefined)).toBeUndefined();
    expect(parseEmbedFrame([1, 2])).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), x: "260" })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), width: Number.NaN })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), height: -1 })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), viewportWidth: 1e9 })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), insetRight: -5 })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), obscured: "no" })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), roomsCollapsed: 1 })).toBeUndefined();
    expect(parseEmbedFrame({ ...frame(), theme: "blue" })).toBeUndefined();
  });
});

describe("embedBounds", () => {
  it("本机页面的 CSS 像素乘上缩放，摆到窗口内容区", () => {
    expect(embedBounds(frame(), 1, { width: 1200, height: 800 })).toEqual({
      x: 260,
      y: 0,
      width: 940,
      height: 760,
    });
    // 本机页面放大到 125%：页面报的是缩小后的 CSS 像素，摆的时候乘回去
    expect(
      embedBounds(
        frame({ x: 208, width: 752, height: 608, viewportWidth: 960, viewportHeight: 640 }),
        1.25,
        { width: 1200, height: 800 },
      ),
    ).toEqual({ x: 260, y: 0, width: 940, height: 760 });
  });

  it("窗口刚改了大小、页面还没重新报：按上次的右边距、下边距推算，不慢一拍", () => {
    // 那块贴着右边（右边距 0）、下边留 40 给底栏：窗口变宽变高，宽高跟着变
    expect(embedBounds(frame(), 1, { width: 1400, height: 900 })).toEqual({
      x: 260,
      y: 0,
      width: 1140,
      height: 860,
    });
    // 窗口缩得比左边还窄：宽高不出负数
    expect(embedBounds(frame(), 1, { width: 200, height: 20 })).toEqual({
      x: 260,
      y: 0,
      width: 0,
      height: 0,
    });
  });

  it("缩放不像话的当 1", () => {
    expect(embedBounds(frame(), 0, { width: 1200, height: 800 }).x).toBe(260);
    expect(embedBounds(frame(), Number.NaN, { width: 1200, height: 800 }).x).toBe(260);
  });
});

describe("对方页面的地址", () => {
  it("加上嵌入参数，hash 里的房间、邀请令牌原样留着", () => {
    const url = embedUrl("http://10.0.0.2:8787/#kx001?invite=abc", "mac");
    expect(new URL(url).searchParams.get(EMBED_PARAM)).toBe("mac");
    expect(new URL(url).hash).toBe("#kx001?invite=abc");
    expect(withoutEmbedParam(url)).toBe("http://10.0.0.2:8787/#kx001?invite=abc");
    expect(withoutEmbedParam("not a url")).toBe("not a url");
    expect(withoutEmbedParam("http://a:1/?x=1")).toBe("http://a:1/?x=1");
  });

  it("同一页：不管嵌入参数、末尾的 /；房间不同就不是同一页", () => {
    expect(sameRemotePage("http://a:1/?superhive-embed=mac#r1", "http://a:1#r1")).toBe(true);
    expect(sameRemotePage("http://a:1/#r1", "http://a:1/#r2")).toBe(false);
    expect(sameRemotePage("http://a:1/", "http://b:1/")).toBe(false);
  });

  it("嵌着的页面换房间只换 hash，不整页重新载入；没指定房间就不动；不是同一页（出错页）才整页载入", () => {
    const current = "http://a:1/?superhive-embed=mac#r1";
    expect(embedNavigateUrl(current, "http://a:1/#r2", "mac")).toBe(
      "http://a:1/?superhive-embed=mac#r2",
    );
    // 对方页面自己去掉了地址上的参数：照样只换 hash，不因为多了参数整页重来
    expect(embedNavigateUrl("http://a:1/#r1", "http://a:1/#r2", "mac")).toBe("http://a:1/#r2");
    expect(embedNavigateUrl(current, "http://a:1/", "mac")).toBe(current);
    expect(embedNavigateUrl("data:text/html,x", "http://a:1/#r2", "mac")).toBe(
      "http://a:1/?superhive-embed=mac#r2",
    );
    expect(embedNavigateUrl("http://a:1/login", "http://a:1/#r2", "overlay")).toBe(
      "http://a:1/?superhive-embed=overlay#r2",
    );
  });
});

describe("给对方页面的让位", () => {
  it("macOS：那块顶到窗口最左边（左侧栏收起）才给红黄绿按钮让位；全屏不让", () => {
    const base = { mode: "mac" as const, fullscreen: false, hostZoom: 1, embedZoom: 1 };
    expect(embedHostDetail({ ...base, frame: frame() })).toEqual({
      insetLeft: 0,
      insetRight: 0,
      roomsCollapsed: false,
      theme: "light",
    });
    expect(
      embedHostDetail({ ...base, frame: frame({ x: 0, roomsCollapsed: true, theme: "dark" }) }),
    ).toEqual({ insetLeft: 78, insetRight: 0, roomsCollapsed: true, theme: "dark" });
    expect(embedHostDetail({ ...base, fullscreen: true, frame: frame({ x: 0 }) }).insetLeft).toBe(
      0,
    );
    // 对方页面自己放大到 200%：让的 CSS 像素减半
    expect(embedHostDetail({ ...base, embedZoom: 2, frame: frame({ x: 0 }) }).insetLeft).toBe(39);
  });

  it("Windows / Linux：右边给系统按钮让本机页面报的宽度，按两边的缩放换算", () => {
    const detail = embedHostDetail({
      mode: "overlay",
      fullscreen: false,
      hostZoom: 1.25,
      embedZoom: 1,
      frame: frame({ insetRight: 110.4 }),
    });
    expect(detail).toMatchObject({ insetLeft: 0, insetRight: 138 });
    expect(
      embedHostDetail({
        mode: "native",
        fullscreen: false,
        hostZoom: 1,
        embedZoom: 1,
        frame: frame({ x: 0, insetRight: 138 }),
      }),
    ).toMatchObject({ insetLeft: 0, insetRight: 0 });
  });

  it("发给对方页面的脚本只拼数、布尔值和固定的两个词", () => {
    const script = embedHostScript({
      insetLeft: 78,
      insetRight: Number.NaN,
      roomsCollapsed: "yes" as unknown as boolean,
      theme: '"</script><script>alert(1)//' as "dark",
    });
    expect(script).toContain(
      '{"insetLeft":78,"insetRight":0,"roomsCollapsed":false,"theme":"light"}',
    );
    expect(script).not.toContain("alert");
    expect(script).toContain('new CustomEvent("superhive:host"');
  });

  it("本机页面接着「带入我的 Agent」时才告诉对方页面交给桌面端", () => {
    const base = { mode: "mac" as const, fullscreen: false, hostZoom: 1, embedZoom: 1 };
    expect(embedHostDetail({ ...base, frame: frame() })).not.toHaveProperty("bringAgent");
    const detail = embedHostDetail({ ...base, frame: frame(), bringAgent: true });
    expect(detail.bringAgent).toBe(true);
    expect(embedHostScript(detail)).toContain('"bringAgent":true');
    expect(embedHostScript({ ...detail, bringAgent: "yes" as unknown as boolean })).not.toContain(
      "bringAgent",
    );
  });
});

describe("remoteJumpScript", () => {
  const id = "6B9567D7-89F0-4568-A5B2-112BB44B117E";

  it("记下要跳的那一条、发 superhive:jump：页面里跑起来能拿到房间、消息 ID 和序号", () => {
    const script = remoteJumpScript({ roomId: "general", messageId: id, messageSeq: 205 })!;
    const events: string[] = [];
    const page = {
      dispatchEvent: (event: Event) => events.push(event.type),
    } as unknown as Record<string, unknown>;
    new Function("window", "CustomEvent", script)(page, Event);
    expect(page.__superhiveJump).toEqual({
      roomId: "general",
      messageId: id.toLowerCase(),
      messageSeq: 205,
    });
    expect(events).toEqual(["superhive:jump"]);
  });

  it("只拼校验过的：房间、消息 ID 不像样的不发，序号不像样只丢序号", () => {
    expect(remoteJumpScript({ roomId: '"</script><script>alert(1)//', messageId: id })).toBe(
      undefined,
    );
    expect(remoteJumpScript({ roomId: "general", messageId: `${id}"); alert(1); ("` })).toBe(
      undefined,
    );
    const script = remoteJumpScript({ roomId: "general", messageId: id, messageSeq: Number.NaN })!;
    expect(script).toContain(`{"roomId":"general","messageId":"${id.toLowerCase()}"}`);
    expect(script).not.toContain("messageSeq");
  });
});

describe("parseRemoteJump", () => {
  const id = "6b9567d7-89f0-4568-a5b2-112bb44b117e";

  it("本机页面交过来的要跳的那一条：只取房间、消息 ID 和序号，别的字段不要", () => {
    expect(
      parseRemoteJump({ roomId: "design", messageId: id, messageSeq: 7, origin: "http://x" }),
    ).toEqual({ roomId: "design", messageId: id, messageSeq: 7 });
    expect(parseRemoteJump({ roomId: "design", messageId: id, messageSeq: "7" })).toEqual({
      roomId: "design",
      messageId: id,
    });
  });

  it("没给、不是字符串的不要（老版本页面只给房间：只打开、不跳）", () => {
    expect(parseRemoteJump(undefined)).toBeUndefined();
    expect(parseRemoteJump(null)).toBeUndefined();
    expect(parseRemoteJump("design")).toBeUndefined();
    expect(parseRemoteJump({ roomId: "design" })).toBeUndefined();
    expect(parseRemoteJump({ roomId: "design", messageId: undefined })).toBeUndefined();
    expect(parseRemoteJump({ roomId: 1, messageId: id })).toBeUndefined();
  });
});

describe("parseRemoteSessionTarget 与 remoteSessionScript", () => {
  const subId = "6B9567D7-89F0-4568-A5B2-112BB44B117E";

  it("校验房间与会话切换/打开全部会话参数，并生成安全脚本派发 superhive:session", () => {
    expect(parseRemoteSessionTarget({ roomId: "design", sessionId: subId })).toEqual({
      roomId: "design",
      sessionId: subId.toLowerCase(),
    });
    expect(parseRemoteSessionTarget({ roomId: "design", sessionId: "main" })).toEqual({
      roomId: "design",
      sessionId: "main",
    });
    expect(parseRemoteSessionTarget({ roomId: "design", sessionAction: "all" })).toEqual({
      roomId: "design",
      action: "all",
    });
    expect(parseRemoteSessionTarget({ roomId: "design", action: "create" })).toEqual({
      roomId: "design",
      action: "create",
    });

    const script = remoteSessionScript({ roomId: "design", sessionId: subId })!;
    const events: string[] = [];
    const page = {
      dispatchEvent: (event: Event) => events.push(event.type),
    } as unknown as Record<string, unknown>;
    new Function("window", "CustomEvent", script)(page, Event);
    expect(page.__superhiveSession).toEqual({
      roomId: "design",
      sessionId: subId.toLowerCase(),
    });
    expect(events).toEqual(["superhive:session"]);
  });

  it("非法房间、非法会话 ID 或无动作时返回 undefined", () => {
    expect(parseRemoteSessionTarget({ roomId: "design" })).toBeUndefined();
    expect(parseRemoteSessionTarget({ roomId: "../bad", sessionId: "main" })).toBeUndefined();
    expect(parseRemoteSessionTarget({ roomId: "design", sessionId: "evil" })).toBeUndefined();
    expect(parseRemoteSessionTarget({ roomId: "design", action: "delete" })).toBeUndefined();
    expect(
      remoteSessionScript({ roomId: "design", sessionId: `${subId}"); alert(1); ("` }),
    ).toBeUndefined();
  });
});
