import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

// 网页的组件规范（docs/development.md「组件规范」）：原生控件、手写按钮、原生悬停提示、折叠块一律换成统一组件。
// 同一个文件只认最后一份 no-restricted-syntax（后面的配置会整个盖掉前面的），所以先列好各组再按文件拼
const NATIVE_FORM_CONTROLS = [
  {
    selector: 'JSXOpeningElement[name.name="select"]',
    message:
      "不要写原生 <select>：用 select.tsx 的 <Select>（超过 8 项自动带过滤框，能自定义值的加 allowCustom）。规范见 docs/development.md「组件规范」。",
  },
  {
    selector: 'JSXOpeningElement[name.name="textarea"]',
    message:
      "不要写原生 <textarea>：用 input.tsx 的 <TextArea>（和输入框同一个方框，size 跟按钮对齐）。规范见 docs/development.md「组件规范」。",
  },
  {
    selector:
      'JSXOpeningElement[name.name="input"]:not(:has(JSXAttribute[name.name="type"] > Literal[value=/^(checkbox|radio|range|file|hidden|color)$/]))',
    message:
      "不要写原生的文字输入框 <input>：用 input.tsx 的 <Input>（type 支持 text / password / search / url / email / number / tel，前后缀、出错、清除都有）；只读展示打码的值用 <ReadonlyValue>。复选框、单选用 checkbox.tsx 的 <Checkbox> / <Radio>；滑块、文件选择照常写原生 <input type=…>。规范见 docs/development.md「组件规范」。",
  },
  {
    selector:
      'JSXOpeningElement[name.name="input"]:has(JSXAttribute[name.name="type"] > Literal[value=/^(checkbox|radio)$/])',
    message:
      "不要写原生的复选框、单选：用 checkbox.tsx 的 <Checkbox> / <Radio>（和输入框同一套边框、悬停、禁用，勾上填强调色），文字写在外面包的 <label> 里。规范见 docs/development.md「组件规范」。",
  },
];

const NATIVE_BUTTON = {
  selector: 'JSXOpeningElement[name.name="button"]',
  message:
    '不要手写 <button>：操作按钮用 button.tsx 的 <Button> / <IconButton>；列表行、菜单项、遮罩、分段、标签页这类外观由所在组件画的可点区域用 pressable.tsx 的 <Pressable>（自带 type="button"、base.css 的键盘位置标记、ref 转发）。规范见 docs/development.md「组件规范」。',
};

const NATIVE_TITLE = {
  // iframe 的 title 是给读屏的框架名，无障碍要求写；svg 里的 <title> 是子元素，不归这条管
  selector:
    'JSXOpeningElement[name.name=/^[a-z]/]:not([name.name="iframe"]) > JSXAttribute[name.name="title"]',
  message:
    "不要用原生 title 做悬停提示（系统黄框、要停一会儿才出、不跟主题）：包一层 tooltip.tsx 的 <Tooltip content=…>，被截断的文字加 overflowOnly；纯图标按钮用 IconButton 的 label。iframe 的 title 照写。规范见 docs/development.md「组件规范」。",
};

const NATIVE_DISCLOSURE = {
  selector: "JSXOpeningElement[name.name=/^(details|summary)$/]",
  message:
    "不要手写 <details> / <summary>（浏览器自带的黑三角各家不一样、不跟主题）：用 disclosure.tsx 的 <Disclosure summary=…>，那一行自己画了展开标记的加 chevron={false}。规范见 docs/development.md「组件规范」。",
};

// 统一组件自己要写对应的原生元素：只放过它负责的那一组，别的照样拦
const WEB_RULE_GROUPS = {
  form: NATIVE_FORM_CONTROLS,
  button: [NATIVE_BUTTON],
  title: [NATIVE_TITLE],
  disclosure: [NATIVE_DISCLOSURE],
};
const WEB_COMPONENT_OWNERS = {
  "apps/web/src/input.tsx": "form",
  "apps/web/src/checkbox.tsx": "form",
  "apps/web/src/pressable.tsx": "button",
  "apps/web/src/disclosure.tsx": "disclosure",
};
const webRules = (skip) =>
  Object.entries(WEB_RULE_GROUPS).flatMap(([group, rules]) => (group === skip ? [] : rules));

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/.astro/**",
      "apps/mobile/.expo/**",
      "apps/mobile/ios/**",
      "apps/mobile/android/**",
      ".claude/**",
      "**/.superhive-dev/**",
      "output/**",
      "packages/superhive/web/**",
      // 桌面端的组装目录、打包产物和测试报告
      "apps/desktop/.stage/**",
      "apps/desktop/out/**",
      "apps/desktop/test-results/**",
      "apps/desktop/playwright-report/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Electron Forge 配置等 CommonJS 脚本
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs", globals: { ...globals.node } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["**/*.{ts,tsx,mjs}"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // 网页的组件规范：下拉、文字输入、复选框、单选、按钮、悬停提示、折叠块一律用统一组件，不写原生控件
    files: ["apps/web/src/**/*.tsx"],
    ignores: ["apps/web/src/**/*.test.tsx", ...Object.keys(WEB_COMPONENT_OWNERS)],
    rules: { "no-restricted-syntax": ["error", ...webRules()] },
  },
  ...Object.entries(WEB_COMPONENT_OWNERS).map(([file, owns]) => ({
    files: [file],
    rules: { "no-restricted-syntax": ["error", ...webRules(owns)] },
  })),
  {
    // 网页里不弹浏览器自带的 alert / confirm / prompt（样子是系统的、会卡住页面）：确认用 confirmAction 或 ConfirmPopover
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/**/*.test.{ts,tsx}"],
    rules: {
      "no-alert": "error",
      "no-restricted-globals": [
        "error",
        ...["alert", "confirm", "prompt"].map((name) => ({
          name,
          message: `不要用浏览器自带的 ${name}()：要人确认用 confirm-dialog.tsx 的 confirmAction()（弹窗）或 ConfirmPopover（贴着按钮的小确认框），要提示用页面里的提示文字。规范见 docs/development.md「组件规范」。`,
        })),
      ],
      "no-restricted-properties": [
        "error",
        ...["window", "globalThis", "self"].flatMap((object) =>
          ["alert", "confirm", "prompt"].map((property) => ({
            object,
            property,
            message: `不要用浏览器自带的 ${property}()：要人确认用 confirm-dialog.tsx 的 confirmAction()（弹窗）或 ConfirmPopover（贴着按钮的小确认框），要提示用页面里的提示文字。规范见 docs/development.md「组件规范」。`,
          })),
        ),
      ],
    },
  },
);
