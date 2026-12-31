// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { ControlRow } from "./control-row";
import { Select, type SelectOption } from "./select";

afterEach(cleanup);

const options: SelectOption[] = [
  { value: "", label: "不设置" },
  { value: "alpha", label: "alpha", group: "Agent" },
  { value: "beta", label: "beta", group: "Agent", disabled: true },
  { value: "bravo", label: "bravo", group: "Agent", description: "说明文字" },
  { value: "charlie", label: "charlie", group: "Agent" },
];

function Harness({ onChange = () => undefined }: { onChange?: (value: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <>
      <label>
        <span>主 Agent</span>
        <Select
          value={value}
          options={options}
          onChange={(next) => {
            setValue(next);
            onChange(next);
          }}
        />
      </label>
      <button type="button">后面的按钮</button>
    </>
  );
}

const trigger = () => screen.getByRole("combobox", { name: /主 Agent/ });
const activeLabel = () => {
  const id = trigger().getAttribute("aria-activedescendant");
  return id ? document.getElementById(id)?.textContent : undefined;
};

describe("Select", () => {
  it("读屏能读出名称和当前值；点开后列出选项、分组、当前项打勾", () => {
    render(<Harness />);
    expect(trigger().textContent).toContain("不设置");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("listbox");
    expect(screen.getAllByRole("option")).toHaveLength(5);
    expect(list.textContent).toContain("Agent");
    expect(list.textContent).toContain("说明文字");
    expect(screen.getByRole("option", { name: "不设置" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("option", { name: /bravo/ }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger().textContent).toContain("bravo");
    expect(document.activeElement).toBe(trigger());
  });

  it("键盘：↓ 打开、↑↓ 跳过禁用项、Home/End、Enter 选中、首字母跳转", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(activeLabel()).toBe("不设置");
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    // beta 是禁用的，直接跳到 bravo
    expect(activeLabel()).toContain("bravo");
    fireEvent.keyDown(trigger(), { key: "End" });
    expect(activeLabel()).toBe("charlie");
    fireEvent.keyDown(trigger(), { key: "Home" });
    expect(activeLabel()).toBe("不设置");
    fireEvent.keyDown(trigger(), { key: "c" });
    expect(activeLabel()).toBe("charlie");
    fireEvent.keyDown(trigger(), { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith("charlie");
    expect(screen.queryByRole("listbox")).toBeNull();
    // 关着的时候打字直接改值，和原生 select 一样
    fireEvent.keyDown(trigger(), { key: "a" });
    expect(onChange).toHaveBeenLastCalledWith("alpha");
  });

  it("Esc 关闭不改值、焦点留在触发框；点禁用项没反应；Tab 关闭", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: " " });
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    const windowEsc = vi.fn();
    window.addEventListener("keydown", windowEsc);
    fireEvent.keyDown(trigger(), { key: "Escape" });
    window.removeEventListener("keydown", windowEsc);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger());
    // Esc 只收起下拉，不会冒泡到外面去关掉整个弹窗
    expect(windowEsc).not.toHaveBeenCalled();

    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("option", { name: "beta" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(trigger(), { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("当前值不在选项里（老配置、手改过的）：触发框照原样显示、字标淡，不当成没选", () => {
    render(
      <Select
        aria-label="服务商"
        value="my-gateway"
        options={options}
        placeholder="（选一个）"
        onChange={() => undefined}
      />,
    );
    const button = screen.getByRole("combobox", { name: "服务商" });
    expect(button.textContent).toContain("my-gateway");
    expect(button.textContent).not.toContain("（选一个）");
    expect(button.querySelector(".select-value")!.className).toBe("select-value missing");
    // 列表里没有哪一项打勾
    fireEvent.click(button);
    expect(
      screen.getAllByRole("option").map((option) => option.getAttribute("aria-selected")),
    ).not.toContain("true");
    cleanup();
    // 列表里有的值、空值（占位）都不标淡
    render(
      <Select aria-label="主 Agent" value="alpha" options={options} onChange={() => undefined} />,
    );
    expect(document.querySelector(".select-value")!.className).toBe("select-value");
    cleanup();
    render(
      <Select
        aria-label="主 Agent"
        value=""
        options={options.slice(1)}
        placeholder="（选一个）"
        onChange={() => undefined}
      />,
    );
    expect(document.querySelector(".select-value")!.className).toBe("select-value placeholder");
  });

  it("禁用时打不开", () => {
    render(
      <Select
        aria-label="运行时"
        value="a"
        options={[{ value: "a", label: "A" }]}
        onChange={() => undefined}
        disabled
      />,
    );
    const button = screen.getByRole("combobox", { name: "运行时" });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("Select：尺寸、关闭方式", () => {
  const few: SelectOption[] = [
    { value: "a", label: "A" },
    { value: "b", label: "B" },
  ];

  it("默认是 32px 的 md 方框，size 和 ControlRow 都能改", () => {
    render(
      <>
        <Select aria-label="默认" value="a" options={few} onChange={() => undefined} />
        <Select aria-label="大" size="lg" value="a" options={few} onChange={() => undefined} />
        <ControlRow size="sm">
          <Select aria-label="一行里" value="a" options={few} onChange={() => undefined} />
          <Button>刷新</Button>
        </ControlRow>
      </>,
    );
    const md = screen.getByRole("combobox", { name: "默认" });
    expect(md.className.split(" ")).toEqual(expect.arrayContaining(["control", "select-trigger"]));
    expect(md.className).not.toMatch(/control-(sm|lg)/);
    expect(screen.getByRole("combobox", { name: "大" }).className).toContain("control-lg");
    expect(screen.getByRole("combobox", { name: "一行里" }).className).toContain("control-sm");
    // 同一行的按钮跟着一起变小
    expect(screen.getByRole("button", { name: "刷新" }).className).toContain("btn-sm");
  });

  it("再点一次触发框、点外面、选中当前项都能关上；除了点外面，焦点回到触发框", () => {
    render(<Select aria-label="运行时" value="a" options={few} onChange={() => undefined} />);
    const button = screen.getByRole("combobox", { name: "运行时" });
    fireEvent.click(button);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.click(button);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(button);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(button);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(screen.getByRole("option", { name: "A" }));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("面板里的点击和按键不冒到外面（外面的弹窗、卡片不跟着动）", () => {
    const outerClick = vi.fn();
    const outerKey = vi.fn();
    render(
      <div onClick={outerClick} onKeyDown={outerKey}>
        <Select aria-label="运行时" value="a" options={few} onChange={() => undefined} />
      </div>,
    );
    const button = screen.getByRole("combobox", { name: "运行时" });
    fireEvent.keyDown(button, { key: "ArrowDown" });
    fireEvent.keyDown(button, { key: "ArrowDown" });
    expect(outerKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("option", { name: "B" }));
    expect(outerClick).not.toHaveBeenCalled();
  });
});

describe("Select：过滤框", () => {
  const providers: SelectOption[] = [
    "Anthropic",
    "OpenAI",
    "DeepSeek",
    "Moonshot",
    "智谱",
    "阿里云百炼",
    "OpenRouter",
    "Groq",
    "Mistral",
  ].map((label) => ({ value: label.toLowerCase(), label }));

  function Providers({
    allowCustom = false,
    onChange = () => undefined,
  }: {
    allowCustom?: boolean;
    onChange?: (value: string) => void;
  }) {
    const [value, setValue] = useState("deepseek");
    return (
      <Select
        aria-label="服务商"
        value={value}
        options={providers}
        allowCustom={allowCustom}
        filterLabel="过滤服务商"
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
      />
    );
  }

  it("超过 8 项自动带过滤框，焦点进框里；8 项以内没有", () => {
    render(<Providers />);
    fireEvent.click(screen.getByRole("combobox", { name: "服务商" }));
    const filter = screen.getByRole("combobox", { name: "过滤服务商" });
    expect(document.activeElement).toBe(filter);
    expect(filter.getAttribute("placeholder")).toBe("过滤 9 项");
    expect(screen.getAllByRole("option")).toHaveLength(9);
    cleanup();
    render(
      <Select
        aria-label="八项"
        value="a"
        options={providers.slice(0, 8)}
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "八项" }));
    expect(screen.queryByRole("combobox", { name: "过滤" })).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(8);
  });

  it("按名字或值过滤、不分大小写，↑↓ 和 Enter 选中，焦点回到触发框", () => {
    const onChange = vi.fn();
    render(<Providers onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: "服务商" }));
    const filter = screen.getByRole("combobox", { name: "过滤服务商" });
    fireEvent.change(filter, { target: { value: "OPEN" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "OpenAI",
      "OpenRouter",
    ]);
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("openrouter");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "服务商" }));
  });

  it("不能自定义的过滤不到时写「没有匹配的」，回车不改值", () => {
    const onChange = vi.fn();
    render(<Providers onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: "服务商" }));
    const filter = screen.getByRole("combobox", { name: "过滤服务商" });
    fireEvent.change(filter, { target: { value: "my-gateway" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByRole("listbox").textContent).toBe("没有匹配的");
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("allowCustom：过滤不到时最后一项是「使用『xxx』」，选了触发框上显示这个值", () => {
    const onChange = vi.fn();
    render(<Providers allowCustom onChange={onChange} />);
    const button = screen.getByRole("combobox", { name: "服务商" });
    fireEvent.click(button);
    const filter = screen.getByRole("combobox", { name: "过滤服务商" });
    fireEvent.change(filter, { target: { value: "my-gateway" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "使用「my-gateway」",
    ]);
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("my-gateway");
    expect(button.textContent).toContain("my-gateway");
  });

  it("Esc 只收起下拉，不冒到外面；Tab 收起回到触发框；关着时打字直接进过滤框", () => {
    render(<Providers />);
    const button = screen.getByRole("combobox", { name: "服务商" });
    fireEvent.click(button);
    const windowEsc = vi.fn();
    window.addEventListener("keydown", windowEsc);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "过滤服务商" }), { key: "Escape" });
    window.removeEventListener("keydown", windowEsc);
    expect(windowEsc).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "过滤服务商" }), { key: "Tab" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: "g" });
    expect((screen.getByRole("combobox", { name: "过滤服务商" }) as HTMLInputElement).value).toBe(
      "g",
    );
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Groq"]);
  });

  it("allowCustom 手填的值不在选项里也是正常值，不标淡", () => {
    render(
      <Select
        aria-label="服务商"
        value="my-gateway"
        options={providers}
        allowCustom
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("combobox", { name: "服务商" }).textContent).toContain("my-gateway");
    expect(document.querySelector(".select-value")!.className).toBe("select-value");
  });

  it("输入法组字时按键只打开过滤框，不把拼音的第一个字母预填进去", () => {
    render(<Providers />);
    const button = screen.getByRole("combobox", { name: "服务商" });
    // Windows / Safari 组字时的按键：key 是 Process、keyCode 是 229
    fireEvent.keyDown(button, { key: "Process", keyCode: 229 });
    let filter = screen.getByRole("combobox", { name: "过滤服务商" }) as HTMLInputElement;
    expect(filter.value).toBe("");
    expect(document.activeElement).toBe(filter);
    expect(screen.getAllByRole("option")).toHaveLength(9);
    fireEvent.keyDown(filter, { key: "Escape" });
    // isComposing 的按键哪怕 key 是字母也不预填
    fireEvent.keyDown(button, { key: "z", isComposing: true });
    filter = screen.getByRole("combobox", { name: "过滤服务商" }) as HTMLInputElement;
    expect(filter.value).toBe("");
    expect(screen.getAllByRole("option")).toHaveLength(9);
  });

  it("输入法组字时在没有过滤框的下拉上按键：不打开、不按首字母跳", () => {
    const onChange = vi.fn();
    render(
      <Select
        aria-label="八项"
        value="anthropic"
        options={providers.slice(0, 8)}
        onChange={onChange}
      />,
    );
    const button = screen.getByRole("combobox", { name: "八项" });
    fireEvent.keyDown(button, { key: "o", isComposing: true });
    fireEvent.keyDown(button, { key: "Process", keyCode: 229 });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    // 不在组字：首字母跳到 OpenAI
    fireEvent.keyDown(button, { key: "o" });
    expect(onChange).toHaveBeenCalledWith("openai");
  });
});

describe("Select：筛选条胶囊", () => {
  it("读屏名称带上当前值；选了值换成强调色；加载中写「加载中…」", () => {
    const onOpen = vi.fn();
    const { rerender } = render(
      <Select
        appearance="chip"
        aria-label="成员"
        value=""
        options={[{ value: "", label: "全部成员" }]}
        onChange={() => undefined}
        loading
        onOpen={onOpen}
      />,
    );
    const chip = screen.getByRole("combobox", { name: "成员：全部成员" });
    expect(chip.className).toContain("filter-picker");
    expect(chip.className).not.toContain("control");
    fireEvent.click(chip);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("listbox").textContent).toContain("加载中…");
    rerender(
      <Select
        appearance="chip"
        aria-label="成员"
        value="rd"
        options={[
          { value: "", label: "全部成员" },
          { value: "rd", label: "rd", tag: "当前" },
        ]}
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("combobox", { name: "成员：rd" }).className).toContain("active");
  });
});

describe("Select：悬停不触发滚动、键盘导航准确滚入可见区", () => {
  const models: SelectOption[] = Array.from({ length: 10 }, (_, index) => ({
    value: `model-${index}`,
    label: `Model ${index}`,
    description: `desc-${index}`,
  }));

  function mockListGeometry(
    list: HTMLElement,
    options: HTMLElement[],
    {
      listTop = 100,
      clientHeight = 140,
      rowHeight = 40,
      filterOffset = 0,
    }: { listTop?: number; clientHeight?: number; rowHeight?: number; filterOffset?: number } = {},
  ) {
    Object.defineProperties(list, {
      clientHeight: { value: clientHeight, configurable: true },
      clientTop: { value: 0, configurable: true },
      offsetTop: { value: filterOffset, configurable: true },
    });
    list.getBoundingClientRect = () =>
      ({
        top: listTop,
        bottom: listTop + clientHeight,
        left: 0,
        right: 300,
        width: 300,
        height: clientHeight,
        x: 0,
        y: listTop,
        toJSON: () => ({}),
      }) as DOMRect;
    options.forEach((option, index) => {
      Object.defineProperties(option, {
        offsetTop: { value: filterOffset + index * rowHeight, configurable: true },
        offsetHeight: { value: rowHeight, configurable: true },
      });
      option.getBoundingClientRect = () => {
        const top = listTop + index * rowHeight - list.scrollTop;
        return {
          top,
          bottom: top + rowHeight,
          left: 0,
          right: 300,
          width: 300,
          height: rowHeight,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      };
    });
  }

  function moveMouse(target: Element, movementY: number, clientX = 120, clientY = 220) {
    const event = new MouseEvent("mousemove", { bubbles: true, clientX, clientY });
    Object.defineProperties(event, {
      movementX: { value: 0 },
      movementY: { value: movementY },
    });
    fireEvent(target, event);
  }

  it("带过滤框的下拉：鼠标移到底部半露或可见选项只改高亮不滚动；键盘导航按列表自身坐标准确滚动", () => {
    render(
      <Select
        aria-label="模型"
        value="model-0"
        options={models}
        filter
        filterLabel="过滤模型"
        onChange={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    const list = screen.getByRole("listbox");
    const items = screen.getAllByRole("option");
    // 顶部有 40px 过滤框，列表可视高 140px，每项 40px：第 4 项（下标 3）位于 120..160，底部半露
    mockListGeometry(list, items, {
      listTop: 140,
      clientHeight: 140,
      rowHeight: 40,
      filterOffset: 40,
    });
    list.scrollTop = 0;

    // 鼠标移到完全可见的第 3 项（下标 2）和底部半露的第 4 项（下标 3）：只改高亮，scrollTop 不动
    moveMouse(items[2]!, 6, 120, 240);
    expect(items[2]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);

    moveMouse(items[3]!, 6, 120, 270);
    expect(items[3]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);

    // 键盘按 ↓ 到下标 4（160..200）：scrollTop 滚到 200 - 140 = 60（不多算 40px 过滤框高度）
    const filterInput = screen.getByRole("combobox", { name: "过滤模型" });
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    expect(items[4]!.className).toContain("active");
    expect(list.scrollTop).toBe(60);

    // 滚动后静止鼠标补发的 mousemove（坐标和位移都为 0）不抢走键盘高亮
    moveMouse(items[2]!, 0, 120, 270);
    expect(items[4]!.className).toContain("active");

    // 键盘一路按 ↑ 回到下标 0：scrollTop 回到 0（不卡在 40px）
    for (let step = 0; step < 4; step += 1) fireEvent.keyDown(filterInput, { key: "ArrowUp" });
    expect(items[0]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);
  });

  it("普通无过滤框下拉：鼠标移到底部半露项不触发滚动，键盘 End/Home 正常滚动", () => {
    render(
      <Select
        aria-label="选项"
        value="model-0"
        options={models.slice(0, 6)}
        onChange={() => undefined}
      />,
    );
    const button = screen.getByRole("combobox", { name: "选项" });
    fireEvent.click(button);
    const list = screen.getByRole("listbox");
    const items = screen.getAllByRole("option");
    mockListGeometry(list, items, { listTop: 100, clientHeight: 140, rowHeight: 40 });
    list.scrollTop = 0;

    // 悬停底部半露项（下标 3）：只改高亮，不滚动
    moveMouse(items[3]!, 5, 100, 230);
    expect(items[3]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);

    // 键盘 End：滚到底部；Home：滚回顶部
    fireEvent.keyDown(button, { key: "End" });
    expect(items[5]!.className).toContain("active");
    expect(list.scrollTop).toBe(100);
    fireEvent.keyDown(button, { key: "Home" });
    expect(items[0]!.className).toContain("active");
    expect(list.scrollTop).toBe(0);
  });
});
