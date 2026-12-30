import { useId, useState, type ReactNode } from "react";
import {
  View,
  Text,
  Pressable,
  Platform,
  TextInput,
  useColorScheme,
  ActivityIndicator,
  type StyleProp,
  type ViewStyle,
  type TextStyle,
  type TextInputProps,
} from "react-native";
import Svg, { Circle, Path, SvgXml } from "react-native-svg";
import type { AgentAvatar } from "@superhive/protocol";
import { avatarColor, light, dark } from "./palette";
import logos from "./provider-logos.json";

export function usePalette() {
  return useColorScheme() === "dark" ? dark : light;
}

export const row: ViewStyle = { flexDirection: "row", alignItems: "center", gap: 10 };
export const grow: ViewStyle = { flex: 1, minWidth: 0 };
export const page: ViewStyle = { paddingHorizontal: 16, paddingVertical: 16, gap: 14 };
const lines = {
  inbox: "M3 13 6 5h12l3 8v6H3z M3 13h5l2 3h4l2-3h5",
  chat: "M4 4h16v13H9l-5 4z M8 9h8 M8 13h5",
  folder: "M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v11H3Z M3 10h18",
  user: "M5 21a7 7 0 0 1 14 0 M8 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0",
  back: "m15 5-7 7 7 7",
  next: "m9 5 7 7-7 7",
  check: "m4 12 5 5L20 6",
  close: "m6 6 12 12M6 18 18 6",
  send: "M12 20V4 M5 11l7-7 7 7",
  attach:
    "m20 11-8.5 8.5a6 6 0 0 1-8.5-8.5L12 2a4 4 0 0 1 5.66 5.66L8.6 16.7a2 2 0 0 1-2.83-2.83L14 5.6",
  refresh: "M20 11a8 8 0 1 0-2 6 M20 4v7h-7",
  scan: "M8 3H3v5 M16 3h5v5 M3 16v5h5 M16 21h5v-5 M3 12h18",
  image: "M3 4h18v16H3z M3 17l6-6 4 4 3-3 5 5 M15 8h.1",
  file: "M6 3h8l5 5v13H6z M14 3v6h5 M9 13h7 M9 17h5",
  download: "M12 3v12 M7 10l5 5 5-5 M4 15v5h16v-5",
  search: "M10 3a7 7 0 1 0 0 14 7 7 0 1 0 0-14 M15 15l6 6",
  plus: "M12 4v16 M4 12h16",
  stop: "M5 5h14v14H5z",
  terminal: "M5 6l5 6-5 6 M12 18h7",
  play: "M7 4l12 8-12 8z",
};
export type Glyph = keyof typeof lines;
export function Icon({ name, size = 22, color }: { name: Glyph; size?: number; color?: string }) {
  const p = usePalette();
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d={lines[name]}
        stroke={color ?? p.ink}
        strokeWidth={1.7}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}
export function Label({
  children,
  size = 15,
  bold,
  color,
  style,
  lines,
  selectable,
}: {
  children: ReactNode;
  size?: number;
  bold?: boolean;
  color?: string;
  style?: StyleProp<TextStyle>;
  lines?: number;
  selectable?: boolean;
}) {
  const p = usePalette();
  return (
    <Text
      numberOfLines={lines}
      selectable={selectable}
      style={[
        {
          fontSize: size,
          lineHeight: Math.ceil(size * 1.45),
          fontWeight: bold ? "600" : "400",
          color: color ?? p.ink,
          flexShrink: 1,
        },
        style,
      ]}
    >
      {children}
    </Text>
  );
}
// 与可能省略的房间名分开布局。完整编号可以换行，确认操作时也不能隐藏末尾。
export function RoomId({ id }: { id?: string }) {
  const p = usePalette();
  return id ? (
    <Label color={p.muted} size={13} style={{ flexShrink: 0, maxWidth: "100%" }}>
      {id}
    </Label>
  ) : null;
}
type TapProps = {
  label: string;
  children: ReactNode;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  disabled?: boolean;
  selected?: boolean;
};
export function Tap({ label, children, onPress, style, disabled, selected }: TapProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      aria-pressed={Platform.OS === "web" ? selected : undefined}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        { minHeight: 44, justifyContent: "center" },
        style,
        { opacity: disabled ? 0.45 : pressed ? 0.63 : 1 },
      ]}
    >
      {children}
    </Pressable>
  );
}
export function Button({
  label,
  icon,
  onPress,
  disabled,
  busy,
  quiet,
  danger,
  compact,
}: {
  label: string;
  icon?: Glyph;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  quiet?: boolean;
  danger?: boolean;
  compact?: boolean;
}) {
  const p = usePalette(),
    color = danger ? p.danger : quiet ? p.text : p.inverse;
  return (
    <Tap
      label={label}
      onPress={onPress}
      disabled={disabled || busy}
      style={[
        row,
        {
          backgroundColor: danger ? p.bad : quiet ? p.bg : p.primary,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: quiet ? p.strong : "transparent",
          paddingVertical: compact ? 8 : 10,
          paddingHorizontal: 16,
          minHeight: compact ? 44 : 48,
        },
      ]}
    >
      {busy ? (
        <ActivityIndicator color={color} />
      ) : icon ? (
        <Icon name={icon} color={color} size={19} />
      ) : null}
      <Label bold size={compact ? 14 : 15} color={color}>
        {label}
      </Label>
    </Tap>
  );
}
export function Tool({
  name,
  label,
  onPress,
  disabled,
  color,
}: {
  name: Glyph;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  color?: string;
}) {
  return (
    <Tap
      onPress={onPress}
      label={label}
      disabled={disabled}
      style={{ width: 44, alignItems: "center" }}
    >
      <Icon name={name} color={color} />
    </Tap>
  );
}
export function Field({ inline, ...props }: TextInputProps & { inline?: boolean }) {
  const p = usePalette(),
    [focused, setFocused] = useState(false);
  return (
    <TextInput
      placeholderTextColor={p.muted}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      {...props}
      style={[
        {
          minHeight: 46,
          maxHeight: 138,
          fontSize: 16,
          lineHeight: 23,
          color: p.ink,
          paddingHorizontal: 13,
          paddingVertical: 11,
          backgroundColor: inline ? "transparent" : p.bg,
          borderRadius: 8,
          borderColor: focused ? p.muted : p.line,
          borderWidth: inline ? 0 : 1,
        },
        props.style,
      ]}
    />
  );
}
// 桌面侧栏的 HiveLogo，跟随主题，不使用带底色的安装图标。
export function Brand({ size = 24 }: { size?: number }) {
  const p = usePalette();
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      stroke={p.text}
      strokeWidth={2.4}
      strokeLinejoin="round"
    >
      <Path d="m24 3 18 10.5v21L24 45 6 34.5v-21L24 3Z" />
      <Path d="m24 12 10 6v12l-10 6-10-6V18l10-6Z" opacity={0.45} />
      <Circle cx={24} cy={24} r={2.75} fill={p.text} stroke="none" />
    </Svg>
  );
}

export function Avatar({
  name,
  human,
  avatar,
}: {
  name: string;
  human?: boolean;
  avatar?: AgentAvatar;
}) {
  const p = usePalette();
  // 同一图标会在消息流中重复出现，渐变和剪裁路径只能引用自己这份定义。
  const prefix = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <View
      style={{
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: human ? avatarColor(name, p === dark) : p.bg,
        borderWidth: human ? 0 : 1,
        borderColor: p.divider,
      }}
    >
      {human ? (
        <Label color="#fff" size={13} bold>
          {Array.from(name)[0]?.toUpperCase()}
        </Label>
      ) : avatar && Object.hasOwn(logos, avatar) ? (
        <SvgXml
          xml={logos[avatar].replace(/(id="|url\(#)/g, "$1" + prefix)}
          color={p.ink}
          width={avatar === "mimo" ? 24 : 19}
          height={19}
        />
      ) : (
        <Label color={p.ink} size={11} bold>
          AI
        </Label>
      )}
    </View>
  );
}

export function Badge({
  text,
  tone = "muted",
}: {
  text: string;
  tone?: "running" | "warn" | "bad" | "done" | "muted";
}) {
  const p = usePalette();
  const color =
    tone === "warn" ? p.amber : tone === "bad" ? p.danger : tone === "running" ? p.link : p.muted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "center" }}>
      {(tone === "done" || tone === "running") && (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: tone === "done" ? p.green : p.link,
          }}
        />
      )}
      <Label
        bold={tone === "warn"}
        size={12}
        color={color}
        style={
          tone === "warn" && {
            backgroundColor: p.selected,
            paddingHorizontal: 7,
            paddingVertical: 1,
            borderRadius: 10,
            overflow: "hidden",
          }
        }
      >
        {text}
      </Label>
    </View>
  );
}

export function questionStyle(p: ReturnType<typeof usePalette>): ViewStyle {
  return {
    backgroundColor: p.question,
    borderWidth: 1,
    borderColor: p.questionLine,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  };
}
export function Empty({ icon, title, hint }: { icon: Glyph; title: string; hint?: string }) {
  const p = usePalette();
  return (
    <View style={{ padding: 26, gap: 8, alignItems: "center" }}>
      <Icon name={icon} size={32} color={p.muted} />
      <Label bold size={17}>
        {title}
      </Label>
      {hint ? (
        <Label color={p.muted} style={{ textAlign: "center" }}>
          {hint}
        </Label>
      ) : null}
    </View>
  );
}
export function Footer({ children }: { children: ReactNode }) {
  const p = usePalette();
  return (
    <View
      style={{
        paddingHorizontal: 18,
        paddingVertical: 12,
        borderTopWidth: 1,
        borderColor: p.divider,
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}
export function relative(iso: string) {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (!mins) return "刚刚";
  if (mins < 60) return mins + " 分钟前";
  if (mins < 1440) return Math.floor(mins / 60) + " 小时前";
  const date = new Date(iso);
  return date.getMonth() + 1 + " 月 " + date.getDate() + " 日";
}
