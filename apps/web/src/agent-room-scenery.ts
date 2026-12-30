import bees from "./agent-loft/actors.webp";
import duskBees from "./agent-loft/actors-dusk.webp";

export const darkTheme = () => document.documentElement.dataset.theme === "dark";
export const actorAsset = (dark: boolean) => (dark ? duskBees : bees);

// HTTP 200 也可能缓存了无法解码的图片。只给失败的素材换地址，退出房间再进也沿用新地址。
const sceneryRequests = new Map<string, { retry: number }>();
export function loadSceneryImage(
  image: HTMLImageElement,
  asset: string,
  ready: () => void,
  fail: () => void,
) {
  const request = { retry: sceneryRequests.get(asset)?.retry ?? 0 };
  sceneryRequests.set(asset, request);
  const url = new URL(asset, document.baseURI);
  if (request.retry) url.searchParams.set("retry", String(request.retry));
  const failed = () => {
    image.onload = image.onerror = null;
    // 退出后仍要记住损坏的缓存，但旧请求不能覆盖同一素材的新结果。
    if (sceneryRequests.get(asset) === request) {
      request.retry = Math.max(request.retry + 1, Date.now());
    }
    fail();
  };
  image.onerror = failed;
  image.onload = async () => {
    image.onload = image.onerror = null;
    // 截断的 WebP 也可能触发 load，等整张图可以绘制再切换。
    try {
      if (image.decode) await image.decode();
    } catch {
      failed();
      return;
    }
    ready();
  };
  image.src = url.href;
}

/** 点击进入时预载的图集只能被房间取用一次；光照不匹配或已取过就返回空，由房间自行加载。 */
export type PreparedActors = (asset: string) => Promise<HTMLImageElement | undefined> | undefined;

// 点击后才与房间模块并行加载。只交给这次打开的房间，消费后不在会话里常驻整张图集。
export function prepareActors(): PreparedActors {
  const asset = actorAsset(darkTheme());
  let pending: Promise<HTMLImageElement | undefined> | undefined = new Promise((resolve) => {
    const image = new Image();
    loadSceneryImage(
      image,
      asset,
      () => resolve(image),
      () => resolve(undefined),
    );
  });
  return (requested) => {
    const first = pending;
    pending = undefined;
    return asset === requested ? first : undefined;
  };
}
