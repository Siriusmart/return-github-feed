import { memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { t } from "./i18n";

type MdNode = { type: string; children?: MdNode[]; value?: string };

// 对话栏最多放四列。更宽的表按原行分组，每个值旁边都带上对应的列名。
function studioBlocks() {
  return (root: MdNode, file: { value: unknown }) => {
    const blocks = root.children ?? [];
    if (blocks.every((b) => b.type === "definition" || b.type === "footnoteDefinition")) {
      // 单独发送引用定义时，Markdown 默认不显示任何文字。
      root.children = [{ type: "text", value: String(file.value) }];
      return;
    }
    function visit(node: MdNode) {
      const children = node.children;
      if (!children) return;
      if (node.type !== "table") return children.forEach(visit);
      const labels = children[0]?.children ?? [];
      if (labels.length <= 4) return;
      node.type = "studioRecords";
      node.children = (children.length > 1 ? children.slice(1) : [undefined]).map((row) => ({
        type: "paragraph",
        children: labels.flatMap((label, i) => [
          ...(i ? [{ type: "break" }] : []),
          { type: "strong", children: label.children },
          { type: "text", value: " " },
          ...(row?.children?.[i]?.children ?? []),
        ]),
      }));
    }
    visit(root);
  };
}

// 整条发言只有一个动作（定位原文）。保留 Markdown 的层次，但不在按钮里再放链接、
// 复制按钮或勾选框，也不向外部图片地址发请求。
function block(kind: string) {
  return ({ children }: { children?: ReactNode }) => <span data-block={kind}>{children}</span>;
}

const heading = block("heading");
const components: Components = {
  p: block("paragraph"),
  h1: heading,
  h2: heading,
  h3: heading,
  h4: heading,
  h5: heading,
  h6: heading,
  blockquote: block("quote"),
  pre: block("pre"),
  hr: block("rule"),
  ul: block("ul"),
  // 这里没有真正的 <ol>。Chrome 会忽略 list-item 计数器的重置，把整栏的条目连着往下数，所以自己计数。
  ol: ({ start, children }) => (
    <span data-block="ol" style={{ counterReset: `studio-item ${Number(start ?? 1) - 1}` }}>
      {children}
    </span>
  ),
  li: ({ className, children }) => (
    <span data-block="li" className={className}>
      {children}
    </span>
  ),
  input: ({ checked }) => <span>{checked ? "☑" : "☐"}</span>,
  table: block("table"),
  thead: block("thead"),
  tbody: block("tbody"),
  tr: block("tr"),
  th: block("th"),
  td: block("td"),
  div: block("records"),
  section: block("section"),
  a: ({ children, href }) => <span className="studio-chat-link">{children || href}</span>,
  img: ({ alt }) => <span>{alt ? `[${alt}]` : t("[图片]")}</span>,
};

export const ChatBody = memo(function ChatBody({ text }: { text: string }) {
  // 普通短句和无格式的长段落不必走 Markdown 解析。
  if (!/[\r\n*_~`[<>\\]|^\s*(?:#{1,6}|[-+]|\d+[.)])\s/.test(text)) return <span>{text}</span>;
  return (
    <span>
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkBreaks, studioBlocks]}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </span>
  );
});
