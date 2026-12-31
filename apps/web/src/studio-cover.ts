/**
 * 停靠时房间不随输入栏动，长稿只会向上盖住一部分。键盘选中的入口真被盖住了才收成一行，
 * 点别处都保持原样，免得按下到松开之间按钮挪走。回到输入框再展开，见 composer.tsx。
 */
export function uncoverEntry(main: Element | null | undefined) {
  const entry = document.activeElement;
  const panel = main?.querySelector(".office-dock > .studio-chat");
  if (!panel || !entry?.matches(".office-floor :focus-visible")) return;
  const [over, spot] = [panel.getBoundingClientRect(), entry.getBoundingClientRect()];
  // 底部短线画在入口下缘外面，多留 4px。
  if (spot.left < over.right && spot.bottom + 4 > over.top)
    main!.querySelector(".composer[data-studio]")?.toggleAttribute("data-floor-focus", true);
}
