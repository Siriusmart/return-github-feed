/** 只用于临时 Windows 上的更新实测。隧道只转发 GitHub 的 HTTPS 流量，不解密。 */
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import { Transform, type Duplex } from "node:stream";

export async function startUpdateProxy(size: number) {
  const proxy = createServer((_req, res) => res.writeHead(405).end());
  const sockets = new Set<Duplex>();
  let bytes = 0;
  let phase: "cancel" | "drop" | "stall" | "pass" = "cancel";

  proxy.on("connect", (request, client, head) => {
    const asset = /^(release-assets|objects)\.githubusercontent\.com:443$/.test(request.url ?? "");
    if (!asset && !/^(api\.)?github\.com:443$/.test(request.url ?? "")) {
      client.destroy();
      return;
    }
    const upstream = net.connect(443, request.url!.split(":")[0]!);
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", close);
      socket.once("close", () => {
        sockets.delete(socket);
        close();
      });
    }
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      if (!asset) {
        upstream.pipe(client);
        return;
      }
      // 首次下载限速，给渲染进程留出取消的时间。手动重试后分别在约 25% 和 45% 处断开、停传。
      const gate = new Transform({
        transform(chunk: Buffer, _encoding, next) {
          bytes += chunk.length;
          if (phase === "drop" && bytes >= size * 0.25) {
            phase = "stall";
            close();
            next();
            return;
          }
          if (phase === "stall" && bytes >= size * 0.45) {
            phase = "pass";
            // 只挂起这条连接，超过 30 秒无数据超时后，让新连接正常通过。
            setTimeout(next, 37_000, null, chunk).unref();
            return;
          }
          if (phase === "cancel" && bytes >= 4 * 1024 * 1024) {
            setTimeout(next, 200, null, chunk).unref();
            return;
          }
          next(null, chunk);
        },
      });
      upstream.once("close", () => gate.destroy());
      upstream.pipe(gate).pipe(client);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy port");
  return {
    url: "http://127.0.0.1:" + address.port,
    interruptNextDownload() {
      bytes = 0;
      phase = "drop";
    },
    close() {
      proxy.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
