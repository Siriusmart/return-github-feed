import type { Participant } from "@superhive/protocol";
import { providerLogoName, type ProviderLogoName } from "./provider-logos";

// 索引也是已保存在本机的标识。老版本的耳机、眼镜、花朵保持 0、1、2。
const looks = {
  headphones: 0,
  glasses: 1,
  flower: 2,
  astronaut: 3,
  fox: 4,
  stargazer: 5,
  whale: 6,
  pilot: 7,
  queen: 8,
} as const;
export const LOOK_COUNT = Object.keys(looks).length;

const logoLooks: Record<ProviderLogoName, number> = {
  codex: looks.astronaut,
  openai: looks.astronaut,
  claude: looks.fox,
  anthropic: looks.fox,
  gemini: looks.stargazer,
  agy: looks.stargazer,
  deepseek: looks.whale,
  copilot: looks.pilot,
  bee: looks.queen,
  openclaw: looks.fox,
  opencode: looks.glasses,
  qoder: looks.headphones,
  codebuddy: looks.pilot,
  hermes: looks.pilot,
  kiro: looks.stargazer,
  picli: looks.flower,
  omp: looks.glasses,
  kimi: looks.headphones,
  zhipu: looks.glasses,
  qwen: looks.stargazer,
  grok: looks.headphones,
  minimax: looks.pilot,
  mimo: looks.flower,
};

export function deskSeed(name: string) {
  let value = 0;
  for (const ch of name) value = (value * 31 + ch.charCodeAt(0)) >>> 0;
  return value;
}

type Identity = Pick<Participant, "avatar" | "provider" | "username">;

// 和成员栏保持一致。服务端下发的头像已考虑模型及自选标识，旧服务可能只传运行时。
export function deskLogo(agent: Identity) {
  return providerLogoName(agent.avatar) ?? providerLogoName(agent.provider);
}

export function matchLook(name: string, index: number, query: string) {
  const text = query.trim().toLowerCase();
  return (
    name.toLowerCase().includes(text) ||
    Object.entries(logoLooks).some(([logo, look]) => look === index && logo.includes(text))
  );
}

export function automaticLook(agent: Identity) {
  const logo = deskLogo(agent);
  return logo ? logoLooks[logo] : deskSeed(agent.username) % LOOK_COUNT;
}
