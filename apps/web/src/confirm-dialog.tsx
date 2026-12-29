/*
 * 统一的确认弹窗，替代浏览器原生的 window.confirm（灰框不跟主题、桌面端标题栏还显示网址）。
 *
 *   if (!(await confirmAction({ title: t("删除这条事项？"), message: t("删除后无法恢复。"),
 *     confirmLabel: t("删除"), danger: true }))) return;
 *
 * - 标题一句话说要做什么，message 一两行说后果；按钮写具体动作，不写「确定」。
 * - danger：确认按钮用危险色，打开时焦点落在「取消」上，免得顺手一按回车就执行了；
 *   其它确认焦点落在确认按钮上。
 * - Esc、点遮罩、点「取消」都算取消；Esc 在捕获阶段先接住，不会把外层的设置、邀请弹窗一起关掉。
 * - Tab 只在弹窗里转；关上后焦点回到打开前的按钮。读屏按 alertdialog 念标题和说明。
 * - 自己挂一个 React 根，调用方不用在页面里放任何东西；有打开着的原生 <dialog> 时放进最后打开的那个
 *   （顶层里它在最上面），免得被盖住。
 * - 和 ConfirmPopover 的分工：只影响眼前这一个控件、点错了也好改回来的，用就地气泡 ConfirmPopover；
 *   收不回、影响别人或整个房间的（删除、撤销、断开、中断任务），用这个弹窗。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { trapTab } from "./app-dialog";
import { Button } from "./button";
import { Radio } from "./checkbox";
import { Tooltip } from "./tooltip";
import { returnFocus } from "./focus-return";
import { t } from "./i18n";

export interface ConfirmOptions {
  /** 一句话：要做什么，读屏也念它 */
  title: string;
  /** 一两行后果说明；可以用 \n 换行 */
  message?: ReactNode;
  /** 写具体动作，比如「删除」「停下并改做」 */
  confirmLabel: string;
  cancelLabel?: string;
  /** 删除、撤销、断开这类收不回的操作 */
  danger?: boolean;
  /** 菜单项和确认按钮可能出现在同一个位置，别让打开弹窗的连点直接确认。 */
  openingClick?: Pick<MouseEvent, "clientX" | "clientY" | "timeStamp">;
  /** 确认期间原入口被移除或无法再聚焦时，回到所属面板。 */
  fallbackFocus?: HTMLElement | null | undefined;
  /** 只是说明、没有可取消的动作：只留确认那一个按钮（Esc、点遮罩照样关） */
  acknowledge?: boolean;
}

/** 打开着的确认弹窗，最后一个在最上面，只有它响应 Esc */
const stack: symbol[] = [];

type Choice<T extends string = string> = Pick<ConfirmOptions, "confirmLabel" | "danger"> & {
  value: T;
  label: string;
  description: string;
  disabled?: boolean;
};

function confirmHost() {
  return [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? document.body;
}

/** 范围选项随调用方的状态刷新，弹窗不重建，保留用户已选的范围和焦点。 */
export function ConfirmChoice<T extends string>({
  choices,
  onClose,
  ...options
}: Pick<ConfirmOptions, "title" | "message" | "openingClick"> & {
  choices: [Choice<T>, Choice<T>];
  onClose: (value?: T) => void;
}) {
  const [host] = useState(confirmHost);
  const [id] = useState(() => Symbol("choice"));
  useLayoutEffect(() => {
    stack.push(id);
    return () => {
      stack.splice(stack.indexOf(id), 1);
    };
  }, [id]);

  return createPortal(
    <ConfirmDialog
      {...options}
      choices={choices}
      confirmLabel={choices[0].confirmLabel}
      stackId={id}
      onConfirm={(index) => onClose(choices[index]?.value)}
      onCancel={() => onClose()}
    />,
    host,
  );
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  if (typeof document === "undefined") return Promise.resolve(false);
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const host = confirmHost();
  const container = document.createElement("div");
  host.append(container);
  const root = createRoot(container);
  const id = Symbol("confirm");
  stack.push(id);

  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: boolean) => {
      if (settled) return;
      settled = true;
      stack.splice(stack.indexOf(id), 1);
      // 先还焦点再通知调用方：调用方接着要把焦点挪到别处（比如打开新面板）时不会被抢回来
      if (previous?.isConnected) returnFocus(previous);
      // 禁用的按钮仍在 DOM 里，但 focus() 不生效。若焦点仍在即将卸载的确认框内，退回外层。
      if (
        options.fallbackFocus?.isConnected &&
        (document.activeElement === document.body || container.contains(document.activeElement))
      )
        returnFocus(options.fallbackFocus);
      resolve(result);
      // 不在自己的事件处理里同步卸载
      setTimeout(() => {
        root.unmount();
        container.remove();
      });
    };
    root.render(
      <ConfirmDialog
        {...options}
        stackId={id}
        onConfirm={() => settle(true)}
        onCancel={() => settle(false)}
      />,
    );
  });
}

function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  choices,
  openingClick,
  acknowledge = false,
  stackId,
  onConfirm,
  onCancel,
}: ConfirmOptions & {
  choices?: Choice[];
  stackId: symbol;
  onConfirm: (index: number) => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();
  const [selected, setSelected] = useState(0);
  const choice = choices?.[selected];
  const destructive = choice?.danger ?? danger;

  // 聚焦着的确认按钮变为禁用时，浏览器可能会把焦点丢到页面主体。
  useLayoutEffect(() => {
    if (
      choice?.disabled &&
      stack.at(-1) === stackId &&
      (document.activeElement === confirmRef.current || document.activeElement === document.body)
    ) {
      cancelRef.current?.focus({ preventScroll: true });
    }
  }, [choice?.disabled, stackId]);

  useEffect(() => {
    const initial = (choices || danger) && !acknowledge ? cancelRef : confirmRef;
    initial.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || stack.at(-1) !== stackId) return;
      // 点到标题、说明后，Tab 仍从打开时的安全位置开始，不穿透到下层弹窗。
      if (
        event.key === "Tab" &&
        (event.target === dialogRef.current || event.target === document.body)
      ) {
        event.preventDefault();
        event.stopPropagation();
        initial.current?.focus({ preventScroll: true });
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    // 捕获阶段：比外层弹窗挂在 window 上的 Esc 先收到
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // 只在打开时取一次焦点
  }, []);

  return (
    <div className="confirm-dialog-layer">
      <div className="confirm-dialog-scrim" aria-hidden="true" onClick={onCancel} />
      <div
        ref={dialogRef}
        className={`confirm-dialog${destructive ? " danger" : ""}${choices ? " with-choices" : ""}`}
        role="alertdialog"
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={titleId}
        {...(message ? { "aria-describedby": messageId } : {})}
        onClickCapture={(event) => {
          // 打开菜单项时的连点也可能落到范围选项上，不能顺带选中全局删除。
          if (
            openingClick &&
            event.detail > 0 &&
            !cancelRef.current?.contains(event.target as Node) &&
            event.timeStamp - openingClick.timeStamp < 400 &&
            Math.hypot(event.clientX - openingClick.clientX, event.clientY - openingClick.clientY) <
              12
          ) {
            event.preventDefault();
            event.stopPropagation();
            cancelRef.current?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Tab" && !event.defaultPrevented && !event.nativeEvent.isComposing)
            trapTab(event, dialogRef.current);
        }}
      >
        <h2 id={titleId}>{title}</h2>
        {choices ? (
          <div className="confirm-choices">
            {choices.map((option, i) => (
              <label key={option.value}>
                <Radio
                  name={titleId}
                  aria-label={option.label}
                  aria-describedby={messageId + i}
                  checked={i === selected}
                  tabIndex={i === selected ? 0 : -1}
                  onChange={() => setSelected(i)}
                />
                <span>
                  <strong>{option.label}</strong>
                  <small id={messageId + i} aria-live="polite">
                    {option.description}
                  </small>
                </span>
              </label>
            ))}
            {message ? <p id={messageId}>{message}</p> : null}
          </div>
        ) : message ? (
          <p id={messageId}>{message}</p>
        ) : null}
        <div className="dialog-actions">
          {!acknowledge && (
            <Button ref={cancelRef} onClick={onCancel}>
              {cancelLabel ?? t("取消")}
            </Button>
          )}
          <Tooltip content={choice?.disabled ? choice.description : undefined}>
            <Button
              ref={confirmRef}
              disabled={choice?.disabled}
              variant={destructive ? "danger" : "primary"}
              onClick={() => onConfirm(selected)}
            >
              {choice?.confirmLabel ?? confirmLabel}
            </Button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
