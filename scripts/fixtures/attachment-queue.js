/* global window, document, localStorage, XMLHttpRequest, DataTransfer, File, Event, requestAnimationFrame */
// jsdom 没有布局。用沙箱检查两个超额文件的名字和按钮命中，只在页面里模拟上传。
// pnpm preview:sandbox -- node scripts/screenshot.mjs --url {url} --room general --locale en \
//   --width 721 --height 375 --scrollbars system --init-script scripts/fixtures/attachment-queue.js \
//   --action 'eval:window.checkAttachmentQueue()'
(() => {
  if (window.location.hostname !== "127.0.0.1") return;
  localStorage.setItem("superhive.rooms-width", "280");
  localStorage.setItem("superhive.members-collapsed", "true");

  window.checkAttachmentQueue = async () => {
    const health = await window.fetch("/health").then((response) => response.json());
    if (!health.sandbox) throw Error("请通过 preview:sandbox 运行");
    const input = document.querySelector(".composer-box input[type=file]");
    const files = new DataTransfer();
    for (const name of ["A.txt", "B.txt"]) files.items.add(new File(["test"], name));
    const uploads = [];
    const send = XMLHttpRequest.prototype.send;
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    try {
      XMLHttpRequest.prototype.send = function (body) {
        const file = body?.get?.("file");
        if (!file) return send.call(this, body);
        uploads.push(file.name);
        Object.defineProperties(this, {
          status: { value: 413 },
          responseText: {
            value: JSON.stringify({
              code: "ROOM_ATTACHMENT_QUOTA",
              attachmentBytes: 1048576,
              attachmentQuotaBytes: 1048576,
            }),
          },
        });
        this.dispatchEvent(new Event("load"));
      };
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await frame();
      const list = document.querySelector(".attachment-quota-notice + .composer-attachments");
      if (list?.children.length !== 2) throw Error("未显示两个待重试文件");
      for (const card of list.children) {
        list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top;
        await frame();
        const name = card.querySelector("strong");
        if (!name.clientWidth || name.scrollWidth > name.clientWidth)
          throw Error(`文件名被挤掉了：${name.textContent}`);
        const retry = card.querySelector(".composer-attachment-retry");
        const remove = card.querySelector(".composer-attachment-remove");
        const a = retry.getBoundingClientRect();
        const b = remove.getBoundingClientRect();
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
          throw Error("重试与移除重叠");
        const target = document.elementFromPoint(a.left + a.width * 0.8, a.top + 5);
        if (!retry.contains(target)) throw Error("重试按钮右上方无法点击");
        target.click();
        await frame();
      }
      if (uploads.join() !== "A.txt,B.txt,A.txt,B.txt" || list.children.length !== 2)
        throw Error("重试没有保留并重新上传原文件");
    } finally {
      XMLHttpRequest.prototype.send = send;
    }
  };
})();
