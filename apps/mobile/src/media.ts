import { File, Paths } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import * as Sharing from "expo-sharing";
import type { MobileArtifact } from "@superhive/protocol/mobile";
import type { Client } from "./client";

export type Download = {
  uri: string;
  text: () => Promise<string>;
  release: () => void;
  share: () => Promise<void>;
};
export async function download(
  client: Client,
  item: MobileArtifact,
  signal: AbortSignal,
): Promise<Download> {
  const { url, headers } = client.file(item.id);
  const ext = /\.[a-zA-Z0-9]{1,10}$/.exec(item.name)?.[0] ?? "";
  const target = new File(Paths.cache, randomUUID() + ext);
  const release = () => {
    if (target.exists) target.delete();
  };
  try {
    await File.downloadFileAsync(url, target, { headers, signal });
    if (target.size !== item.size) throw new Error("Partial download");
    return {
      uri: target.uri,
      text: () => target.text(),
      release,
      share: async () => {
        if (!(await Sharing.isAvailableAsync())) throw Error("Sharing unavailable");
        await Sharing.shareAsync(target.uri, { mimeType: item.mime, dialogTitle: item.name });
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}
