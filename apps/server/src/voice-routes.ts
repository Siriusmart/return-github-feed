import { serverText } from "@superhive/protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { errorText } from "./texts.js";
import type { VoiceModel } from "./voice-model.js";

/**
 * 语音输入的模型：查状态、开始下载、取文件。登录了就能用（访客也有输入框）。
 * 下载的地址和内容都是写死的，请求里不带任何参数，谁点都只会下同一份、只下一次。
 */
export function registerVoiceRoutes(
  app: FastifyInstance,
  options: {
    model: VoiceModel | undefined;
    /** 通过登录校验返回 true；不通过时已经发出了响应 */
    authorize: (request: FastifyRequest, reply: FastifyReply) => boolean;
  },
): void {
  const { model, authorize } = options;
  const disabled = (reply: FastifyReply) =>
    reply.code(404).send({ ...errorText(serverText("error.feature.disabled")) });

  if (model) app.addHook("onClose", () => model.close());

  app.get("/api/voice/model", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!model) return disabled(reply);
    return model.status();
  });

  app.post("/api/voice/model", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    if (!model) return disabled(reply);
    return model.start();
  });

  app.get<{ Params: { name: string } }>("/api/voice/files/:name", async (request, reply) => {
    if (!authorize(request, reply)) return reply;
    const file = await model?.open(request.params.name);
    if (!file) return disabled(reply);
    return (
      reply
        .type("application/octet-stream")
        // 存的就是压缩包，浏览器收到时自己解开
        .header("Content-Encoding", "gzip")
        .header("Content-Length", file.bytes)
        // 名字带内容校验值，不会变；登录才能取，只让浏览器自己缓存
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .send(file.stream)
    );
  });
}
