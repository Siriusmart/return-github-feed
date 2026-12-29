import { useState } from "react";
import type { QuestionAnswer, QuestionSpec, QuestionWithdrawal } from "@superhive/protocol";
import { t } from "./i18n";
import { Button } from "./button";
import { TextArea } from "./input";
import { storedSendShortcut } from "./app-storage";
import { effectiveSendShortcut } from "./touch-input";
import { Checkbox } from "./checkbox";
import { Pressable } from "./pressable";
import { Tooltip } from "./tooltip";

/** 提问的 Agent 收回了这条提问：一行说明，原因原样当纯文本显示 */
export function QuestionWithdrawnNote({ withdrawal }: { withdrawal: QuestionWithdrawal }) {
  return <p className="question-withdrawn">{t("已收回：{0}", { 0: withdrawal.reason })}</p>;
}

/**
 * Agent 提问的选项：单选点一下即提交，多选勾选后统一提交；最后一行固定是「其它」自由输入。
 * 只在提问仍在等回答时可操作；答完锁住并高亮所选。正文由服务端按题目生成，这里只交所选。
 */
export function QuestionOptions({
  spec,
  waiting,
  readOnly = false,
  pending,
  answer,
  withdrawn,
  allowOther = true,
  labelInHeader = false,
  onSubmit,
}: {
  /** 权限申请只能选「允许 / 拒绝」，不提供「其它」 */
  allowOther?: boolean;
  labelInHeader?: boolean;
  spec: QuestionSpec;
  /** 提问对应的调用仍在等人回答 */
  waiting: boolean;
  /** 只能看（别人的房间，本机界面）：选项照常显示，不能点选提交 */
  readOnly?: boolean;
  /** 已提交、等服务端确认 */
  pending: boolean;
  /** 已经点选提交的答案（用来高亮）；手打回答的没有 */
  answer?: QuestionAnswer;
  /** 提问的 Agent 收回了：选项锁住，说明换成「已收回：原因」 */
  withdrawn?: QuestionWithdrawal;
  onSubmit: (selected: string[], other?: string) => void;
}) {
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [otherOpen, setOtherOpen] = useState(false);
  const [other, setOther] = useState("");
  const editable = !readOnly && waiting && !pending && !answer && !withdrawn;
  const chosen = new Set(answer?.selected ?? []);
  const otherText = other.trim();

  const toggle = (key: string) => {
    const next = new Set(checked);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setChecked(next);
  };
  const submitMultiple = () => {
    const selected = spec.options.map((option) => option.key).filter((key) => checked.has(key));
    if (selected.length === 0 && !(otherOpen && otherText)) return;
    onSubmit(selected, otherOpen && otherText ? otherText : undefined);
  };

  const options = (
    <div
      className={`question-options ${spec.multiple ? "multiple" : "single"} ${editable ? "" : "locked"}`}
      role="group"
      aria-label={spec.multiple ? t("多选题") : t("单选题")}
      onClick={(event) => event.stopPropagation()}
    >
      {spec.multiple && <span className="question-options-mode">{t("可多选")}</span>}
      {spec.options.map((option) => {
        const picked = answer ? chosen.has(option.key) : checked.has(option.key);
        return spec.multiple ? (
          <label key={option.key} className={`question-option ${picked ? "picked" : ""}`}>
            <Checkbox checked={picked} disabled={!editable} onChange={() => toggle(option.key)} />
            <b>{option.key}</b>
            <span>{option.label}</span>
          </label>
        ) : (
          <Pressable
            key={option.key}
            className={`question-option ${picked ? "picked" : ""}`}
            disabled={!editable}
            aria-pressed={picked}
            onClick={() => onSubmit([option.key])}
          >
            <b>{option.key}</b>
            <span>{option.label}</span>
          </Pressable>
        );
      })}
      {answer?.other ? (
        <div className="question-option picked other">
          <b>{t("其它")}</b>
          <span>{answer.other}</span>
        </div>
      ) : (
        editable &&
        allowOther && (
          <div className={`question-option other ${otherOpen ? "open" : ""}`}>
            {spec.multiple ? (
              <label>
                <Checkbox checked={otherOpen} onChange={() => setOtherOpen((open) => !open)} />
                <span>{t("其它回答")}</span>
              </label>
            ) : (
              <Pressable
                className="question-other-toggle"
                aria-expanded={otherOpen}
                onClick={() => setOtherOpen((open) => !open)}
              >
                <span>{t("其它回答")}</span>
              </Pressable>
            )}
            {otherOpen && (
              <TextArea
                size="sm"
                className="question-other-input"
                rows={1}
                resize="none"
                value={other}
                placeholder={t("输入选项之外的回答…")}
                aria-label={t("其它回答")}
                autoFocus
                onChange={(event) => {
                  setOther(event.target.value);
                  // 跟着内容长高，最多到样式里的 max-height，再多就滚动（+2 是上下边框）
                  event.target.style.height = "auto";
                  event.target.style.height = `${event.target.scrollHeight + 2}px`;
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  // 和输入框的发送方式一致：⌘/Ctrl+Enter 总是提交，Shift+Enter 总是换行，
                  // 单独 Enter 按设置（默认发送；只用手指时总是换行）
                  const submit =
                    event.metaKey ||
                    event.ctrlKey ||
                    (!event.shiftKey && effectiveSendShortcut(storedSendShortcut()) === "enter");
                  if (!submit) return;
                  event.preventDefault();
                  if (spec.multiple) submitMultiple();
                  else if (otherText) onSubmit([], otherText);
                }}
              />
            )}
            {!spec.multiple && otherOpen && (
              <Button
                size="sm"
                variant="primary"
                className="question-submit"
                disabled={!otherText}
                onClick={() => onSubmit([], otherText)}
              >
                {t("提交")}
              </Button>
            )}
          </div>
        )
      )}
      {spec.multiple && editable && (
        <Button
          size="sm"
          variant="primary"
          className="question-submit"
          disabled={checked.size === 0 && !(otherOpen && otherText)}
          onClick={submitMultiple}
        >
          {t("提交回答")}
        </Button>
      )}
      {pending && <span className="question-options-note">{t("正在提交…")}</span>}
      {withdrawn && !answer && !pending && <QuestionWithdrawnNote withdrawal={withdrawn} />}
      {!labelInHeader && waiting && !withdrawn && !answer && !pending && (
        <span className="question-options-note">{t("等你回答")}</span>
      )}
      {!waiting && !withdrawn && !answer && !pending && (
        <span className="question-options-note">{t("已通过文字回答或已停止等待")}</span>
      )}
    </div>
  );
  return readOnly && waiting && !answer && !withdrawn ? (
    <Tooltip content={t("当前账号只能查看这个请求")}>{options}</Tooltip>
  ) : (
    options
  );
}
