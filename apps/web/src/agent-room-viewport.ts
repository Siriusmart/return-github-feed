// 实际显示的物理像素已包括系统缩放。按档位留出采样余量，捏合跨档才重建画布，不逐像素重画。
// 167 正好是工位图格的一半，仍走身体、头盔和手的分层；密集大厅全景沿用 160 的远景，放大后补清晰度。
export function deskSize(pixels: number, small: boolean, native: number) {
  if (!(pixels > 0)) return small ? 160 : native;
  if (pixels <= 132) return small ? 160 : 167;
  if (pixels <= 180) return 224;
  return native;
}

// 整个房间共用一组观察器。只在可见性和尺寸变化时测布局，动画循环内不读 getBoundingClientRect。
type StationView = (visible: boolean, width: number) => void;
export function createArtObserver() {
  const views = new Map<Element, StationView>();
  let visibility: IntersectionObserver | undefined;
  let size: ResizeObserver | undefined;
  return (canvas: HTMLCanvasElement, show: StationView) => {
    views.set(canvas, show);
    if (typeof ResizeObserver !== "undefined") {
      size ??= new ResizeObserver((entries) => {
        for (const entry of entries) views.get(entry.target)?.(true, entry.contentRect.width);
      });
    }
    if (typeof IntersectionObserver !== "undefined") {
      visibility ??= new IntersectionObserver(
        (entries) => {
          for (const { target, isIntersecting, boundingClientRect } of entries) {
            const update = views.get(target);
            if (!update) continue;
            // 滚出视口的工位不再跟踪尺寸，回来时由这里补一次宽度。
            if (isIntersecting) size?.observe(target);
            else size?.unobserve(target);
            update(isIntersecting, boundingClientRect.width);
          }
        },
        { root: canvas.closest(".office-floor") },
      );
      visibility.observe(canvas);
    } else {
      show(true, canvas.getBoundingClientRect().width);
      size?.observe(canvas);
    }
    return () => {
      views.delete(canvas);
      visibility?.unobserve(canvas);
      size?.unobserve(canvas);
      if (!views.size) {
        visibility?.disconnect();
        size?.disconnect();
      }
    };
  };
}
