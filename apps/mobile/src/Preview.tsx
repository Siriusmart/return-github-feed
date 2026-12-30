import { useEffect, useState } from "react";
import { ActivityIndicator, Image, ScrollView, View, Platform } from "react-native";
import { VideoView, useVideoPlayer } from "expo-video";
import type { MobileArtifact, MobileRoom } from "@superhive/protocol/mobile";
import { download, type Download } from "./media";
import { Avatar, Button, Empty, Footer, Label, page, relative, row, grow, usePalette } from "./ui";
import { fileSize, type Actions } from "./screens";

function Video({ uri }: { uri: string }) {
  const player = useVideoPlayer({ uri });
  return (
    <VideoView
      player={player}
      nativeControls
      style={{ aspectRatio: 16 / 9, backgroundColor: "#000000" }}
    />
  );
}
export function Preview({
  file,
  actions,
  agent,
}: {
  file: MobileArtifact;
  actions: Actions;
  agent?: MobileRoom["agents"][number];
}) {
  const [result, setResult] = useState<Download>();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const p = usePalette();
  const client = actions.client;
  const inline = file.kind === "text" && file.size <= 512 * 1024;
  const [approved, setApproved] = useState(file.size <= 16 * 1024 * 1024);
  useEffect(() => {
    if (!approved) return;
    const controller = new AbortController();
    let closed = false;
    let loaded: Download | undefined;
    setError("");
    async function load() {
      try {
        const media = await download(client, file, controller.signal);
        if (closed) {
          media.release();
          return;
        }
        loaded = media;
        if (inline) {
          const content = await media.text();
          if (!closed) setText(content);
        }
        if (!closed) setResult(media);
      } catch {
        if (!closed) setError("无法读取文件，请检查连接或确认消息仍在。");
      }
    }
    void load();
    return () => {
      closed = true;
      controller.abort();
      loaded?.release();
    };
  }, [approved, client, file, inline, retry]);
  return (
    <>
      <ScrollView contentContainerStyle={page}>
        <View style={row}>
          <Avatar name={file.senderName} human={!agent} avatar={agent?.avatar} />
          <Label bold style={grow}>
            {file.senderName}
          </Label>
          <Label color={p.muted} size={13}>
            {relative(file.createdAt)}
          </Label>
        </View>
        <Label size={20} bold selectable>
          {file.name}
        </Label>
        <Label size={13} color={p.muted}>
          {fileSize(file.size)}
        </Label>
        {!approved ? (
          <Button quiet icon="download" label="加载文件" onPress={() => setApproved(true)} />
        ) : result ? (
          <>
            {file.kind === "image" ? (
              <Image
                source={{ uri: result.uri }}
                accessibilityLabel={file.name}
                resizeMode="contain"
                style={{
                  width: "100%",
                  aspectRatio: Math.max(0.56, (file.width ?? 1) / (file.height ?? 1)),
                  borderRadius: 16,
                  backgroundColor: p.surface,
                }}
              />
            ) : /^video\/(mp4|webm|quicktime)$/.test(file.mime) ? (
              <Video uri={result.uri} />
            ) : inline ? (
              <Label
                selectable
                style={{ padding: 14, backgroundColor: p.surface, borderRadius: 14 }}
              >
                {text}
              </Label>
            ) : (
              <Empty icon="file" title="使用其他应用打开" />
            )}
            <Button
              quiet
              icon="download"
              label={Platform.OS === "web" ? "下载文件" : "保存或分享"}
              onPress={() => void result.share().catch(() => setError("无法分享文件。"))}
            />
          </>
        ) : error ? (
          <Button quiet label="重试" onPress={() => setRetry((v) => v + 1)} />
        ) : (
          <ActivityIndicator color={p.ink} />
        )}
        {error && <Label color={p.danger}>{error}</Label>}
      </ScrollView>
      <Footer>
        <Button
          label="回到原消息"
          icon="chat"
          onPress={() =>
            actions.go({ type: "room", room: file.roomId, focus: file.messageId }, true)
          }
        />
      </Footer>
    </>
  );
}
