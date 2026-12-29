// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { actorAsset, prepareActors } from "./agent-room-scenery";
import bees from "./agent-loft/actors.webp";
import duskBees from "./agent-loft/actors-dusk.webp";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  vi.unstubAllGlobals();
});

function images() {
  const created: HTMLImageElement[] = [];
  vi.stubGlobal(
    "Image",
    class {
      constructor() {
        const image = document.createElement("img");
        created.push(image);
        return image;
      }
    },
  );
  return created;
}

it("点击时按当前光照预载图集，只能被房间取用一次", async () => {
  const created = images();
  document.documentElement.dataset.theme = "dark";
  const prepared = prepareActors();
  expect(created).toHaveLength(1);
  expect(created[0]!.src).toContain(duskBees);
  // 光照不匹配时不交付，由房间按新光照自行加载。
  expect(prepared(bees)).toBeUndefined();
  expect(await prepared(duskBees)).toBeUndefined();
});

it("预载成功后交给同光照的房间，第二次进入房间要重新加载", async () => {
  const created = images();
  const prepared = prepareActors();
  const pending = prepared(actorAsset(false));
  expect(pending).toBeInstanceOf(Promise);
  created[0]!.decode = vi.fn().mockResolvedValue(undefined);
  fireEventLoad(created[0]!);
  await expect(pending).resolves.toBe(created[0]);
  // 已消费，不再持有图集。
  expect(prepared(actorAsset(false))).toBeUndefined();
});

it("预载失败或解码失败时交付空，并记住损坏的缓存供下次重试换地址", async () => {
  const created = images();
  const prepared = prepareActors();
  const pending = prepared(actorAsset(false))!;
  created[0]!.onerror?.(new Event("error"));
  await expect(pending).resolves.toBeUndefined();
  const again = prepareActors();
  expect(new URL(created[1]!.src).searchParams.get("retry")).toBeTruthy();
  const decoded = again(actorAsset(false))!;
  created[1]!.decode = vi.fn().mockRejectedValue(new Error("truncated WebP"));
  fireEventLoad(created[1]!);
  await expect(decoded).resolves.toBeUndefined();
});

function fireEventLoad(image: HTMLImageElement) {
  image.onload?.(new Event("load"));
}
