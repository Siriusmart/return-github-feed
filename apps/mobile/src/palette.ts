// 与桌面端 styles/tokens.css 对齐。主操作使用黑白反色，金色仅标记待答和定位。
export const light = {
  bg: "#ffffff",
  sidebar: "#f9f9f9",
  elevated: "#ffffff",
  surface: "#f1f3f5",
  active: "rgba(0,0,0,0.08)",
  ink: "#20242b",
  muted: "#566273",
  text: "#0d0d0d",
  line: "#dce1e6",
  divider: "rgba(0,0,0,0.10)",
  strong: "rgba(0,0,0,0.15)",
  primary: "#0d0d0d",
  inverse: "#ffffff",
  selected: "#ffefc8",
  question: "#fffbf0",
  questionLine: "#e8d6ab",
  amber: "#8a4300",
  link: "#095cb8",
  green: "#10a37f",
  danger: "#b72d2a",
  bad: "rgba(217,58,53,0.10)",
  scrim: "rgba(0,0,0,0.32)",
};

export const dark: typeof light = {
  bg: "#212121",
  sidebar: "#181818",
  elevated: "#2f2f2f",
  surface: "#2a2a2a",
  active: "rgba(255,255,255,0.11)",
  ink: "#ececec",
  muted: "#b4b4b4",
  text: "#ececec",
  line: "rgba(255,255,255,0.12)",
  divider: "rgba(255,255,255,0.12)",
  strong: "rgba(255,255,255,0.20)",
  primary: "#ececec",
  inverse: "#0d0d0d",
  selected: "#44331c",
  question: "#2b251b",
  questionLine: "#695634",
  amber: "#ffcd71",
  link: "#86c5ff",
  green: "#3fcf8e",
  danger: "#ff958d",
  bad: "rgba(255,122,115,0.13)",
  scrim: "rgba(0,0,0,0.55)",
};

// 与桌面 avatar.tsx 一致，同一署名在不同设备上保留颜色。
export function avatarColor(name: string, night: boolean) {
  let hue = 0;
  for (const ch of name.toLocaleLowerCase()) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${hue}, ${night ? "55%, 58%" : "62%, 46%"})`;
}
