/** 只用于临时 Windows 上的更新实测。隧道只转发 GitHub 的 HTTPS 流量，不解密。 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import { Transform, type Duplex } from "node:stream";

// 重试日志只说明发起了 Range 请求。若服务端回 200，轮询进度可能错过归零，
// 但重新下载必然多传至少约 25%。给 TLS、RELEASES 及未写入文件的尾块留 10%。
export function assertResumedBytes(size: number, bytes: number) {
  assert.ok(
    size > 0 && bytes >= size && bytes <= size * 1.1,
    `续传流量异常：安装包 ${size} 字节，重试期间共收到 ${bytes} 字节`,
  );
}

export const unreachableProxy = "http://127.0.0.1:9";

/** 清单错误等也会走系统兜底。核对第一次失败时实际启用的代理、失败原因及后续安装结果。 */
export function assertProxyFallback(log: string, version: string) {
  const lines = log.split(/\r?\n/);
  const first = lines.findIndex((line) => line.includes("从本地目录装没走通（"));
  assert.ok(first >= 0, "没有记录首次安装失败");
  const network = lines.slice(0, first).findLast((line) => line.includes("update network: "));
  assert.ok(
    network?.endsWith(`update network: manual ${unreachableProxy}`),
    "未使用指定的测试代理",
  );
  assert.ok(/从本地目录装没走通（proxy(?::|）)/.test(lines[first]!), "首次失败原因不是代理");
  assert.ok(
    lines.slice(first + 1).some((line) => line.endsWith(`已改用系统自带的下载方式装好 ${version}`)),
    "没有通过系统兜底装好目标版本",
  );
}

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
    verifyResumed() {
      assert.equal(phase, "pass", "缺少断线或停传");
      assertResumedBytes(size, bytes);
    },
    close() {
      proxy.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
