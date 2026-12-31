import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  AttachmentPublisher,
  describeBrokenDirective,
  describeFailures,
  parseAttachmentDirective,
} from "./attachment-publisher.js";
import { MAX_ATTACHMENT_BYTES } from "./hive-protocol.js";

describe("parseAttachmentDirective", () => {
  it("accepts Windows line endings and file:// URLs", () => {
    const parsed = parseAttachmentDirective(
      "做好了。\r\n\r\n<hive-attachments>\r\nout\\report.md\r\n</hive-attachments>\r\n",
    );
    expect(parsed).toEqual({ text: "做好了。", paths: ["out\\report.md"], broken: false });
    const url = process.platform === "win32" ? "file:///C:/repo/out.txt" : "file:///repo/out.txt";
    const expected = process.platform === "win32" ? "C:\\repo\\out.txt" : "/repo/out.txt";
    expect(
      parseAttachmentDirective(`ok\n<hive-attachments>\n${url}\n</hive-attachments>`).paths,
    ).toEqual([expected]);
  });

  it("取出回复末尾的附件声明并从正文去掉", () => {
    const parsed = parseAttachmentDirective(
      "做好了，见附件。\n\n<hive-attachments>\noutput/a.jpg\n- `output/b.png`\nfile:///tmp/c.txt\noutput/a.jpg\n</hive-attachments>\n",
    );
    expect(parsed.text).toBe("做好了，见附件。");
    expect(parsed.paths).toEqual(["output/a.jpg", "output/b.png", "/tmp/c.txt"]);
  });

  it("开头、结束标记里多打了空白也认", () => {
    // rd #13828、#13919：开头写成「< hive-attachments>」，整段被当成正文发了，附件 0 个
    const parsed = parseAttachmentDirective(
      "补发见图。\n\n< hive-attachments>\noutput/a.png\noutput/b.png\n</ hive-attachments >\n",
    );
    expect(parsed).toEqual({
      text: "补发见图。",
      paths: ["output/a.png", "output/b.png"],
      broken: false,
    });
    expect(
      parseAttachmentDirective(
        "图。\n< hive-attachments >\r\noutput/a.png\r\n< /HIVE-ATTACHMENTS>\r\n",
      ).paths,
    ).toEqual(["output/a.png"]);
  });

  it("结尾留着写错的标记：不当成正文发，交给 Bridge 写明没识别成声明", () => {
    const malformed = { paths: [], broken: true, reason: "malformed" };
    // 开头拼错
    expect(
      parseAttachmentDirective(
        "补发见图。\n\n<hive-attachment>\noutput/a.png\n</hive-attachments>\n",
      ),
    ).toEqual({ text: "补发见图。", ...malformed });
    // 结束标记前多了个空行
    expect(
      parseAttachmentDirective("图。\n<hive-attachment>\noutput/a.png\n\n</hive-attachments>\n"),
    ).toEqual({ text: "图。", ...malformed });
    // 结束标记多写了一行：多出来的那行不会被当成开头标记（rd-bee3 review）
    expect(
      parseAttachmentDirective(
        "做好了。\n<hive-attachment>\noutput/a.png\n</hive-attachments>\n</hive-attachments>\n",
      ),
    ).toEqual({ text: "做好了。", ...malformed });
    // 开头和别的字在同一行：从标记起都不发，同一行标记前面的字留着
    expect(
      parseAttachmentDirective(
        "图：\n\n附件如下：<hive-attachments>\noutput/a.png\noutput/b.png\n</hive-attachments>",
      ),
    ).toEqual({ text: "图：\n\n附件如下：", ...malformed });
    // 开头标记紧跟在一句话后面（rd-bee2 review）：那句总结不能跟着被吃掉
    expect(
      parseAttachmentDirective(
        "做好了，改动和验证都完成了。截图如下：<hive-attachments>\noutput/a.png\n</hive-attachments>",
      ),
    ).toEqual({ text: "做好了，改动和验证都完成了。截图如下：", ...malformed });
    // 没有开头标记：只去掉结束标记，前面的行留着
    expect(parseAttachmentDirective("output/a.png\n</hive-attachments>\n")).toEqual({
      text: "output/a.png",
      ...malformed,
    });
    // 前面段落里提到的标记不动：最后一个段落里没有开头标记，只去掉结束标记
    expect(
      parseAttachmentDirective(
        "写法：\n<hive-attachment>\n路径\n</hive-attachments>\n\n补发：\noutput/a.png\n</hive-attachments>",
      ),
    ).toEqual({
      text: "写法：\n<hive-attachment>\n路径\n</hive-attachments>\n\n补发：\noutput/a.png",
      ...malformed,
    });
  });

  it("结尾的声明里没有路径：去掉标记，原因是「没写路径」而不是「标记写错」", () => {
    // 真实消息里最常见的一种（rd-bee3 review：结尾是结束标记的 17 条里 12 条）
    const empty = { paths: [], broken: true, reason: "empty" };
    const malformed = { paths: [], broken: true, reason: "malformed" };
    expect(parseAttachmentDirective("图。\n<hive-attachments>\n\n</hive-attachments>\n")).toEqual({
      text: "图。",
      ...empty,
    });
    expect(parseAttachmentDirective("图。\n<hive-attachments>\n \n</hive-attachments>\n")).toEqual({
      text: "图。",
      ...empty,
    });
    // 只有结束标记、没有开头：算写错，不算空声明
    expect(parseAttachmentDirective("</hive-attachments>")).toEqual({ text: "", ...malformed });
    // 没有开头、结束标记又多写一行：多出来的结束标记也不留在正文里
    expect(parseAttachmentDirective("图：\n</hive-attachments>\n</hive-attachments>\n")).toEqual({
      text: "图：",
      ...malformed,
    });
    expect(
      parseAttachmentDirective(
        "图。\n<hive-attachments>\n</hive-attachments>\n</hive-attachments>\n",
      ),
    ).toEqual({ text: "图。", ...empty });
    expect(describeBrokenDirective("empty")).toBe("\n\n（附件没有发出：附件声明里没有写文件路径）");
    expect(describeBrokenDirective("malformed")).toBe(
      "\n\n（附件没有发出：回复末尾的附件标记写错了，没有识别成声明）",
    );
  });

  it("声明里夹着的标记行不是路径", () => {
    // 结束标记多写了一行：以前会多一句「以下附件没有发出：</hive-attachments> — 文件不存在」
    expect(
      parseAttachmentDirective(
        "做好了。\n<hive-attachments>\noutput/a.png\n</hive-attachments>\n</hive-attachments>\n",
      ),
    ).toEqual({ text: "做好了。", paths: ["output/a.png"], broken: false });
  });

  it("正文中途提到标记不算声明", () => {
    const text =
      "用法：在回复末尾写 <hive-attachments> 与 </hive-attachments> 包住路径。之后再说别的。";
    expect(parseAttachmentDirective(text)).toEqual({ text, paths: [], broken: false });
    const inline = "末尾写 <hive-attachments>a.png</hive-attachments>";
    expect(parseAttachmentDirective(inline).paths).toEqual([]);
    expect(parseAttachmentDirective(inline).broken).toBe(false);
    // 标记后面还有正文：不是结尾的声明，也不是写错的声明
    const earlier = "<hive-attachments>\noutput/a.png\n</hive-attachments>\n之后再说别的。";
    expect(parseAttachmentDirective(earlier)).toEqual({ text: earlier, paths: [], broken: false });
  });
});

describe("AttachmentPublisher", () => {
  function setup(access: "read-only" | "workspace" | "full" = "workspace") {
    const base = mkdtempSync(path.join(tmpdir(), "att-pub-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const cwd = path.join(base, "ws");
    mkdirSync(path.join(cwd, "out"), { recursive: true });
    writeFileSync(path.join(cwd, "out", "pic.png"), "png-bytes");
    writeFileSync(path.join(base, "secret.txt"), "top secret");
    symlinkSync(path.join(base, "secret.txt"), path.join(cwd, "link.txt"));
    const uploads: Array<{ url: string; auth: string | null; name: string }> = [];
    const fetcher = (async (input: URL | string, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get("file") as File;
      uploads.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
        name: file.name,
      });
      return Response.json({ id: `id-${uploads.length}` }, { status: 201 });
    }) as typeof fetch;
    const publisher = new AttachmentPublisher({
      serverUrl: "http://hive",
      roomId: "general",
      token: "tok",
      cwd,
      access,
      fetch: fetcher,
    });
    return { publisher, uploads, base, cwd };
  }

  it("上传工作目录内的文件；目录外、符号链接逃逸、不存在的都拒绝", async () => {
    const { publisher, uploads, base, cwd } = setup();
    const result = await publisher.publish([
      "out/pic.png",
      path.join(base, "secret.txt"),
      "link.txt",
      "../secret.txt",
      "missing.png",
      cwd,
    ]);
    expect(result.attachmentIds).toEqual(["id-1"]);
    expect(uploads).toEqual([
      { url: "http://hive/api/rooms/general/attachments", auth: "Bearer tok", name: "pic.png" },
    ]);
    expect(result.failures.map((failure) => failure.reason)).toEqual([
      "只能发布工作目录内的文件",
      "只能发布工作目录内的文件",
      "只能发布工作目录内的文件",
      "文件不存在",
      "不是普通文件",
    ]);
    expect(describeFailures(result.failures)).toContain("secret.txt — 只能发布工作目录内的文件");
  });

  it("按声明交付源码 ZIP，正文提到的测试记录不随附", async () => {
    const { publisher, uploads, cwd } = setup();
    // 空 ZIP 的中央目录结束记录，不依赖系统压缩工具。
    const zip = Buffer.alloc(22);
    zip.writeUInt32LE(0x06054b50);
    writeFileSync(path.join(cwd, "source.zip"), zip);
    writeFileSync(path.join(cwd, "checks.json"), "{}");
    const reply = parseAttachmentDirective(
      "源码已打包，checks.json 中的测试全部通过。\n<hive-attachments>\nsource.zip\n</hive-attachments>",
    );
    expect(await publisher.publish(reply.paths)).toEqual({ attachmentIds: ["id-1"], failures: [] });
    expect(uploads.map((upload) => upload.name)).toEqual(["source.zip"]);
  });

  it("验证包超限时只报告失败，不拆包上传", async () => {
    const { publisher, uploads, cwd } = setup();
    const file = path.join(cwd, "review.zip");
    writeFileSync(file, "");
    truncateSync(file, MAX_ATTACHMENT_BYTES + 1);
    const result = await publisher.publish(["review.zip"]);
    expect(result.attachmentIds).toEqual([]);
    expect(describeFailures(result.failures)).toContain("review.zip — 超过 20 MB");
    expect(uploads).toEqual([]);
  });

  it("只读档一律不发布", async () => {
    const { publisher, uploads } = setup("read-only");
    const result = await publisher.publish(["out/pic.png"]);
    expect(result.attachmentIds).toEqual([]);
    expect(result.failures[0]?.reason).toContain("只读");
    expect(uploads).toEqual([]);
  });
});
