import { useRef, useState, useEffect } from "react";
import { View, Platform, ScrollView, Linking, BackHandler } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { describeError, login, pairing, type Session } from "./client";
import { Brand, Button, Field, Label, page, row, usePalette } from "./ui";

function Scan({ close, accept }: { close: () => void; accept: (value: string) => void }) {
  const [permission, request] = useCameraPermissions();
  const scanned = useRef(false);
  return (
    <>
      {permission?.granted ? (
        <View style={{ aspectRatio: 1, overflow: "hidden", borderRadius: 18 }}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (!scanned.current) {
                scanned.current = true;
                accept(data);
              }
            }}
          />
        </View>
      ) : (
        <Button
          label={permission?.canAskAgain === false ? "在系统设置中允许相机" : "允许相机扫码"}
          onPress={() =>
            permission?.canAskAgain === false ? void Linking.openSettings() : void request()
          }
        />
      )}
      <Button quiet label="取消扫码" onPress={close} />
    </>
  );
}
export function Pair({
  connect,
  notice,
}: {
  connect: (session: Session) => Promise<void>;
  notice: string;
}) {
  const p = usePalette();
  const [code, setCode] = useState("");
  const [mode, setMode] = useState<"home" | "scan" | "paste" | "confirm">("home");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const parsed = pairing(code);
  const reset = () => {
    setCode("");
    setMode("home");
    setError("");
  };
  useEffect(() => {
    if (Platform.OS !== "android" || mode === "home") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!busy) reset();
      return true;
    });
    return () => sub.remove();
  }, [mode, busy]);
  function accept(value: string) {
    if (!pairing(value)) {
      reset();
      setError("请使用「手机配对」生成的专用码。");
      return;
    }
    setCode(value);
    setMode("confirm");
    setError("");
  }
  async function submit() {
    if (!parsed || busy) return;
    setBusy(true);
    try {
      const device =
        Platform.OS === "ios"
          ? Platform.isPad
            ? "iPad"
            : "iPhone"
          : Platform.OS === "android"
            ? "Android"
            : "Web";
      const session = await login(code, device);
      await connect(session);
    } catch (e) {
      reset();
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ScrollView
      contentContainerStyle={[
        page,
        { flexGrow: 1, justifyContent: "center", paddingHorizontal: 26, gap: 18 },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <View style={row}>
        <Brand size={34} />
        <Label bold size={22}>
          SuperHive
        </Label>
      </View>
      <Label bold size={24}>
        {mode === "confirm" ? "确认连接" : "连接你的电脑"}
      </Label>
      {error || notice ? <Label color={p.danger}>{error || notice}</Label> : null}
      {mode === "confirm" ? (
        <>
          <Label bold size={19} color={p.ink}>
            {parsed?.origin}
          </Label>
          <Label color={p.muted}>请核对电脑上显示的地址。仅连接你信任的 SuperHive。</Label>
          <Button label="连接" busy={busy} onPress={submit} />
          <Button quiet label="取消" disabled={busy} onPress={reset} />
        </>
      ) : (
        <>
          <Label size={16} color={p.muted}>
            在电脑的「偏好设置 → 设备 → 手机配对」中选择房间，生成配对码。
          </Label>
          {mode === "scan" ? (
            <Scan close={reset} accept={accept} />
          ) : mode === "paste" ? (
            <>
              <Field
                accessibilityLabel="配对码"
                placeholder="粘贴配对码"
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                value={code}
                maxLength={400}
                onChangeText={setCode}
              />
              <Button label="核对地址" disabled={!code.trim()} onPress={() => accept(code)} />
              <Button quiet label="取消" onPress={reset} />
            </>
          ) : (
            <>
              <Button
                icon="scan"
                label="扫描配对码"
                onPress={() => {
                  setError("");
                  setMode("scan");
                }}
              />
              <Button
                quiet
                label="粘贴配对码"
                onPress={() => {
                  setError("");
                  setMode("paste");
                }}
              />
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}
