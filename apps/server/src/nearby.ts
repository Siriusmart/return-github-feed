/**
 * 附近的 SuperHive（docs/research/lan-nearby.md 第一、二步）：同一个局域网里的 Hive 用 mDNS / DNS-SD 互相发现，
 * 房主把邀请直接发到对方的 Hive，对方页面上弹一张卡片，点「加入」才进；也能反过来向附近的 Hive 申请加入。
 *
 * - 广播（publish）：「让附近的人看到我」开着、Server 听的不是本机地址时才广播 `_superhive._tcp`，
 *   TXT 只放 v / id / name / ver / caps，不放房间名、成员、令牌。「1 小时」到点自己关。
 * - 「让附近的人看到我」「收邀请」「允许别人申请加入」默认都开着（rd-mini #613）：启动就广播，Mac 第一次会弹
 *   「查找本地网络上的设备」。房主关掉以后，没打开过面板的话 mDNS 的套接字一次都不会开。
 * - 浏览（browse）：页面调 GET /api/local/nearby 时才开始找，最后一次调用后约 2 分钟停。
 * - 发邀请：建一条只能用一次、30 分钟内兑换的定向邀请，POST 到对方的 /api/nearby/offers。邀请链接的主机用
 *   这次连对方时本机用的那个地址（对方核对「链接的主机就是发请求的 IP」时正好对得上），不用设置里的对外地址。
 * - 收邀请（POST /api/nearby/offers，不登录）：开关关着时 404；只收私有网段来的、不带 Origin 和代理头的请求；
 *   链接的主机必须就是发请求的 IP；限次数；回头调对方的 /api/invites/preview 核对，房间名、期限以查到的为准；
 *   只放内存，只推给房主连接。收到邀请不会自己加入，要房主在卡片上点「加入」。
 * - 申请加入（POST /api/nearby/knocks，不登录）：开着「允许别人申请加入」才收，拦截和收邀请一样；回一个 6 位
 *   配对码和查结果用的 secret。房主卡片上显示同样的配对码，核对后选好房间批准：建一条只能用一次、30 分钟内兑换、
 *   只能用申请时那个名字的定向邀请，申请人的 Hive 长轮询 GET /api/nearby/knocks/:id 取到链接（只给一次），
 *   再交给页面走「一个面板加入」。申请 5 分钟没人处理就作废，全部放内存。
 * - 组播被挡时的兜底（公司 Wi-Fi 常把设备之间的组播、广播都挡掉，单播照样通）：每次打开面板、点刷新都按地址
 *   挨个问本网段（POST /api/nearby/hello，只问 Hive 的端口；第一遍等超时的再慢慢问一遍）；房主也能直接输入对方的
 *   地址；按地址找到过的记下来，下次先直接问；问的一方自己开着「让附近的人看到我」时带上自己，对方列表里也出现
 *   这一台，一边找到就够。对方只有开着「让附近的人看到我」才回名字，回的和 mDNS TXT 里的一样多。
 * - 跨网段（组播过不了路由器，本网段扫不到）：认识的人不在本网段时记下他所在的 /24（最多 64 个，一个月没见就忘，
 *   平常打开面板时只扫最近见过的 16 段），以后打开面板时本网段扫完接着扫这几段；hello 里还互相转告各自最近问通过的
 *   附近名单和记住的网段，收到的人先自己问一遍 hello，问通了才列出来；网段过滤以后合进记住的网段，排在自己见过的后面。
 *   所以一个网段里只要有一个人被手动加过、或者认识这边的谁，那个网段的其他人也会出现。
 * - 扫更多网段（rd-mini #1158）：房主点了才挨个问本机所在的整个 /16，从本机那一段往两边一段一段扩。在后台跑，
 *   面板关了也不停，能停，Hive 退出时停；同一时间只跑一份，平常的扫描在跑时先等它；扫完或停下后 10 分钟内不能再开。
 *   扫到的照常马上进名单（面板开着时）、记进找到过的人和记住的网段，进度最多每秒推一次。
 *
 * mDNS 的库（bonjour-service）只在 defaultNearbyMdns 里用到；测试注入假的，不真发组播。
 */
import { execFile } from "node:child_process";
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { hostname, networkInterfaces } from "node:os";
import Bonjour from "bonjour-service";
import {
  NEARBY_ID_PATTERN,
  NEARBY_PROTOCOL_VERSION,
  NEARBY_SERVICE_TYPE,
  cleanNearbyName,
  nearbyDisplayNameSchema,
  nearbyUserSchema,
  nearbyHelloPayloadSchema,
  nearbyHelloReplySchema,
  nearbyKnockPayloadSchema,
  nearbyKnockReceiptSchema,
  nearbyKnockStatusSchema,
  nearbyOfferPayloadSchema,
  nearbyRelayPeerSchema,
  nearbyRelaySubnetSchema,
  nearbyVisibilitySchema,
  serverText,
  type ApproveNearbyKnockRequest,
  type Invite,
  type NearbyBlockedPeer,
  type NearbyHelloPayload,
  type NearbyHelloPeer,
  type NearbyKnock,
  type NearbyKnockPayload,
  type NearbyKnockReceipt,
  type NearbyKnockStatus,
  type NearbyOffer,
  type NearbyOutgoingKnock,
  type NearbyPeer,
  type NearbyRelayPeer,
  type NearbyRelaySubnet,
  type NearbyState,
  type NearbyVisibility,
  type NearbyWideNote,
  type NearbyWideScan,
  type SendNearbyKnockRequest,
  type SendNearbyOfferRequest,
  type ServerText,
  type UpdateNearbySettingsRequest,
} from "@superhive/protocol";
import { HiveError } from "./database.js";
import { VIRTUAL_INTERFACE } from "./lan-address.js";
import { PROXY_HEADERS } from "./local-access.js";

type Interfaces = ReturnType<typeof networkInterfaces>;

/* ---------- 时长与上限 ---------- */

/** 「1 小时」 */
export const NEARBY_HOUR_MS = 60 * 60_000;
/** 最后一次 GET /api/local/nearby 之后多久停止浏览 */
export const NEARBY_BROWSE_IDLE_MS = 2 * 60_000;
/** 浏览时每隔多久再问一遍：mDNS 的 PTR 记录 TTL 是 8 小时，不靠再问就发现不了不告而别的 */
export const NEARBY_REQUERY_MS = 15_000;
/** 多久没回应就当它走了（三轮多没回） */
export const NEARBY_STALE_MS = 50_000;
/** mDNS 出错后多久自己再试一次：换网络、睡醒那几秒发不出去，不用房主重新开一遍开关 */
export const NEARBY_RETRY_MS = 60_000;
/**
 * 一直出错（Mac 上点了不允许本地网络、Windows 上 5353 用不了）时再试的间隔：每连着失败一次翻倍，最长 30 分钟。
 * 「让附近的人看到我」默认开着，不退避的话这些机器每分钟都要开一次套接字、记一条日志。打开面板、改开关时马上再试
 */
export const NEARBY_RETRY_MAX_MS = 30 * 60_000;
/** 定向邀请多久内要兑换 */
export const NEARBY_REDEEM_WINDOW_MS = 30 * 60_000;
/** 收邀请：同一个 IP 10 分钟最多 5 次，整个 Hive 10 分钟最多 30 次 */
const OFFER_WINDOW_MS = 10 * 60_000;
const OFFERS_PER_SOURCE = 5;
const OFFERS_PER_WINDOW = 30;
/** 同时挂着的：同一个 IP 最多 3 条，整个 Hive 最多 20 条 */
const PENDING_PER_SOURCE = 3;
const PENDING_TOTAL = 20;
/** 处理过（加入、忽略）的邀请链接最多记几条：同一条再推过来不再弹卡片 */
const HANDLED_MAX = 200;
/** 申请多久没人处理就作废 */
export const NEARBY_KNOCK_TTL_MS = 5 * 60_000;
/** 查申请结果的长轮询：对方最多挂这么久，没结果就回 pending */
export const NEARBY_KNOCK_POLL_MS = 20_000;
/** 处理完（批准、拒绝、作废）的申请在对方 Hive 上留多久，等申请人来取结果（这期间带对 secret 能重复取） */
export const NEARBY_KNOCK_RESULT_MS = 2 * 60_000;
/** 一条申请同时最多挂几个长轮询：多的直接回 pending，不占连接 */
const KNOCK_WAITERS_MAX = 3;
/** 查结果时连不上、对方回得不对：隔多久再试 */
export const NEARBY_KNOCK_RETRY_MS = 3_000;
/** 收申请：同一个 IP 10 分钟最多 5 条，整个 Hive 10 分钟最多 30 条；同一个 IP 同时只挂 1 条，整个 Hive 最多 10 条 */
const KNOCKS_PER_SOURCE = 5;
const KNOCKS_PER_WINDOW = 30;
const KNOCKS_PENDING_TOTAL = 10;
/** 发出去的申请最多记几条；有结果的留多久（页面刷新、面板重开还看得到） */
const OUTGOING_MAX = 10;
const OUTGOING_KEEP_MS = 10 * 60_000;
/** 连对方、回查邀请的超时 */
const HTTP_TIMEOUT_MS = 5_000;
/** 查申请结果的超时：比对方挂着的时间长一点 */
const POLL_TIMEOUT_MS = NEARBY_KNOCK_POLL_MS + 10_000;
/** 对方回包最多读多少 */
const MAX_RESPONSE_BYTES = 16 * 1024;
/** 记住多少个见过的名字（同名换了 ID 时提醒） */
const SEEN_LIMIT = 200;
/** 组播找不到时按地址问：Hive 的默认端口（桌面端、命令行都先用 8787），本机用的端口也问 */
export const NEARBY_DEFAULT_PORT = 8787;
/** 扫的时候每个地址等多久：同一个网段里，没人的地址约 1 秒失败，被防火墙丢包的要等满 */
const SCAN_TIMEOUT_MS = 1_500;
/**
 * 第一遍等超时的地址再问一遍，等这么久。第一次连一台机器要先 ARP 问它的网卡地址，公司 Wi-Fi 上单个问也要 1 秒多，
 * 一下子问一百多个时更慢，过了 1.5 秒开着的机器也被当成没人；少问几个、多等一会儿就通了。连不上（被拒、没有路由）
 * 的不再问：拒了说明那台开着、只是没有 Hive
 */
const SCAN_RETRY_TIMEOUT_MS = 3_000;
/** 同时问几个地址：/24 两个端口约 500 个，4 轮左右问完 */
const SCAN_CONCURRENCY = 128;
/** 再问的那一遍同时问几个：慢一点，别又一下子把 ARP 打满 */
const SCAN_RETRY_CONCURRENCY = 32;
/**
 * 再问的那一遍最多问几个：8787 一个端口时正好一个 /24，最多 8 轮、24 秒；先问离自己近的。
 * 最先问的 SCAN_RETRY_PROBE 个又全都等超时（Windows 防火墙、代答 ARP 的 AP 一类，整个网络都是丢包不拒绝，
 * 再等也等不到）就不问剩下的
 */
const SCAN_RETRY_MAX = 256;
const SCAN_RETRY_PROBE = 64;
/** 网段不比 /22 大（最多 1022 个地址）就整段扫，再大只扫本机所在的 /24 */
const SCAN_MIN_PREFIX = 22;
/**
 * 不扫的网卡：Windows 上的 WSL、Hyper-V、虚拟机、ZeroTier、VPN 网卡，Linux 上的容器网桥
 * （Mac、Linux 常见的 utun、docker、tailscale 一类在 VIRTUAL_INTERFACE 里，那边只认名字开头）
 */
const SCAN_SKIP_INTERFACE =
  /vethernet|hyper-v|vmware|virtualbox|loopback|npcap|bluetooth|zerotier|tailscale|wireguard|openvpn|wintun|tap-windows|vpn|podman|cni|flannel|cali|cilium|lxc|lxd|incus|kube/i;
/**
 * 按地址找到的最多留几台；同一个 IP 上最多几台（不同端口）。「扫更多网段」一下能找到上百台，名单里放得下一百多台，
 * 每 15 秒每台问一遍
 */
const PROBED_MAX = 128;
const PROBED_PER_ADDRESS = 4;
/**
 * 按地址找到过的记几台、记多久；见到时最多隔多久才写一次库。一台约 150～300 字节，100 台约 30KB；
 * 满了先忘掉不是房主手动加的
 */
const KNOWN_MAX = 100;
const KNOWN_KEEP_MS = 30 * 24 * 60 * 60_000;
const KNOWN_TOUCH_MS = 60 * 60_000;
/** 收 hello：同一个 IP 每分钟最多 30 次（它每 15 秒问一次），整个 Hive 每分钟最多 1200 次 */
const HELLO_WINDOW_MS = 60_000;
const HELLOS_PER_SOURCE = 30;
const HELLOS_PER_WINDOW = 1_200;
/**
 * 记住的别的网段（认识的人所在的 /24，「扫更多网段」扫到的也记在这里）：最多几个、记多久、见到时最多隔多久才写一次库。
 * 一段约 80 字节，64 段约 5KB。平常打开面板时本网段扫完接着扫最近见过的 SUBNETS_PER_SCAN 段（自己见过的在前，
 * 转告来的在后），一段约 2 秒（跨网段时开着的电脑由路由器回，1 秒内就拒绝或回 hello；没人的地址等满 1.5 秒）
 */
const SUBNETS_MAX = 64;
const SUBNETS_PER_SCAN = 16;
const SUBNET_KEEP_MS = KNOWN_KEEP_MS;
const SUBNET_TOUCH_MS = KNOWN_TOUCH_MS;
/** 一个网段里见过的 8787 以外的端口最多记几个（扫那一段时一起问） */
const SUBNET_PORTS_MAX = 3;
/**
 * 转告来的网段：总共最多留几个、同一个来源（转告的那台的 IP）最多几个，满了先去掉最早见到的。
 * 自己见过的占满 64 个时转告来的先让出来
 */
const RELAYED_SUBNETS_MAX = 32;
const RELAYED_SUBNETS_PER_SOURCE = 16;
/** hello 里一次最多带几个网段、看几个网段 */
const SUBNET_RELAY_MAX = 16;
/**
 * hello 请求体按老版本的 4KB 上限算，留点余量：带了 from 和转告名单（最多 3KB）以后剩下的才给网段，
 * 名字都是最长的中文时也不超。回答没有这个限制（对方最多读 16KB），网段另给 1KB
 */
const HELLO_BODY_BUDGET = 4 * 1024 - 128;
const SUBNET_REPLY_BYTES = 1024;
/**
 * 转告：一次最多带几台；带的名单 JSON 最多多大。老版本收 hello 的请求体限 4KB，名字是中文时一台要四百多字节，
 * 按字节截，带了 from 也不会超
 */
const RELAY_MAX = 16;
const RELAY_BYTES = 3 * 1024;
/** 多久内问通过（或 mDNS 看到）的才转告：走了的、关了「让附近的人看到我」的别再往外说 */
const RELAY_FRESH_MS = 60 * 60_000;
/** 问通过的最多记几台（转告用，只在内存里） */
const VERIFIED_MAX = 64;
/**
 * 收到转告去验证：每分钟最多问几个地址；同一个 IP 多久内不重复问，这段时间里一个 IP 最多问几个端口
 * （一台电脑开两个 Hive 的有，一个 IP 报十几个端口的就是想让我们替他扫端口）
 */
const RELAY_CHECKS_PER_WINDOW = 60;
const RELAY_RECHECK_MS = 10 * 60_000;
const RELAY_PORTS_PER_ADDRESS = 2;
/** 问过的地址最多记几个 */
const RELAY_CHECKED_MAX = 1_024;
/**
 * 扫更多网段：扫完（或停下）以后多久不能再开；进度最多多久推一次。整个 /16 去掉本网段约 255 段、6.5 万个地址，
 * 和扫记住的网段一样 128 个一起问、每个等 1.5 秒、只问一遍，见 docs/research/lan-nearby.md 的耗时估算
 */
export const NEARBY_WIDE_COOLDOWN_MS = 10 * 60_000;
export const NEARBY_WIDE_PROGRESS_MS = 1_000;
/** 同事扫过整个网络的消息：多久以内的才说 */
const WIDE_HEARD_KEEP_MS = 7 * 24 * 60 * 60_000;

const SERVICE_NAME = `_${NEARBY_SERVICE_TYPE}._tcp.local`;
/**
 * 附近名单固定按英文规则排：不带语言的 localeCompare 跟着 Server 进程的系统语言走，同一份名单
 * 终端里起（LANG=zh_CN）按拼音、从访达打开（没有 LANG）按英文，推出去的顺序就不一样。
 * 看的人用什么语言 Server 不知道，网页拿到后按界面语言再排一次（apps/web 的 sortPeers）
 */
const peerOrder = new Intl.Collator("en");
const INVITE_TOKEN = /^hvi_[A-Za-z0-9_-]{20,100}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/* ---------- 地址 ---------- */

/** 去掉 IPv4-mapped 前缀与方括号，统一小写 */
export function normalizeIp(address: string): string {
  const unbracketed = address.replace(/^\[|\]$/g, "").toLowerCase();
  return unbracketed.startsWith("::ffff:") && unbracketed.includes(".")
    ? unbracketed.slice(7)
    : unbracketed;
}

/**
 * 点分十进制的 IPv4，每段 0–255。带前导零的（010.0.0.1、10.0.0.05）不认：系统连接时有的按八进制算
 * （glibc 的 inet_aton 把 010 当 8），这里按十进制查过是私有地址、真连的却是另一台，去重、跳过自己、拉黑也对不上
 */
function ipv4Octets(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^(?:0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN));
  return octets.every((value) => value >= 0 && value <= 255) ? octets : undefined;
}

/**
 * 私有网段：10/8、172.16/12、192.168/16、169.254/16，IPv6 的 fc00::/7 和 fe80::/10。
 * 回环不算：同一台电脑上的两个 Hive 互相发邀请时，连的是对方的局域网地址，来源也是局域网地址
 */
export function isPrivateAddress(raw: string): boolean {
  const address = normalizeIp(raw);
  const v4 = ipv4Octets(address);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (!address.includes(":")) return false;
  const head = Number.parseInt(address.split(":")[0] || "0", 16);
  if (Number.isNaN(head)) return false;
  return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80;
}

function isLinkLocalV4(address: string): boolean {
  return address.startsWith("169.254.");
}

function toNumber(octets: number[]): number {
  return ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
}

function sameSubnet(a: string, b: string, netmask: string): boolean {
  const left = ipv4Octets(a);
  const right = ipv4Octets(b);
  const mask = ipv4Octets(netmask);
  if (!left || !right || !mask) return false;
  const m = toNumber(mask);
  return (toNumber(left) & m) === (toNumber(right) & m);
}

/**
 * 本机和 address 在同一个网段的那块网卡的 IPv4 地址。先看实体网卡，再看 VPN、虚拟机网桥这些：
 * Tailscale 的 100.64.0.0/10 很大，不先排除的话，对方报的 Tailscale 地址也会算成「同一个网段」
 */
export function localAddressFor(
  address: string,
  interfaces: Interfaces = networkInterfaces(),
  options: { physicalOnly?: boolean } = {},
): string | undefined {
  const entries = Object.entries(interfaces);
  const physical = entries.filter(([name]) => !VIRTUAL_INTERFACE.test(name));
  const virtual = entries.filter(([name]) => VIRTUAL_INTERFACE.test(name));
  for (const [, list] of options.physicalOnly ? physical : [...physical, ...virtual]) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (sameSubnet(entry.address, address, entry.netmask)) return entry.address;
    }
  }
  return undefined;
}

/**
 * 连对方用哪个地址：对方报的 IPv4 里和本机实体网卡在同一个网段的优先；没有就用发回应的那个地址（组播包的来源，
 * 组播不过 VPN，来源一般就是局域网地址），再不行用同一个网段的虚拟网卡上的、最后是第一个不是 169.254 的
 */
export function pickPeerAddress(
  addresses: readonly string[],
  referer: string | undefined,
  interfaces: Interfaces = networkInterfaces(),
): string | undefined {
  const v4 = addresses.map(normalizeIp).filter((address) => ipv4Octets(address));
  const usable = v4.filter((address) => !isLinkLocalV4(address) && !address.startsWith("127."));
  const physical = usable.find((address) =>
    localAddressFor(address, interfaces, { physicalOnly: true }),
  );
  if (physical) return physical;
  const from = referer ? normalizeIp(referer) : undefined;
  if (from && ipv4Octets(from) && !from.startsWith("127.")) return from;
  return usable.find((address) => localAddressFor(address, interfaces)) ?? usable[0] ?? v4[0];
}

const urlHost = (address: string) => (address.includes(":") ? `[${address}]` : address);

function fromNumber(value: number): string {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

/** 扫本网段时用哪几块网卡：局域网 IPv4，不要回环、169.254、VPN 和虚拟机网卡 */
function scanInterfaces(interfaces: Interfaces): Array<{ address: string; netmask: string }> {
  const result: Array<{ address: string; netmask: string }> = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name) || SCAN_SKIP_INTERFACE.test(name)) continue;
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (!isPrivateAddress(entry.address) || isLinkLocalV4(entry.address)) continue;
      result.push({ address: entry.address, netmask: entry.netmask });
    }
  }
  return result;
}

/** 这台在局域网里的 IPv4 地址：组播被挡时让对方手动输入。只听某个地址时就是它 */
export function ownLanAddresses(interfaces: Interfaces, listenHost: string): string[] {
  const listen = normalizeIp(listenHost);
  if (isLoopbackHost(listen)) return [];
  if (listen && listen !== "0.0.0.0" && listen !== "::") return [listen];
  return [...new Set(scanInterfaces(interfaces).map((entry) => entry.address))].slice(0, 4);
}

/** 本机扫的一段：这块网卡的地址、网卡真正所在的网段（network/prefix），和实际扫的范围（太大时只扫所在的 /24） */
type ScanRange = { address: string; cidr: string; network: number; broadcast: number };

/** 本机扫哪几段：scanInterfaces 的每块网卡；网段比 /22 大（公司的 /16 一类）只扫所在的 /24 */
export function scanRanges(interfaces: Interfaces, only?: string): ScanRange[] {
  const result: ScanRange[] = [];
  for (const entry of scanInterfaces(interfaces)) {
    if (only && entry.address !== only) continue;
    const self = toNumber(ipv4Octets(entry.address)!);
    const mask = ipv4Octets(entry.netmask);
    if (!mask) continue;
    const real = toNumber(mask);
    const prefix = real.toString(2).replace(/0/g, "").length;
    const m = prefix < SCAN_MIN_PREFIX ? 0xffffff00 >>> 0 : real;
    const network = (self & m) >>> 0;
    result.push({
      address: entry.address,
      cidr: `${fromNumber((self & real) >>> 0)}/${prefix}`,
      network,
      broadcast: (network | (~m >>> 0)) >>> 0,
    });
  }
  return result;
}

/**
 * 按地址挨个问时问哪些：本机所在网段里除了自己的每个地址，离自己近的排前面（先出结果）。
 * 网段比 /22 大（公司的 /16 一类）只问本机所在的 /24；only 给了就只扫那块网卡（只听某个地址时）
 */
export function scanTargets(interfaces: Interfaces, only?: string): string[] {
  const own = new Set(scanInterfaces(interfaces).map((entry) => entry.address));
  const found = new Map<string, number>();
  for (const range of scanRanges(interfaces, only)) {
    const self = toNumber(ipv4Octets(range.address)!);
    for (let n = range.network + 1; n < range.broadcast; n += 1) {
      const address = fromNumber(n);
      if (own.has(address)) continue;
      const distance = Math.abs(n - self);
      if (!found.has(address) || found.get(address)! > distance) found.set(address, distance);
    }
  }
  return [...found.entries()].sort((a, b) => a[1] - b[1]).map(([address]) => address);
}

/** 这个地址在不在本机扫的那几段里 */
function inScanRanges(address: string, ranges: readonly ScanRange[]): boolean {
  const octets = ipv4Octets(address);
  if (!octets) return false;
  const n = toNumber(octets);
  return ranges.some((range) => n >= range.network && n <= range.broadcast);
}

/** 对方所在的 /24（10.253.212.0）：只认私有网段的 IPv4，169.254 自分配地址不过路由器，不算 */
export function subnetOf(address: string): string | undefined {
  const octets = ipv4Octets(normalizeIp(address));
  if (!octets || !isPrivateAddress(address) || isLinkLocalV4(normalizeIp(address)))
    return undefined;
  return `${octets[0]}.${octets[1]}.${octets[2]}.0`;
}

/**
 * 记住的网段现在还要不要扫（换了网络，以前公司的网段问了也是白问，还可能问到运营商那边去）：
 * 记下它时本机就在现在这个网段里；或者和本机现在的地址在同一个 /16 里（公司换了一段 DHCP 地址池）。
 * 192.168 整个就是一块 /16，家里和公司分不出来，只认前一条
 */
function subnetInReach(subnet: { net: string; from: string }, ranges: readonly ScanRange[]) {
  const head = subnet.net.split(".").slice(0, 2).join(".");
  return ranges.some(
    (range) =>
      range.cidr === subnet.from ||
      (!head.startsWith("192.168") && range.address.split(".").slice(0, 2).join(".") === head),
  );
}

/** 地址所在的 /16：10.253.0.0/16 */
function wideRangeOf(address: string): string {
  const [a, b] = address.split(".");
  return `${a}.${b}.0.0/16`;
}

/** 这一段 /24（10.253.212.0）整段都在平常扫的本网段里：扫本网段时问过了 */
function segmentCovered(net: string, ranges: readonly ScanRange[]): boolean {
  const base = toNumber(ipv4Octets(net)!);
  return ranges.some((range) => range.network <= base + 1 && range.broadcast >= base + 254);
}

/** 本机虚拟网卡（容器网桥、虚拟机、VPN）所在的网段：那里是本机自己的容器和虚拟机，不是同事 */
function inVirtualNetwork(address: string, interfaces: Interfaces): boolean {
  for (const [name, list] of Object.entries(interfaces)) {
    if (!VIRTUAL_INTERFACE.test(name) && !SCAN_SKIP_INTERFACE.test(name)) continue;
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (sameSubnet(entry.address, address, entry.netmask)) return true;
    }
  }
  return false;
}

/**
 * 扫更多网段扫哪几段、按什么顺序：每块参与扫描的网卡（和 scanRanges 同样的过滤）所在的整个 /16，按 /24 一段一段，
 * 从这块网卡所在的那段往两边扩：先 +1、-1，再 +2、-2……碰到 0 或 255 那头就只往另一头走。好几块网卡时按离各自的远近
 * 交错排。跳过整段都在平常扫的本网段里的、skip 里的（平常就会扫的记住的网段）、本机虚拟网卡所在的网段。
 * ranges 是扫的是哪几块（10.253.0.0/16），segments 是要扫的 /24（10.253.206.0）
 */
export function wideScanPlan(
  interfaces: Interfaces,
  options: { only?: string | undefined; skip?: ReadonlySet<string> } = {},
): { ranges: string[]; segments: string[] } {
  const ranges = scanRanges(interfaces, options.only);
  const heads: string[] = [];
  const order = new Map<string, { distance: number; index: number; step: number }>();
  let step = 0;
  ranges.forEach((range, index) => {
    const [a, b, c] = ipv4Octets(range.address)!;
    const head = wideRangeOf(range.address);
    if (!heads.includes(head)) heads.push(head);
    for (let distance = 0; distance <= 255; distance += 1) {
      for (const third of distance === 0 ? [c!] : [c! + distance, c! - distance]) {
        if (third < 0 || third > 255) continue;
        const net = `${a}.${b}.${third}.0`;
        const seen = order.get(net);
        if (!seen || seen.distance > distance) order.set(net, { distance, index, step });
        step += 1;
      }
    }
  });
  const segments = [...order.entries()]
    .filter(
      ([net]) =>
        !segmentCovered(net, ranges) &&
        !options.skip?.has(net) &&
        !inVirtualNetwork(net.replace(/\.0$/, ".1"), interfaces),
    )
    .sort(([, x], [, y]) => x.distance - y.distance || x.index - y.index || x.step - y.step)
    .map(([net]) => net);
  return { ranges: heads, segments };
}

/**
 * 房主输入的对方地址：10.0.0.5、10.0.0.5:8787，或者粘了整条网址（http://10.0.0.5:8787/…）。
 * 只认局域网 IPv4：别让这个框把请求发到公网上去。带前导零的不认（见 ipv4Octets），返回的就是要连的那个地址
 */
export function parsePeerAddress(raw: string): { address: string; port?: number } | undefined {
  let text = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      text = url.host;
    } catch {
      return undefined;
    }
  }
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(text);
  if (!match || !ipv4Octets(match[1]!)) return undefined;
  const address = match[1]!;
  if (!isPrivateAddress(address)) return undefined;
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65_535)) return undefined;
  return port === undefined ? { address } : { address, port };
}

/** Server 只听本机地址：别的电脑连不上，不广播、不能收发邀请 */
export function isLoopbackHost(host: string): boolean {
  const value = normalizeIp(host);
  return value === "localhost" || value === "::1" || value.startsWith("127.");
}

/* ---------- 电脑名 ---------- */

/** 电脑名：Mac 上是「系统设置 → 通用 → 关于本机」里的名字（scutil），不是 xxx.local 主机名 */
export async function computerName(): Promise<string> {
  const fallback = cleanNearbyName(hostname()) ?? "SuperHive";
  if (process.platform !== "darwin") return fallback;
  return new Promise((resolve) => {
    execFile(
      "scutil",
      ["--get", "ComputerName"],
      { timeout: 2_000, windowsHide: true },
      (error, stdout) => {
        resolve((!error && cleanNearbyName(String(stdout))) || fallback);
      },
    );
  });
}

/* ---------- TXT ---------- */

export function nearbyTxt(input: {
  id: string;
  name: string;
  user?: string | undefined;
  version: string;
  caps: readonly string[];
}): Record<string, string> {
  return {
    v: NEARBY_PROTOCOL_VERSION,
    id: input.id,
    name: input.name,
    ...(input.user ? { user: input.user } : {}),
    ver: input.version.slice(0, 32),
    caps: input.caps.join(","),
  };
}

/** TXT 记录（dns-packet 解出来是一组 Buffer，每段 key=value）转成键值；不认的段丢掉 */
export function decodeTxt(data: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  const parts = Array.isArray(data) ? data : data === undefined ? [] : [data];
  for (const part of parts) {
    const text = Buffer.isBuffer(part)
      ? part.toString("utf8")
      : typeof part === "string"
        ? part
        : "";
    const index = text.indexOf("=");
    if (index <= 0) continue;
    const key = text.slice(0, index).toLowerCase();
    if (!(key in result)) result[key] = text.slice(index + 1);
  }
  return result;
}

/** 校验对方的 TXT：协议版本对、ID 和名字合规才列出来 */
export function parsePeerTxt(
  txt: Record<string, string>,
): { id: string; name: string; user?: string; version?: string; caps: string[] } | undefined {
  if (txt.v !== NEARBY_PROTOCOL_VERSION) return undefined;
  const id = txt.id?.toLowerCase() ?? "";
  if (!NEARBY_ID_PATTERN.test(id)) return undefined;
  const name = nearbyDisplayNameSchema.safeParse(txt.name ?? "");
  if (!name.success) return undefined;
  // 用户名不合规只是不显示，这一台照样列出来
  const user = nearbyUserSchema.safeParse(txt.user ?? "");
  const version = (txt.ver ?? "").trim();
  const caps = (txt.caps ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^[a-z]{1,16}$/.test(value))
    .slice(0, 8);
  return {
    id,
    name: name.data,
    ...(user.success ? { user: user.data } : {}),
    ...(version && /^[\w.+-]{1,32}$/.test(version) ? { version } : {}),
    caps,
  };
}

/* ---------- mDNS（可注入） ---------- */

export type DnsRecord = { name: string; type: string; ttl?: number; data?: unknown };
export type DnsPacket = { answers?: DnsRecord[]; additionals?: DnsRecord[] };

/** multicast-dns 实例用到的那几样：浏览直接用它收发，不经 bonjour-service 的 Browser（它不会让不告而别的过期） */
export type MulticastDnsLike = {
  on(event: "response", listener: (packet: DnsPacket, rinfo: { address: string }) => void): unknown;
  removeListener(
    event: "response",
    listener: (packet: DnsPacket, rinfo: { address: string }) => void,
  ): unknown;
  query(name: string, type: string, callback?: (error?: Error | null) => void): void;
};

export type NearbyPublishConfig = {
  name: string;
  type: string;
  port: number;
  host: string;
  txt: Record<string, string>;
};

export type NearbyMdns = {
  publish(config: NearbyPublishConfig): { stop(callback?: () => void): void };
  socket: MulticastDnsLike;
  destroy(callback?: () => void): void;
};

export type NearbyMdnsFactory = (options: {
  /** 只听某块网卡（HIVE_HOST=192.168.x.x）时只在那块网卡上收发 */
  interface?: string;
  onError: (error: Error) => void;
}) => NearbyMdns;

/** 真的 mDNS：bonjour-service（底下是 multicast-dns，纯 JS） */
export const defaultNearbyMdns: NearbyMdnsFactory = (options) => {
  const bonjour = new Bonjour(
    // 指定网卡时还是绑 0.0.0.0：绑在单播地址上收不到组播包
    (options.interface ? { interface: options.interface, bind: "0.0.0.0" } : {}) as never,
    (error: Error) => options.onError(error),
  );
  const socket = (
    bonjour as unknown as { server: { mdns: MulticastDnsLike & NodeJS.EventEmitter } }
  ).server.mdns;
  // 端口被占、没有权限时 multicast-dns 发 error 事件；没人接的话整个 Server 进程会崩
  socket.on("error", (error: Error) => options.onError(error));
  socket.on("warning", () => undefined);
  return {
    publish: (config) => {
      // 不探测撞名：实例名带着 128 位的 Hive ID，撞不上；探测时自己刚发的告别包还会被当成「已被占用」
      const service = bonjour.publish({
        ...config,
        protocol: "tcp",
        disableIPv6: true,
        probe: false,
      });
      return { stop: (callback?: () => void) => void service.stop(callback) };
    },
    socket,
    destroy: (callback) => bonjour.destroy(callback),
  };
};

/* ---------- 和对方 Hive 说话（可注入） ---------- */

export type NearbyHttpResult = { status: number; body: unknown };

export type NearbyHttp = {
  /**
   * POST JSON 到对方的 /api/nearby/offers。body 在连上以后按本机这次用的地址生成（邀请链接的主机要和
   * 对方看到的来源 IP 一致）；localAddress 给了就从这个地址连出去
   */
  postOffer(
    target: { address: string; port: number; localAddress?: string },
    body: (localAddress: string) => unknown,
  ): Promise<NearbyHttpResult>;
  /** GET 对方的 /api/invites/preview */
  previewInvite(origin: string, token: string): Promise<NearbyHttpResult>;
};

function readJson(response: http.IncomingMessage): Promise<NearbyHttpResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy(new Error("response too large"));
        return;
      }
      chunks.push(chunk);
    });
    response.on("error", reject);
    response.on("end", () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = undefined;
      }
      resolve({ status: response.statusCode ?? 0, body });
    });
  });
}

export const defaultNearbyHttp: NearbyHttp = {
  postOffer: (target, makeBody) =>
    new Promise((resolve, reject) => {
      const request = http.request({
        host: target.address,
        port: target.port,
        method: "POST",
        path: "/api/nearby/offers",
        agent: false,
        timeout: HTTP_TIMEOUT_MS,
        headers: { "content-type": "application/json", accept: "application/json" },
        ...(target.localAddress ? { localAddress: target.localAddress } : {}),
      });
      request.on("socket", (socket) => {
        const write = () => {
          const payload = JSON.stringify(makeBody(normalizeIp(socket.localAddress ?? "")));
          request.setHeader("content-length", Buffer.byteLength(payload));
          request.end(payload);
        };
        if (socket.connecting) socket.once("connect", write);
        else write();
      });
      request.on("timeout", () => request.destroy(new Error("timeout")));
      request.on("error", reject);
      request.on("response", (response) => void readJson(response).then(resolve, reject));
    }),
  previewInvite: (origin, token) =>
    new Promise((resolve, reject) => {
      const url = new URL("/api/invites/preview", origin);
      url.searchParams.set("token", token);
      const request = http.get(url, {
        agent: false,
        timeout: HTTP_TIMEOUT_MS,
        headers: { accept: "application/json" },
      });
      request.on("timeout", () => request.destroy(new Error("timeout")));
      request.on("error", reject);
      request.on("response", (response) => void readJson(response).then(resolve, reject));
    }),
};

/** 连对方 Hive 用的地址；localAddress 给了就从这个地址连出去（只听某块网卡时） */
export type NearbyTarget = { address: string; port: number; localAddress?: string };

/** 申请加入用到的三个对方接口（可注入，测试换成假的） */
export type NearbyKnockHttp = {
  /** POST 对方的 /api/nearby/knocks */
  postKnock(target: NearbyTarget, body: NearbyKnockPayload): Promise<NearbyHttpResult>;
  /** GET 对方的 /api/nearby/knocks/:id：长轮询，对方最多挂 20 秒 */
  pollKnock(target: NearbyTarget, id: string, secret: string): Promise<NearbyHttpResult>;
  /** DELETE 对方的 /api/nearby/knocks/:id：撤回还没处理的申请 */
  withdrawKnock(target: NearbyTarget, id: string, secret: string): Promise<NearbyHttpResult>;
};

/** 等超时了（不是被拒、没有路由）：扫的时候这种过一会儿再问一遍 */
function timeoutError(): Error {
  return Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
}

const isTimeout = (error: unknown) =>
  error instanceof Error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT";

function peerRequest(
  target: NearbyTarget,
  input: { method: string; path: string; headers?: Record<string, string>; body?: unknown },
  timeout = HTTP_TIMEOUT_MS,
): Promise<NearbyHttpResult> {
  return new Promise((resolve, reject) => {
    const payload = input.body === undefined ? undefined : JSON.stringify(input.body);
    const request = http.request({
      host: target.address,
      port: target.port,
      method: input.method,
      path: input.path,
      agent: false,
      timeout,
      headers: {
        accept: "application/json",
        ...(payload !== undefined
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : {}),
        ...input.headers,
      },
      ...(target.localAddress ? { localAddress: target.localAddress } : {}),
    });
    request.on("timeout", () => request.destroy(timeoutError()));
    request.on("error", reject);
    request.on("response", (response) => void readJson(response).then(resolve, reject));
    request.end(payload);
  });
}

const knockPath = (id: string) => `/api/nearby/knocks/${encodeURIComponent(id)}`;

/** POST 对方的 /api/nearby/hello：按地址问「你是开着的 SuperHive 吗」（可注入，测试换成假的） */
export type NearbyHelloHttp = (
  target: NearbyTarget,
  body: NearbyHelloPayload,
  timeoutMs: number,
) => Promise<NearbyHttpResult>;

export const defaultNearbyHello: NearbyHelloHttp = (target, body, timeoutMs) =>
  peerRequest(target, { method: "POST", path: "/api/nearby/hello", body }, timeoutMs);

export const defaultNearbyKnockHttp: NearbyKnockHttp = {
  postKnock: (target, body) =>
    peerRequest(target, { method: "POST", path: "/api/nearby/knocks", body }),
  pollKnock: (target, id, secret) =>
    peerRequest(
      target,
      { method: "GET", path: knockPath(id), headers: { "x-knock-secret": secret } },
      POLL_TIMEOUT_MS,
    ),
  withdrawKnock: (target, id, secret) =>
    peerRequest(target, {
      method: "DELETE",
      path: knockPath(id),
      headers: { "x-knock-secret": secret },
    }),
};

/* ---------- 收邀请的请求核对（不碰网络，单测直接测） ---------- */

export type OfferRequest = {
  headers: Record<string, string | string[] | undefined>;
  remoteAddress: string | undefined;
  body: unknown;
};

/** 申请加入的请求：还要知道对方连的是本机哪个地址（批准时邀请链接的主机用它） */
export type KnockRequest = OfferRequest & { localAddress: string | undefined };

/** 查申请结果、撤回申请的请求 */
export type KnockLookup = Omit<OfferRequest, "body"> & { id: string; secret: string | undefined };

/**
 * Hive 之间的不登录请求共用的拦截：来源是私有网段；不带 Origin（浏览器里的网页发不进来，也挡住 DNS rebinding）；
 * 不带代理头。通过时返回来源 IP
 */
function directPeerSource(request: Omit<OfferRequest, "body">): string | undefined {
  const source = request.remoteAddress ? normalizeIp(request.remoteAddress) : "";
  if (!source || !isPrivateAddress(source)) return undefined;
  if (request.headers.origin !== undefined) return undefined;
  if (PROXY_HEADERS.some((name) => request.headers[name] !== undefined)) return undefined;
  return source;
}

/** Hive 之间交的邀请链接只认这一种写法：http://<主机>:<端口>/#<房间>?invite=hvi_… */
export function parseNearbyInviteUrl(
  raw: string,
): { host: string; port: number; roomId: string; token: string } | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" || url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search) return undefined;
  const [room = "", query = ""] = url.hash.replace(/^#/, "").split("?", 2);
  const token = new URLSearchParams(query).get("invite") ?? "";
  if (!ROOM_ID.test(room) || !INVITE_TOKEN.test(token)) return undefined;
  return {
    host: normalizeIp(url.hostname),
    port: url.port ? Number(url.port) : 80,
    roomId: room,
    token,
  };
}

export type OfferCheck =
  | {
      ok: true;
      source: string;
      origin: string;
      port: number;
      token: string;
      roomId: string;
      fromId: string;
      fromName: string;
      inviter?: string;
    }
  | { ok: false; status: number; code: string; text: ServerText };

/**
 * 收邀请前的几道拦截：来源是私有网段；不带 Origin（浏览器里的网页发不进来，也挡住 DNS rebinding）；
 * 不带代理头；请求体合规；链接是 http://<发请求的 IP>:<端口>/#<房间>?invite=hvi_…
 */
export function checkOfferRequest(request: OfferRequest): OfferCheck {
  const forbidden = (): OfferCheck => ({
    ok: false,
    status: 403,
    code: "NEARBY_FORBIDDEN",
    text: serverText("error.nearby.offer.forbidden"),
  });
  const source = directPeerSource(request);
  if (!source) return forbidden();
  const invalid: OfferCheck = {
    ok: false,
    status: 400,
    code: "INVALID",
    text: serverText("error.request.invalid"),
  };
  const body = nearbyOfferPayloadSchema.safeParse(request.body);
  if (!body.success) return invalid;
  let url: URL;
  try {
    url = new URL(body.data.inviteUrl);
  } catch {
    return invalid;
  }
  if (url.protocol !== "http:" || url.username || url.password) return invalid;
  if (normalizeIp(url.hostname) !== source) {
    return {
      ok: false,
      status: 403,
      code: "NEARBY_HOST_MISMATCH",
      text: serverText("error.nearby.offer.host"),
    };
  }
  const port = url.port ? Number(url.port) : 80;
  const [room = "", query = ""] = url.hash.replace(/^#/, "").split("?", 2);
  const token = new URLSearchParams(query).get("invite") ?? "";
  if (!ROOM_ID.test(room) || !INVITE_TOKEN.test(token) || url.pathname !== "/" || url.search)
    return invalid;
  return {
    ok: true,
    source,
    origin: `http://${urlHost(source)}:${port}`,
    port,
    token,
    roomId: room,
    fromId: body.data.fromId,
    fromName: body.data.fromName,
    ...(body.data.inviter ? { inviter: body.data.inviter } : {}),
  };
}

/** 滑动窗口计数：每个键在 windowMs 里最多 limit 次 */
class WindowCounter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly windowMs: number,
    private readonly limit: number,
  ) {}
  /** 记一次；超过上限返回 false（这次不记） */
  take(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    // 别让一直换 IP 的请求把表撑大
    if (this.hits.size > 1_000) {
      for (const [other, times] of this.hits) {
        if (!times.some((at) => now - at < this.windowMs)) this.hits.delete(other);
      }
    }
    return true;
  }
}

/** 提示里怎么称呼对方：名单上大字写的是用户名，提示也用它；对方没报（老版本）用电脑名 */
function peerTitle(peer: Pick<NearbyPeer, "name" | "user">): string {
  return peer.user ?? peer.name;
}

/* ---------- 设置 ---------- */

/**
 * 存下来的设置的版本：2 起「让附近的人看到我」默认一直开着、「允许别人申请加入」默认开（rd-mini #613）。
 * 之前的测试版默认关，第一次启动就把「关」写进了文件：没有这个版本号的文件，这两项不算数，换成现在的默认
 */
const STORED_VERSION = 2;

type Stored = {
  v: typeof STORED_VERSION;
  id: string;
  visibility: NearbyVisibility;
  visibleUntil?: string;
  name?: string;
  /** 房主进 Hive 时填的名字：页面登录后自己报上来，附近的人名单里大字显示它 */
  user?: string;
  acceptOffers: boolean;
  /** 允许别人申请加入：默认开 */
  acceptKnocks: boolean;
  blocked: NearbyBlockedPeer[];
  /** 见过的名字（小写）→ 当时的 Hive ID */
  seen: Record<string, { id: string; at: string }>;
  /** 按地址找到过、打过交道的 Hive：下次打开面板先直接问这几台。manual=房主输入的，换了网段也问 */
  known: KnownPeer[];
  /** 认识的人所在的别的网段（不在本机扫的本网段里）：打开面板时本网段扫完接着扫这几段 */
  subnets: RememberedSubnet[];
  /** 上一次「扫更多网段」：扫完或停下时记下，重启以后照样显示、照样算 10 分钟 */
  wide?: StoredWide;
  /** 同事最近一次扫完同一个网络（hello 里转告来的），只留最新的一条 */
  wideHeard?: { range: string; at: string; by: string };
};

type StoredWide = {
  status: "done" | "stopped";
  ranges: string[];
  total: number;
  done: number;
  found: number;
  startedAt: string;
  endedAt: string;
};

/** 存下来的「扫的是哪一块」：10.253.0.0/16 */
const WIDE_RANGE = /^\d{1,3}\.\d{1,3}\.0\.0\/16$/;

function parseWide(value: unknown): StoredWide | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  const count = (key: string) => {
    const raw = item[key];
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  };
  const time = (key: string) => {
    const raw = item[key];
    return typeof raw === "string" && Number.isFinite(Date.parse(raw)) ? raw : undefined;
  };
  const status = item.status === "done" || item.status === "stopped" ? item.status : undefined;
  const ranges = Array.isArray(item.ranges)
    ? item.ranges
        .filter((range): range is string => typeof range === "string" && WIDE_RANGE.test(range))
        .slice(0, 4)
    : [];
  const [total, done, found] = [count("total"), count("done"), count("found")];
  const [startedAt, endedAt] = [time("startedAt"), time("endedAt")];
  if (!status || total === undefined || done === undefined || found === undefined) return undefined;
  if (!startedAt || !endedAt) return undefined;
  return { status, ranges, total, done, found, startedAt, endedAt };
}

function parseWideHeard(value: unknown): Stored["wideHeard"] {
  if (!value || typeof value !== "object") return undefined;
  const { range, at, by } = value as Record<string, unknown>;
  if (typeof range !== "string" || !WIDE_RANGE.test(range)) return undefined;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return undefined;
  if (typeof by !== "string" || !nearbyDisplayNameSchema.safeParse(by).success) return undefined;
  return { range, at, by };
}

type RememberedSubnet = {
  /** 那一段的 /24：10.253.212.0 */
  net: string;
  /** 记下它时本机所在的网段（网卡真正的 network/prefix）：换了网络就不扫，见 subnetInReach */
  from: string;
  at: string;
  /** 在那一段见过的 8787 以外的端口 */
  ports?: number[];
  /** 别的 Hive 转告来的（转告的那台的 IP）：自己还没在那一段见过人。平常扫的时候排在自己见过的后面 */
  relayedBy?: string;
};

function parseSubnets(value: unknown): RememberedSubnet[] {
  if (!Array.isArray(value)) return [];
  const result: RememberedSubnet[] = [];
  for (const item of value as Array<Record<string, unknown>>) {
    if (!item || typeof item !== "object") continue;
    const { net, from, at, ports, relayedBy } = item;
    if (typeof net !== "string" || subnetOf(net) !== net) continue;
    if (typeof from !== "string" || !/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(from)) continue;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    const kept = Array.isArray(ports)
      ? ports
          .filter(
            (port): port is number =>
              typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535,
          )
          .slice(0, SUBNET_PORTS_MAX)
      : [];
    const relayed = typeof relayedBy === "string" && subnetOf(relayedBy) ? relayedBy : undefined;
    result.push({
      net,
      from,
      at,
      ...(kept.length ? { ports: kept } : {}),
      ...(relayed ? { relayedBy: relayed } : {}),
    });
  }
  return trimSubnets(result);
}

/**
 * 记住的网段的上限：转告来的同一个来源最多 RELAYED_SUBNETS_PER_SOURCE 个、总共最多 RELAYED_SUBNETS_MAX 个；
 * 总数超过 SUBNETS_MAX 时先让出转告来的，再去掉自己见过的里最早的。都是先去掉最早见到的，剩下的顺序不变
 */
function trimSubnets(list: readonly RememberedSubnet[]): RememberedSubnet[] {
  const dropped = new Set<RememberedSubnet>();
  const relayed = () => list.filter((item) => item.relayedBy && !dropped.has(item));
  const dropOldest = (items: RememberedSubnet[], count: number) => {
    if (count <= 0) return;
    for (const item of [...items].sort((a, b) => a.at.localeCompare(b.at)).slice(0, count))
      dropped.add(item);
  };
  for (const source of new Set(relayed().map((item) => item.relayedBy))) {
    const same = relayed().filter((item) => item.relayedBy === source);
    dropOldest(same, same.length - RELAYED_SUBNETS_PER_SOURCE);
  }
  dropOldest(relayed(), relayed().length - RELAYED_SUBNETS_MAX);
  const over = () => list.length - dropped.size - SUBNETS_MAX;
  dropOldest(relayed(), over());
  dropOldest(
    list.filter((item) => !item.relayedBy),
    over(),
  );
  return list.filter((item) => !dropped.has(item));
}

type KnownPeer = {
  id: string;
  name: string;
  address: string;
  port: number;
  at: string;
  manual?: boolean;
};

function parseKnown(value: unknown): KnownPeer[] {
  if (!Array.isArray(value)) return [];
  const result: KnownPeer[] = [];
  for (const item of value as Array<Record<string, unknown>>) {
    if (!item || typeof item !== "object") continue;
    const { id, name, address, port, at, manual } = item;
    if (typeof id !== "string" || !NEARBY_ID_PATTERN.test(id)) continue;
    if (typeof name !== "string" || !nearbyDisplayNameSchema.safeParse(name).success) continue;
    if (typeof address !== "string" || !parsePeerAddress(address)) continue;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    result.push({ id, name, address, port, at, ...(manual === true ? { manual: true } : {}) });
  }
  return trimKnown(result);
}

/** 找到过的人的上限：超了先忘掉最早见到的、不是房主手动加的（「扫更多网段」一下能扫到上百台，别把手动加的挤掉） */
function trimKnown(list: readonly KnownPeer[]): KnownPeer[] {
  const over = list.length - KNOWN_MAX;
  if (over <= 0) return [...list];
  const dropped = new Set(
    [...list]
      .sort(
        (a, b) => Number(a.manual ?? false) - Number(b.manual ?? false) || a.at.localeCompare(b.at),
      )
      .slice(0, over),
  );
  return list.filter((item) => !dropped.has(item));
}

function parseStored(raw: string | undefined): Partial<Stored> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    // 以后升了版本再退回来：比这一版新的也认，不把人选的「关」又换回默认
    const current = typeof value.v === "number" && value.v >= STORED_VERSION;
    const visibility = nearbyVisibilitySchema.safeParse(value.visibility);
    const name = nearbyDisplayNameSchema.safeParse(value.name);
    const user = nearbyUserSchema.safeParse(value.user);
    return {
      ...(current ? { v: STORED_VERSION } : {}),
      ...(typeof value.id === "string" && NEARBY_ID_PATTERN.test(value.id) ? { id: value.id } : {}),
      ...(current && visibility.success ? { visibility: visibility.data } : {}),
      ...(current && typeof value.visibleUntil === "string"
        ? { visibleUntil: value.visibleUntil }
        : {}),
      ...(name.success ? { name: name.data } : {}),
      ...(user.success ? { user: user.data } : {}),
      ...(typeof value.acceptOffers === "boolean" ? { acceptOffers: value.acceptOffers } : {}),
      ...(current && typeof value.acceptKnocks === "boolean"
        ? { acceptKnocks: value.acceptKnocks }
        : {}),
      ...(Array.isArray(value.blocked) ? { blocked: value.blocked as NearbyBlockedPeer[] } : {}),
      ...(value.seen && typeof value.seen === "object"
        ? { seen: value.seen as Stored["seen"] }
        : {}),
      known: parseKnown(value.known),
      subnets: parseSubnets(value.subnets),
      ...(parseWide(value.wide) ? { wide: parseWide(value.wide)! } : {}),
      ...(parseWideHeard(value.wideHeard) ? { wideHeard: parseWideHeard(value.wideHeard)! } : {}),
    };
  } catch {
    return {};
  }
}

/* ---------- 服务 ---------- */

export type NearbyEvent =
  | { type: "peers"; peers: NearbyPeer[] }
  | { type: "offers"; offers: NearbyOffer[] }
  | { type: "knocks"; knocks: NearbyKnock[] }
  | { type: "outgoing"; knocks: NearbyOutgoingKnock[] }
  | { type: "state"; state: NearbyState };

export type NearbyServiceOptions = {
  /** 设置存哪（数据库的 settings 表） */
  store: { read(): string | undefined; write(value: string): void };
  /** Server 的端口 */
  port: number;
  /** Server 监听的地址：本机地址时不广播、不能收发；指定了某块网卡时只在那块网卡上广播 */
  listenHost: string;
  /** Hive 的版本，放进 TXT 的 ver */
  version: string;
  computerName?: () => Promise<string>;
  mdns?: NearbyMdnsFactory;
  http?: NearbyHttp;
  knockHttp?: NearbyKnockHttp;
  now?: () => number;
  interfaces?: () => Interfaces;
  hello?: NearbyHelloHttp;
  log?: { warn(object: unknown, message: string): void };
  browseIdleMs?: number;
  requeryMs?: number;
  staleMs?: number;
};

type Instance = {
  fqdn: string;
  target?: string;
  port?: number;
  txt?: Record<string, string>;
  addresses: string[];
  referer?: string;
  lastSeen: number;
};

/** 按地址找到的一台：扫到的、房主输入的、对方问过来的、别人转告后自己问通的 */
type Probed = {
  id: string;
  name: string;
  user?: string;
  version?: string;
  caps: string[];
  address: string;
  port: number;
  lastSeen: number;
  via: "scan" | "address" | "hello" | "relay";
};

/** 同一台几种方式都找到了用哪条：mDNS 的最可靠；对方自己报上来的（hello）没经我们连过，最后 */
const VIA_RANK: Record<NonNullable<NearbyPeer["via"]>, number> = {
  mdns: 0,
  address: 1,
  scan: 1,
  relay: 1,
  hello: 2,
};

/** 问通过（或 mDNS 看到）的一台：转告给别人用，at 是最后一次确认的时间 */
type Verified = NearbyRelayPeer & { at: number };

/** 正在扫的那一遍「扫更多网段」 */
type WideRunning = {
  ranges: string[];
  total: number;
  done: number;
  /** 扫到的 Hive ID */
  found: Set<string>;
  current?: string;
  startedAt: number;
};

type PendingOffer = NearbyOffer & {
  token: string;
  timer: NodeJS.Timeout;
  /** 处理掉以后记到什么时候：对方给了 redeemBefore 就到那时（过了链接也用不了），没给就到卡片消失 */
  forgetAt: number;
};

/** 收到的一条申请 */
type IncomingKnock = NearbyKnock & {
  secret: string;
  /** 申请人连过来用的本机地址：批准时邀请链接的主机就用它（申请人核对「链接的主机就是我连的那个」） */
  localAddress: string;
  state: "pending" | "approved" | "rejected" | "expired";
  /** 给申请人的结果：只给一次 */
  result?: NearbyKnockStatus;
  /** 批准时建的邀请：申请人一直没来取就撤销 */
  inviteId?: string;
  /** 申请人已经取到过结果：到点删掉时不撤销邀请 */
  delivered?: boolean;
  revokeInvite?: (id: string) => void;
  timer: NodeJS.Timeout;
  /** 正在长轮询的请求 */
  waiters: Set<() => void>;
};

/** 发出去的一条申请 */
type OutgoingKnock = NearbyOutgoingKnock & {
  remoteId: string;
  secret: string;
  port: number;
  localAddress?: string;
  timer?: NodeJS.Timeout;
};

function knockView(knock: IncomingKnock): NearbyKnock {
  return {
    id: knock.id,
    fromId: knock.fromId,
    fromName: knock.fromName,
    address: knock.address,
    name: knock.name,
    wantAgents: knock.wantAgents,
    code: knock.code,
    receivedAt: knock.receivedAt,
    expiresAt: knock.expiresAt,
    ...(knock.changedId ? { changedId: true } : {}),
  };
}

function outgoingView(knock: OutgoingKnock): NearbyOutgoingKnock {
  const view: Partial<OutgoingKnock> = { ...knock };
  delete view.remoteId;
  delete view.secret;
  delete view.port;
  delete view.localAddress;
  delete view.timer;
  return view as NearbyOutgoingKnock;
}

function sameSecret(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 给页面看的：不带令牌、定时器这些 */
function offerView(offer: PendingOffer): NearbyOffer {
  const view: Partial<PendingOffer> = { ...offer };
  delete view.token;
  delete view.timer;
  delete view.forgetAt;
  return view as NearbyOffer;
}

export class NearbyService {
  private stored: Stored;
  private defaultName: string;
  private readonly now: () => number;
  private readonly interfaces: () => Interfaces;
  private readonly http: NearbyHttp;
  private readonly mdnsFactory: NearbyMdnsFactory;
  private mdns: NearbyMdns | undefined;
  private published: { stop(callback?: () => void): void } | undefined;
  private publishedKey = "";
  /** 正在发告别包（TTL 0）的广播：发完才能关套接字，不然包还没出去套接字就关了，别人要等过期才看不到 */
  private unpublishing = 0;
  private mdnsError: string | undefined;
  private visibilityTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  /** 连着失败了几次：决定下次隔多久再试；查询发出去了就清零 */
  private retryFailures = 0;
  /** 上一条记下的出错：同样的错误连着出只记第一条 */
  private loggedError: string | undefined;
  private browseIdleTimer: NodeJS.Timeout | undefined;
  private requeryTimer: NodeJS.Timeout | undefined;
  /** 面板开着（最后一次要名单后 2 分钟内）：mDNS 出错时照样按地址找 */
  private active = false;
  /** mDNS 在浏览 */
  private browsing = false;
  private readonly instances = new Map<string, Instance>();
  /** 按地址找到的，键是「地址|端口」 */
  private readonly probed = new Map<string, Probed>();
  private readonly hello: NearbyHelloHttp;
  private scanning = false;
  /** 第几遍扫：面板关了就加一，还在跑的那遍看到对不上就停 */
  private scanRun = 0;
  /** 正在扫的是整遍（本网段和记住的网段），还是只扫房主刚手动加的那几段（subnetQueue） */
  private scanKind: "full" | "subnets" = "full";
  /** 只扫那几段时要扫的：扫的路上又手动加了别的网段的一台，也放进来 */
  private readonly subnetQueue = new Set<string>();
  private scannedAt: number | undefined;
  /** 扫更多网段：在扫的这一遍；扫完、停下以后结果存进 stored.wide，这里清掉 */
  private wide: WideRunning | undefined;
  /** 第几遍扫更多网段：停下、Hive 退出时加一，还在跑的那遍看到对不上就停 */
  private wideRun = 0;
  /** 扫更多网段的进度：攒着，最多每秒推一次 */
  private wideEmitTimer: NodeJS.Timeout | undefined;
  private lastWideEmit = 0;
  /** 等平常的扫描扫完（扫更多网段先让打开面板、点刷新的那一遍跑完，别两边一起打满） */
  private readonly scanIdleWaiters = new Set<() => void>();
  /** 收转告来的网段：同一个来源 10 分钟最多改 2 次，整个 Hive 每分钟最多改 30 次（每次改都要写库） */
  private readonly subnetRelayRate = new WindowCounter(RELAY_RECHECK_MS, 2);
  private readonly subnetRelayRateTotal = new WindowCounter(HELLO_WINDOW_MS, 30);
  private readonly helloRate = new WindowCounter(HELLO_WINDOW_MS, HELLOS_PER_SOURCE);
  private readonly helloRateTotal = new WindowCounter(HELLO_WINDOW_MS, HELLOS_PER_WINDOW);
  /** 问通过（或 mDNS 看到）的，按 Hive ID：转告给别人。面板关了也留着，过了 RELAY_FRESH_MS 不再往外说 */
  private readonly verified = new Map<string, Verified>();
  /** 收到转告去验证的次数（整个 Hive 每分钟） */
  private readonly relayRate = new WindowCounter(HELLO_WINDOW_MS, RELAY_CHECKS_PER_WINDOW);
  /**
   * 转告来的地址按 IP 记：第一次去问是什么时候、问过哪几个端口，RELAY_RECHECK_MS 内不再问。面板关了也留着，
   * 不然关一下再开就又能让我们问一遍
   */
  private readonly relayChecked = new Map<string, { at: number; ports: number[] }>();
  private peerList: NearbyPeer[] = [];
  private readonly offers = new Map<string, PendingOffer>();
  /** 处理过的邀请链接（令牌 → 记到什么时候）：对方把同一条再推一次，照样回 202、不弹卡片 */
  private readonly handled = new Map<string, number>();
  private readonly offerRate = new WindowCounter(OFFER_WINDOW_MS, OFFERS_PER_SOURCE);
  private readonly offerRateTotal = new WindowCounter(OFFER_WINDOW_MS, OFFERS_PER_WINDOW);
  private readonly knocks = new Map<string, IncomingKnock>();
  private readonly knockRate = new WindowCounter(OFFER_WINDOW_MS, KNOCKS_PER_SOURCE);
  private readonly knockRateTotal = new WindowCounter(OFFER_WINDOW_MS, KNOCKS_PER_WINDOW);
  private readonly outgoing = new Map<string, OutgoingKnock>();
  private readonly knockHttp: NearbyKnockHttp;
  private readonly listeners = new Set<(event: NearbyEvent) => void>();
  private started = false;
  private closed = false;
  private readonly onResponse = (packet: DnsPacket, rinfo: { address: string }) =>
    this.handleResponse(packet, rinfo);

  constructor(private readonly options: NearbyServiceOptions) {
    this.now = options.now ?? Date.now;
    this.interfaces = options.interfaces ?? networkInterfaces;
    this.http = options.http ?? defaultNearbyHttp;
    this.knockHttp = options.knockHttp ?? defaultNearbyKnockHttp;
    this.hello = options.hello ?? defaultNearbyHello;
    this.mdnsFactory = options.mdns ?? defaultNearbyMdns;
    const loaded = parseStored(options.store.read());
    this.stored = {
      v: STORED_VERSION,
      id: loaded.id ?? randomBytes(16).toString("hex"),
      // 默认一直开着：附近的人打开面板就能看到这台；不想被看到的自己关，或者选「1 小时」
      visibility: loaded.visibility ?? "always",
      ...(loaded.visibleUntil ? { visibleUntil: loaded.visibleUntil } : {}),
      ...(loaded.name ? { name: loaded.name } : {}),
      ...(loaded.user ? { user: loaded.user } : {}),
      acceptOffers: loaded.acceptOffers ?? true,
      acceptKnocks: loaded.acceptKnocks ?? true,
      blocked: loaded.blocked ?? [],
      seen: loaded.seen ?? {},
      known: loaded.known ?? [],
      subnets: loaded.subnets ?? [],
      ...(loaded.wide ? { wide: loaded.wide } : {}),
      ...(loaded.wideHeard ? { wideHeard: loaded.wideHeard } : {}),
    };
    // 新生成的 ID、换成了新默认的老文件：都马上写回去
    if (!loaded.id || !loaded.v) this.save();
    this.defaultName = cleanNearbyName(hostname()) ?? "SuperHive";
  }

  get id(): string {
    return this.stored.id;
  }

  /** 端口绑上以后调：取电脑名，开着「让附近的人看到我」就开始广播 */
  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    try {
      const name = await (this.options.computerName ?? computerName)();
      if (name) this.defaultName = cleanNearbyName(name) ?? this.defaultName;
    } catch {
      // 取不到电脑名就用主机名
    }
    if (this.closed) return;
    this.applyVisibility();
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.visibilityTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.browseIdleTimer);
    clearInterval(this.requeryTimer);
    this.scanRun += 1;
    // 扫更多网段扫到一半：记成停下了（重启以后照样显示、照样算 10 分钟）
    this.finishWide("stopped");
    for (const offer of this.offers.values()) clearTimeout(offer.timer);
    this.offers.clear();
    this.handled.clear();
    for (const knock of this.knocks.values()) {
      clearTimeout(knock.timer);
      for (const wake of [...knock.waiters]) wake();
    }
    this.knocks.clear();
    for (const knock of this.outgoing.values()) clearTimeout(knock.timer);
    this.outgoing.clear();
    this.listeners.clear();
    const published = this.published;
    this.published = undefined;
    const mdns = this.mdns;
    this.mdns = undefined;
    if (!mdns) return;
    mdns.socket.removeListener("response", this.onResponse);
    // 先发告别（TTL 0），别人的列表里马上去掉，再关套接字；最多等 1 秒
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      timer.unref();
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      if (published) published.stop(() => mdns.destroy(finish));
      else mdns.destroy(finish);
    });
  }

  subscribe(listener: (event: NearbyEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NearbyEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private save(): void {
    this.options.store.write(JSON.stringify(this.stored));
  }

  private get loopback(): boolean {
    return isLoopbackHost(this.options.listenHost);
  }

  /** 现在算不算「让附近的人看到我」（1 小时到了就不算） */
  private get visible(): boolean {
    if (this.stored.visibility === "off") return false;
    if (this.stored.visibility === "hour") {
      const until = this.stored.visibleUntil ? Date.parse(this.stored.visibleUntil) : NaN;
      return Number.isFinite(until) && until > this.now();
    }
    return true;
  }

  private get displayName(): string {
    return this.stored.name ?? this.defaultName;
  }

  /** 别人看到的这台 Hive 的名字（hive_room_post 转到别的 Hive 时写在正文前面） */
  get hiveName(): string {
    return this.displayName;
  }

  private caps(): string[] {
    return [
      ...(this.stored.acceptOffers ? ["invite"] : []),
      ...(this.stored.acceptKnocks ? ["knock"] : []),
    ];
  }

  state(): NearbyState {
    const advertising = Boolean(this.published) && !this.mdnsError;
    return {
      id: this.stored.id,
      visibility: this.visible ? this.stored.visibility : "off",
      ...(this.visible && this.stored.visibility === "hour" && this.stored.visibleUntil
        ? { visibleUntil: this.stored.visibleUntil }
        : {}),
      name: this.displayName,
      ...(this.stored.name ? { customName: this.stored.name } : {}),
      ...(this.stored.user ? { user: this.stored.user } : {}),
      defaultName: this.defaultName,
      acceptOffers: this.stored.acceptOffers,
      acceptKnocks: this.stored.acceptKnocks,
      advertising,
      ...(this.loopback
        ? { blockedReason: "loopback" as const }
        : this.mdnsError
          ? { blockedReason: "error" as const, error: this.mdnsError }
          : {}),
      blocked: this.stored.blocked,
      ...(this.loopback ? {} : { addresses: this.myAddresses() }),
      ...(this.scanning ? { scanning: true } : {}),
      ...(this.scannedAt !== undefined
        ? { scannedAt: new Date(this.scannedAt).toISOString() }
        : {}),
      ...(this.loopback ? {} : { wideScan: this.wideView() }),
    };
  }

  /** 我的地址（IP:端口），给对方手动输入 */
  private myAddresses(): string[] {
    return ownLanAddresses(this.interfaces(), this.options.listenHost).map(
      (address) => `${urlHost(address)}:${this.options.port}`,
    );
  }

  private emitState(): void {
    this.emit({ type: "state", state: this.state() });
  }

  update(patch: UpdateNearbySettingsRequest): NearbyState {
    // 页面每次登录都会报一次用户名：没变就什么都不做，不写库、不重新广播
    const keys = Object.keys(patch) as Array<keyof UpdateNearbySettingsRequest>;
    if (
      keys.length > 0 &&
      keys.every((key) => key === "user") &&
      (patch.user || undefined) === this.stored.user
    )
      return this.state();
    if (patch.visibility !== undefined) {
      this.stored.visibility = patch.visibility;
      if (patch.visibility === "hour") {
        this.stored.visibleUntil = new Date(this.now() + NEARBY_HOUR_MS).toISOString();
      } else delete this.stored.visibleUntil;
      // 重新打开时给一次重试的机会：上次可能是端口被占或没有权限
      if (patch.visibility !== "off") {
        if (this.mdnsError) this.retryMdnsNow();
        else this.retryFailures = 0;
      }
    }
    if (patch.name !== undefined) {
      if (patch.name === "") delete this.stored.name;
      else this.stored.name = patch.name;
    }
    if (patch.user !== undefined) {
      if (patch.user === "") delete this.stored.user;
      else this.stored.user = patch.user;
    }
    if (patch.acceptOffers !== undefined) this.stored.acceptOffers = patch.acceptOffers;
    if (patch.acceptKnocks !== undefined) this.stored.acceptKnocks = patch.acceptKnocks;
    if (patch.unblockAll) this.stored.blocked = [];
    this.save();
    this.applyVisibility();
    const state = this.state();
    this.emit({ type: "state", state });
    return state;
  }

  /** 按设置开始、停止或更新广播；「1 小时」到点自己关 */
  private applyVisibility(): void {
    if (this.closed) return;
    clearTimeout(this.visibilityTimer);
    this.visibilityTimer = undefined;
    if (this.stored.visibility === "hour" && !this.visible) {
      // 到点了：开关也跟着变回关
      this.stored.visibility = "off";
      delete this.stored.visibleUntil;
      this.save();
    }
    const want = this.started && this.visible && !this.loopback && !this.mdnsError;
    const key = want ? JSON.stringify([this.displayName, this.stored.user, this.caps()]) : "";
    if (this.published && key !== this.publishedKey) this.unpublish();
    if (want && !this.published) {
      const mdns = this.ensureMdns();
      if (mdns) {
        try {
          this.published = mdns.publish({
            // 实例名和主机名都带 Hive ID：不会和别的 Hive、也不会和系统自己的 xxx.local 撞名
            name: `superhive-${this.stored.id}`,
            type: NEARBY_SERVICE_TYPE,
            port: this.options.port,
            host: `superhive-${this.stored.id.slice(0, 12)}.local`,
            txt: nearbyTxt({
              id: this.stored.id,
              name: this.displayName,
              user: this.stored.user,
              version: this.options.version,
              caps: this.caps(),
            }),
          });
          this.publishedKey = key;
          // 广播发不出去时 bonjour-service 不报错：没在浏览就发一次查询当探针，
          // 没有本地网络权限的话查询会报 EHOSTUNREACH，设置页才不会写着「附近的人能看到」
          if (!this.browsing) this.query();
        } catch (error) {
          this.noteError(error);
        }
      }
    }
    if (this.stored.visibility === "hour" && this.stored.visibleUntil && this.visible) {
      const delay = Date.parse(this.stored.visibleUntil) - this.now();
      this.visibilityTimer = setTimeout(
        () => {
          this.applyVisibility();
          this.emit({ type: "state", state: this.state() });
        },
        Math.max(0, delay) + 50,
      );
      this.visibilityTimer.unref();
    }
    this.releaseMdnsIfIdle();
  }

  /** 停止广播：先发告别包，发完（最多等 1 秒）再看要不要关套接字 */
  private unpublish(): void {
    const published = this.published;
    this.published = undefined;
    this.publishedKey = "";
    if (!published) return;
    this.unpublishing += 1;
    let done = false;
    // 同步回调时由调用方（applyVisibility 末尾）决定关不关：它可能马上要用新名字重新广播
    let sync = true;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this.unpublishing -= 1;
      if (!sync) this.releaseMdnsIfIdle();
    };
    const timer = setTimeout(finish, 1_000);
    timer.unref();
    try {
      published.stop(finish);
    } catch {
      finish();
    }
    sync = false;
  }

  private noteError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (message !== this.loggedError) {
      this.loggedError = message;
      this.options.log?.warn({ err: error }, "nearby mDNS failed");
    }
    this.mdnsError = message.slice(0, 200);
    if (this.published) {
      try {
        this.published.stop();
      } catch {
        // 已经坏了
      }
      this.published = undefined;
      this.publishedKey = "";
    }
    // 只停 mDNS：面板开着的话，按地址找照样进行
    this.stopMdnsBrowsing();
    const mdns = this.mdns;
    this.mdns = undefined;
    if (mdns) {
      mdns.socket.removeListener("response", this.onResponse);
      try {
        mdns.destroy();
      } catch {
        // 已经关了
      }
    }
    if (!this.retryTimer && !this.closed) {
      const delay = Math.min(NEARBY_RETRY_MS * 2 ** this.retryFailures, NEARBY_RETRY_MAX_MS);
      this.retryFailures += 1;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        if (this.closed || !this.mdnsError) return;
        this.mdnsError = undefined;
        this.applyVisibility();
        // 面板还开着：马上接着用 mDNS 找，不等它下一次轮询（最长 45 秒）
        if (this.active && !this.mdnsError) this.startMdnsBrowsing();
        this.emit({ type: "state", state: this.state() });
      }, delay);
      this.retryTimer.unref();
    }
    this.emit({ type: "state", state: this.state() });
  }

  /** 房主打开面板、改开关：不等退避，马上再试一次（清掉出错，下一步照常开套接字） */
  private retryMdnsNow(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryFailures = 0;
    this.mdnsError = undefined;
  }

  private ensureMdns(): NearbyMdns | undefined {
    if (this.mdns) return this.mdns;
    try {
      const host = normalizeIp(this.options.listenHost);
      const wildcard = host === "0.0.0.0" || host === "::" || host === "";
      this.mdns = this.mdnsFactory({
        ...(wildcard || host.includes(":") ? {} : { interface: host }),
        onError: (error) => this.noteError(error),
      });
      this.mdns.socket.on("response", this.onResponse);
      return this.mdns;
    } catch (error) {
      this.noteError(error);
      return undefined;
    }
  }

  /** 既不广播也不浏览时关掉套接字 */
  private releaseMdnsIfIdle(): void {
    if (!this.mdns || this.published || this.browsing || this.unpublishing) return;
    const mdns = this.mdns;
    this.mdns = undefined;
    mdns.socket.removeListener("response", this.onResponse);
    try {
      mdns.destroy();
    } catch {
      // 已经关了
    }
  }

  /* ----- 浏览 ----- */

  /**
   * 页面要看附近的人：开始（或延长）浏览，返回现在的名单。opened：面板刚打开（不是开着时的保活轮询），
   * 这时扫一遍本网段；开着时不再自动扫，要扫点「再扫一遍」
   */
  browse(options: { opened?: boolean } = {}): { peers: NearbyPeer[]; browsing: boolean } {
    // 只听 127.0.0.1：别的电脑连不上，找到了也发不了邀请；也不开套接字（Mac 上会弹本地网络权限）
    if (this.closed || this.loopback) return { peers: [], browsing: false };
    this.startBrowsing(this.options.browseIdleMs ?? NEARBY_BROWSE_IDLE_MS, options.opened);
    return { peers: this.peerList, browsing: this.active };
  }

  /** 开始（或延长）浏览：idleMs 内没人再要名单就停。从不在浏览到开始浏览、或者 opened，都扫一遍本网段 */
  private startBrowsing(idleMs: number, opened = false): void {
    clearTimeout(this.browseIdleTimer);
    this.browseIdleTimer = setTimeout(() => this.stopBrowsing(true), idleMs);
    this.browseIdleTimer.unref();
    const starting = !this.active;
    if (starting) {
      this.active = true;
      this.scannedAt = undefined;
      // 先排好重查再发第一次：第一次就发不出去时 noteError 只停 mDNS，按地址找照样每轮问一遍
      this.requeryTimer = setInterval(
        () => this.requery(),
        this.options.requeryMs ?? NEARBY_REQUERY_MS,
      );
      this.requeryTimer.unref();
      // 记住的先直接问，马上就出来
      this.probeKnown(true);
    }
    this.prune();
    // mDNS 出错了（没给本地网络权限一类）：面板刚打开、点刷新时马上再试一次（广播也跟着重开），之后等退避的时间
    // 自己重试，不要页面每轮询一次就新开一个套接字再报错。没出错也把退避清零：上次到点时面板关着、没再试过的话，
    // 次数还留着，下次出错会从上次的档位接着翻倍
    if (starting || opened) {
      if (this.mdnsError) {
        this.retryMdnsNow();
        this.applyVisibility();
      } else this.retryFailures = 0;
    }
    if (!this.mdnsError) this.startMdnsBrowsing();
    // 组播常被公司网络挡掉：每次打开面板都按地址扫一遍（组播通的话名单里用组播那条）
    if ((starting || opened) && !this.fullScanRunning()) void this.scan();
  }

  /** 在扫整遍：只扫手动加的那几段时不算，打开面板、点刷新还要扫整遍（新开的一遍会让那一遍停下） */
  private fullScanRunning(): boolean {
    return this.scanning && this.scanKind === "full";
  }

  private startMdnsBrowsing(): void {
    if (this.browsing) return;
    const mdns = this.ensureMdns();
    if (!mdns) return;
    this.browsing = true;
    this.query();
  }

  /** 每 15 秒：mDNS 再问一遍、去掉太久没回应的、按地址找到的再问一遍（不再整段扫） */
  private requery(): void {
    if (this.browsing) this.query();
    this.prune();
    this.probeKnown(false);
  }

  private query(): void {
    const mdns = this.mdns;
    mdns?.socket.query(SERVICE_NAME, "PTR", (error) => {
      if (!error) {
        // 发得出去：mDNS 好了，退避清零，下次再出错从 1 分钟算、照常记日志
        this.retryFailures = 0;
        this.loggedError = undefined;
        return;
      }
      // Mac 没给本地网络权限时就是这样：查询发不出去（send EHOSTUNREACH），套接字本身好好的。
      // 当成 mDNS 出错：面板写出原因和去哪里开权限，不然只会显示「附近没有找到」；1 分钟后自己再试
      if (this.mdns === mdns && !this.mdnsError) this.noteError(error);
    });
  }

  /** 面板关了：mDNS 和按地址找都停，名单清空 */
  private stopBrowsing(release = false): void {
    clearTimeout(this.browseIdleTimer);
    clearInterval(this.requeryTimer);
    this.browseIdleTimer = undefined;
    this.requeryTimer = undefined;
    if (!this.active) return;
    this.active = false;
    this.scanRun += 1;
    const wasScanning = this.scanning;
    this.scanning = false;
    this.wakeScanIdle();
    this.subnetQueue.clear();
    this.probed.clear();
    this.stopMdnsBrowsing();
    this.rebuildPeers();
    if (wasScanning) this.emitState();
    if (release) this.releaseMdnsIfIdle();
  }

  private stopMdnsBrowsing(): void {
    if (!this.browsing) return;
    this.browsing = false;
    this.instances.clear();
    this.rebuildPeers();
  }

  private handleResponse(packet: DnsPacket, rinfo: { address: string }): void {
    if (!this.browsing) return;
    const records = [...(packet.answers ?? []), ...(packet.additionals ?? [])];
    const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
    let changed = false;
    for (const ptr of records) {
      if (ptr.type !== "PTR" || !same(ptr.name, SERVICE_NAME) || typeof ptr.data !== "string")
        continue;
      const fqdn = ptr.data.toLowerCase();
      if (ptr.ttl === 0) {
        // 告别：马上去掉
        if (this.instances.delete(fqdn)) changed = true;
        continue;
      }
      const instance = this.instances.get(fqdn) ?? { fqdn, addresses: [], lastSeen: 0 };
      const srv = records.find((record) => record.type === "SRV" && same(record.name, fqdn));
      const txt = records.find((record) => record.type === "TXT" && same(record.name, fqdn));
      if (srv && srv.data && typeof srv.data === "object") {
        const data = srv.data as { port?: unknown; target?: unknown };
        if (typeof data.port === "number") instance.port = data.port;
        if (typeof data.target === "string") instance.target = data.target.toLowerCase();
      }
      if (txt) instance.txt = decodeTxt(txt.data);
      if (instance.target) {
        const addresses = records
          .filter(
            (record) =>
              record.type === "A" &&
              same(record.name, instance.target!) &&
              typeof record.data === "string",
          )
          .map((record) => record.data as string);
        if (addresses.length) instance.addresses = addresses;
      }
      instance.referer = rinfo.address;
      instance.lastSeen = this.now();
      this.instances.set(fqdn, instance);
      changed = true;
      // 只收到了指针，没带上 SRV / TXT：单独问一下
      if (!instance.txt || !instance.port) this.mdns?.socket.query(fqdn, "ANY");
    }
    if (changed) this.rebuildPeers();
  }

  /** 太久没回应的去掉 */
  private prune(): void {
    const cutoff = this.now() - (this.options.staleMs ?? NEARBY_STALE_MS);
    let changed = false;
    for (const [fqdn, instance] of this.instances) {
      if (instance.lastSeen < cutoff) {
        this.instances.delete(fqdn);
        changed = true;
      }
    }
    for (const [key, peer] of this.probed) {
      if (peer.lastSeen < cutoff) {
        this.probed.delete(key);
        changed = true;
      }
    }
    if (changed) this.rebuildPeers();
  }

  private rebuildPeers(): void {
    const interfaces = this.interfaces();
    const ranges = scanRanges(interfaces, this.specificListen());
    // 不在本机所在的网段里：页面上标「其他网段」，判断组播通不通时不算它。网段比 /22 大时只扫所在的 /24，
    // 同一个 /16 里别的 /24 也是本网段，按网卡真正的网段算。组播找到的不标：组播不过路由器，一定在本网段
    const lan = scanInterfaces(interfaces);
    const far = (address: string) =>
      ranges.length > 0 &&
      !inScanRanges(address, ranges) &&
      !lan.some((entry) => sameSubnet(entry.address, address, entry.netmask))
        ? { otherSubnet: true }
        : {};
    const byId = new Map<string, NearbyPeer>();
    const add = (peer: NearbyPeer) => {
      const existing = byId.get(peer.id);
      const rank = (item: NearbyPeer) => VIA_RANK[item.via ?? "mdns"];
      if (
        !existing ||
        rank(peer) < rank(existing) ||
        (rank(peer) === rank(existing) && existing.lastSeen < peer.lastSeen)
      )
        byId.set(peer.id, peer);
    };
    const changedId = (name: string, id: string) => {
      const seen = this.stored.seen[name.toLocaleLowerCase()];
      return seen && seen.id !== id ? { changedId: true } : {};
    };
    for (const instance of this.instances.values()) {
      if (!instance.txt || !instance.port) continue;
      const info = parsePeerTxt(instance.txt);
      if (!info || info.id === this.stored.id) continue;
      const address = pickPeerAddress(instance.addresses, instance.referer, interfaces);
      if (!address) continue;
      add({
        id: info.id,
        name: info.name,
        ...(info.user ? { user: info.user } : {}),
        ...(info.version ? { version: info.version } : {}),
        caps: info.caps,
        address,
        port: instance.port,
        lastSeen: new Date(instance.lastSeen).toISOString(),
        ...changedId(info.name, info.id),
        via: "mdns",
      });
      // 组播里看到的都在广播，也就是开着「让附近的人看到我」：能转告给别的网段的人
      this.noteVerified(
        {
          id: info.id,
          name: info.name,
          ...(info.user ? { user: info.user } : {}),
          ...(info.version ? { version: info.version } : {}),
          caps: info.caps,
          address,
          port: instance.port,
        },
        instance.lastSeen,
      );
    }
    for (const item of this.probed.values()) {
      if (item.id === this.stored.id) continue;
      add({
        id: item.id,
        name: item.name,
        ...(item.user ? { user: item.user } : {}),
        ...(item.version ? { version: item.version } : {}),
        caps: item.caps,
        address: item.address,
        port: item.port,
        lastSeen: new Date(item.lastSeen).toISOString(),
        ...changedId(item.name, item.id),
        via: item.via,
        ...far(item.address),
      });
    }
    // 按名单上大字显示的排：有用户名的按用户名，没有的按电脑名
    const peers = [...byId.values()].sort(
      (a, b) =>
        peerOrder.compare(a.user ?? a.name, b.user ?? b.name) ||
        peerOrder.compare(a.name, b.name) ||
        peerOrder.compare(a.id, b.id),
    );
    // 第一次见到的名字记下来，之后同名换了 ID 的标出来
    let seenChanged = false;
    for (const peer of peers) {
      const key = peer.name.toLocaleLowerCase();
      if (!this.stored.seen[key]) {
        this.stored.seen[key] = { id: peer.id, at: new Date(this.now()).toISOString() };
        seenChanged = true;
      }
    }
    if (seenChanged) {
      try {
        this.trimSeen();
      } catch (error) {
        // 写库出错（磁盘满、库被锁）：名单照样更新。这里常在 mDNS 回包、后台扫描里跑，抛出去没人接
        this.options.log?.warn({ err: error }, "nearby seen save failed");
      }
    }
    // 只是 lastSeen 变了不推
    const withoutSeen = (list: NearbyPeer[]) =>
      JSON.stringify(list.map((peer) => ({ ...peer, lastSeen: "" })));
    const serialized = withoutSeen(peers);
    const previous = withoutSeen(this.peerList);
    this.peerList = peers;
    if (serialized !== previous) this.emit({ type: "peers", peers });
  }

  private trimSeen(): void {
    const entries = Object.entries(this.stored.seen);
    if (entries.length > SEEN_LIMIT) {
      entries.sort((a, b) => b[1].at.localeCompare(a[1].at));
      this.stored.seen = Object.fromEntries(entries.slice(0, SEEN_LIMIT));
    }
    this.save();
  }

  /** 房主和这台打过交道（发过邀请、点了加入）：以后同名就认这个 ID */
  private trust(name: string, id: string): void {
    const key = name.toLocaleLowerCase();
    if (this.stored.seen[key]?.id === id) return;
    this.stored.seen[key] = { id, at: new Date(this.now()).toISOString() };
    this.trimSeen();
    this.rebuildPeers();
  }

  peers(): NearbyPeer[] {
    return this.peerList;
  }

  /* ----- 组播被挡时：按地址找 ----- */

  /** 回 hello、问别人时带上的自己：和 mDNS TXT 里的一样多 */
  private helloSelf(): NearbyHelloPeer {
    const version = this.options.version.slice(0, 32);
    return {
      id: this.stored.id,
      name: this.displayName,
      ...(this.stored.user ? { user: this.stored.user } : {}),
      ...(/^[\w.+-]{1,32}$/.test(version) ? { version } : {}),
      caps: this.caps(),
      port: this.options.port,
    };
  }

  /** 只听某个地址时从那个地址连出去 */
  private specificListen(): string | undefined {
    const listen = normalizeIp(this.options.listenHost);
    return listen && listen !== "0.0.0.0" && listen !== "::" ? listen : undefined;
  }

  /**
   * 问一个地址是不是开着「让附近的人看到我」的 SuperHive，是就放进名单。
   * 自己开着「让附近的人看到我」时带上自己，对方名单里也出现这一台。
   * peers、subnets 总是带上（空的也算）：表示认得转告，对方回答里会带它的名单和记住的网段。自己的名单、网段只在
   * share 时带（问的是已经问通过的 Hive；扫网段时问的多半不是 Hive，不往那些端口上发），自己关着
   * 「让附近的人看到我」时也不带。background：扫更多网段在后台问的，面板关着也记下找到过的人和网段，只是不上名单
   */
  private async probe(
    address: string,
    port: number,
    via: Probed["via"],
    timeoutMs: number,
    options: { share?: boolean; background?: boolean } = {},
  ): Promise<
    | { kind: "found"; peer: Probed; newSubnet?: true }
    | { kind: "self" }
    | { kind: "hidden" }
    | { kind: "unreachable"; timedOut?: true }
  > {
    const visible = this.visible && !this.loopback;
    const share = visible && options.share === true;
    const body = this.helloBody(
      {
        ...(visible ? { from: this.helloSelf() } : {}),
        peers: share ? this.relayList({ address, port }) : [],
      },
      share,
    );
    let result: NearbyHttpResult;
    try {
      result = await this.hello(this.target(address, port), body, timeoutMs);
    } catch (error) {
      return isTimeout(error) ? { kind: "unreachable", timedOut: true } : { kind: "unreachable" };
    }
    const reply = result.status === 200 ? nearbyHelloReplySchema.safeParse(result.body) : undefined;
    if (!reply?.success || reply.data.v !== NEARBY_PROTOCOL_VERSION) return { kind: "hidden" };
    if (reply.data.id === this.stored.id) return { kind: "self" };
    // 面板已经关了（问的路上）：不上名单，房主输入的除外（接口那边马上要用）；扫更多网段问到的照样记下来
    const listed = this.active || via === "address";
    if (this.closed || (!listed && !options.background)) return { kind: "hidden" };
    const peer: Probed = {
      id: reply.data.id,
      name: reply.data.name,
      ...(reply.data.user ? { user: reply.data.user } : {}),
      ...(reply.data.version ? { version: reply.data.version } : {}),
      caps: reply.data.caps,
      // 端口用我们连通的那个，不用对方报的
      address,
      port,
      lastSeen: this.now(),
      via,
    };
    let newSubnet = false;
    try {
      if (listed) this.noteProbed(peer);
      this.noteVerified(peer, peer.lastSeen);
      this.rememberPeer(peer, via === "address");
      newSubnet = this.rememberSubnet(address, port);
    } catch (error) {
      // 记名单、写库出错（磁盘满、库被锁）：这一台照样算问到了。扫描在后台跑，抛出去就是没人接的
      // rejection，整个 Server 会退出
      this.options.log?.warn({ err: error }, "nearby probe bookkeeping failed");
    }
    // 拉黑的那台转告来的名单、网段不看
    if (!this.isBlocked(peer.id, address)) {
      this.considerRelayed(reply.data.peers, address);
      this.considerRelayedSubnets(reply.data.subnets, address);
      this.noteWideHeard(reply.data.wide, reply.data.user ?? reply.data.name);
    }
    return newSubnet ? { kind: "found", peer, newSubnet: true } : { kind: "found", peer };
  }

  /* ----- 跨网段：记住认识的人所在的网段、互相转告 ----- */

  /** 问通过（或 mDNS 看到）的记下来，转告给别人用。只记私有网段的 IPv4 */
  private noteVerified(peer: Omit<NearbyRelayPeer, "at">, at: number): void {
    if (peer.id === this.stored.id || !subnetOf(peer.address)) return;
    this.verified.delete(peer.id);
    this.verified.set(peer.id, {
      id: peer.id,
      name: peer.name,
      ...(peer.user ? { user: peer.user } : {}),
      ...(peer.version ? { version: peer.version } : {}),
      caps: peer.caps.slice(0, 8),
      address: peer.address,
      port: peer.port,
      at,
    });
    while (this.verified.size > VERIFIED_MAX) {
      const oldest = this.verified.keys().next().value;
      if (oldest === undefined) break;
      this.verified.delete(oldest);
    }
  }

  /**
   * 转告给对方的名单：最近 RELAY_FRESH_MS 里问通过（或 mDNS 看到）的，最近的在前，不带对方自己、拉黑的；
   * 最多 RELAY_MAX 台、RELAY_BYTES 字节（老版本收 hello 限 4KB）
   */
  private relayList(exclude: { address: string; port?: number; id?: string }): NearbyRelayPeer[] {
    const now = this.now();
    const list: NearbyRelayPeer[] = [];
    let bytes = 2;
    for (const item of [...this.verified.values()].sort((a, b) => b.at - a.at)) {
      if (list.length >= RELAY_MAX || now - item.at > RELAY_FRESH_MS) break;
      if (item.id === exclude.id) continue;
      if (item.address === exclude.address && (exclude.port ?? item.port) === item.port) continue;
      if (this.isBlocked(item.id, item.address)) continue;
      const peer: NearbyRelayPeer = {
        id: item.id,
        name: item.name,
        ...(item.user ? { user: item.user } : {}),
        ...(item.version ? { version: item.version } : {}),
        caps: item.caps,
        address: item.address,
        port: item.port,
      };
      const size = Buffer.byteLength(JSON.stringify(peer)) + 1;
      if (bytes + size > RELAY_BYTES) break;
      bytes += size;
      list.push(peer);
    }
    return list;
  }

  /**
   * hello 请求体：share 时带上记住的网段和「扫完过整个网络」，不带时 subnets 给空的（表示认得，对方回答里带它的）。
   * 整个请求体按老版本的 4KB 上限算（HELLO_BODY_BUDGET）：网段排在名单后面，放不下的不带
   */
  private helloBody(
    base: { from?: NearbyHelloPeer; peers: NearbyRelayPeer[] },
    share: boolean,
  ): NearbyHelloPayload {
    const wide = share ? this.wideNote() : undefined;
    const head: NearbyHelloPayload = { ...base, subnets: [], ...(wide ? { wide } : {}) };
    if (!share) return head;
    const room = HELLO_BODY_BUDGET - Buffer.byteLength(JSON.stringify(head));
    return { ...head, subnets: this.relaySubnets(room) };
  }

  /** 转告出去的网段：自己见过有 Hive 的（转告来的不再往外传），最近见过的在前，最多 SUBNET_RELAY_MAX 个、bytes 字节 */
  private relaySubnets(bytes: number): NearbyRelaySubnet[] {
    const list: NearbyRelaySubnet[] = [];
    let used = 0;
    const own = this.liveSubnets()
      .filter((subnet) => !subnet.relayedBy)
      .sort((a, b) => b.at.localeCompare(a.at));
    for (const subnet of own) {
      if (list.length >= SUBNET_RELAY_MAX) break;
      const item = { net: subnet.net, at: subnet.at };
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (used + size > bytes) break;
      used += size;
      list.push(item);
    }
    return list;
  }

  /** 自己扫完过整个网络（一周以内）：hello 里转告给同事，同事面板上写「xx 扫过」 */
  private wideNote(): NearbyWideNote | undefined {
    const last = this.stored.wide;
    if (!last || last.status !== "done" || last.ranges.length === 0) return undefined;
    if (this.now() - Date.parse(last.endedAt) > WIDE_HEARD_KEEP_MS) return undefined;
    return { ranges: last.ranges, at: last.endedAt };
  }

  /**
   * 别人转告来的网段：只收私有网段的 /24、和本机某块参与扫描的网卡在同一个 /16 的；本网段、本机虚拟网卡所在的不收；
   * 一个月以前的、自己见过的（自己见过的为准）、不比记着的新的不收。一次最多看 SUBNET_RELAY_MAX 个；收下的标上
   * 来源，同一个来源最多 RELAYED_SUBNETS_PER_SOURCE 个、总共最多 RELAYED_SUBNETS_MAX 个。每次收下都要写库，
   * 同一个来源 10 分钟最多改 2 次、整个 Hive 每分钟最多改 30 次。source：转告的那台的 IP
   */
  private considerRelayedSubnets(list: readonly unknown[] | undefined, source: string): void {
    if (!list?.length || this.closed || this.loopback || !subnetOf(source)) return;
    try {
      const interfaces = this.interfaces();
      const ranges = scanRanges(interfaces, this.specificListen());
      const from = ranges[0]?.cidr;
      if (!from) return;
      const heads = new Set(ranges.map((range) => wideRangeOf(range.address)));
      const now = this.now();
      const live = this.liveSubnets();
      const accepted = new Map<string, RememberedSubnet>();
      for (const raw of list.slice(0, SUBNET_RELAY_MAX)) {
        const parsed = nearbyRelaySubnetSchema.safeParse(raw);
        if (!parsed.success) continue;
        const net = parsed.data.net;
        if (subnetOf(net) !== net || !heads.has(wideRangeOf(net))) continue;
        if (segmentCovered(net, ranges) || inVirtualNetwork(net.replace(/0$/, "1"), interfaces))
          continue;
        const at = Math.min(Date.parse(parsed.data.at), now);
        if (!Number.isFinite(at) || now - at >= SUBNET_KEEP_MS) continue;
        const existing = live.find((item) => item.net === net);
        if (existing && (!existing.relayedBy || Date.parse(existing.at) >= at)) continue;
        accepted.set(net, {
          net,
          from,
          at: new Date(at).toISOString(),
          ...(existing?.ports ? { ports: existing.ports } : {}),
          relayedBy: source,
        });
      }
      if (accepted.size === 0) return;
      if (!this.subnetRelayRate.take(source, now) || !this.subnetRelayRateTotal.take("*", now))
        return;
      this.stored.subnets = trimSubnets([
        ...this.stored.subnets.filter((item) => !accepted.has(item.net)),
        ...accepted.values(),
      ]);
      this.save();
    } catch (error) {
      // 写库出错：不影响 hello 本身
      this.options.log?.warn({ err: error }, "nearby relayed subnets failed");
    }
  }

  /**
   * 同事扫完过整个网络（hello 里的 wide）：是本机所在的 /16、一周以内、比记着的新才记，只留最新的一条。
   * 这是对方自己报的、没法证实（能发 hello 的都能报），只在面板上提一句，不影响扫哪些段。
   * by：同事的名字（他进 Hive 时填的，没有就是电脑名）
   */
  private noteWideHeard(note: NearbyWideNote | undefined, by: string): void {
    if (!note || this.closed) return;
    try {
      const now = this.now();
      const at = Math.min(Date.parse(note.at), now);
      if (!Number.isFinite(at) || now - at > WIDE_HEARD_KEEP_MS) return;
      const heads = new Set(
        scanRanges(this.interfaces(), this.specificListen()).map((range) =>
          wideRangeOf(range.address),
        ),
      );
      const range = note.ranges.find((item) => heads.has(item));
      if (!range) return;
      const previous = this.stored.wideHeard;
      if (previous && Date.parse(previous.at) >= at) return;
      if (!this.subnetRelayRateTotal.take("*", now)) return;
      this.stored.wideHeard = { range, at: new Date(at).toISOString(), by };
      this.save();
    } catch (error) {
      this.options.log?.warn({ err: error }, "nearby wide note failed");
    }
  }

  /**
   * 别人转告来的：不直接上名单，自己按地址问一遍 hello，问通了才列（via=relay）。面板开着才问；
   * 只问 relayTargetAllowed 认的地址；不问本机的任何地址、拉黑的、已经在名单里的；同一个 IP 10 分钟内只问一次
   * （最多问 RELAY_PORTS_PER_ADDRESS 个端口），整个 Hive 每分钟最多问 60 个，一次转告最多看 16 条。
   * relayer：转告的那一台的 IP
   */
  private considerRelayed(list: readonly unknown[] | undefined, relayer: string): void {
    if (!list?.length || !this.active || this.closed || this.loopback) return;
    const now = this.now();
    const interfaces = this.interfaces();
    const ranges = scanRanges(interfaces, this.specificListen());
    // 本机的地址一个端口都不问：别的端口上可能是本机别的服务
    const own = new Set(
      Object.values(interfaces)
        .flat()
        .map((entry) => (entry ? normalizeIp(entry.address) : undefined)),
    );
    for (const raw of list.slice(0, RELAY_MAX)) {
      const parsed = nearbyRelayPeerSchema.safeParse(raw);
      if (!parsed.success) continue;
      const peer = parsed.data;
      const target = parsePeerAddress(peer.address);
      if (!target || target.port !== undefined || !subnetOf(target.address)) continue;
      const address = target.address;
      if (peer.id === this.stored.id || own.has(address)) continue;
      if (!this.relayTargetAllowed(address, relayer, interfaces, ranges)) continue;
      // 转告的那一台自己已经在名单里了（下面按地址|端口跳过）；同一个 IP 上别的端口的是另一个 Hive，照样问
      if (this.isBlocked(peer.id, address)) continue;
      if (
        this.probed.has(`${address}|${peer.port}`) ||
        this.peerList.some((item) => item.id === peer.id)
      )
        continue;
      const checked = this.relayChecked.get(address);
      const fresh = checked !== undefined && now - checked.at < RELAY_RECHECK_MS;
      if (
        fresh &&
        (checked.ports.includes(peer.port) || checked.ports.length >= RELAY_PORTS_PER_ADDRESS)
      )
        continue;
      if (!this.relayRate.take("*", now)) break;
      this.relayChecked.delete(address);
      this.relayChecked.set(
        address,
        fresh
          ? { at: checked.at, ports: [...checked.ports, peer.port] }
          : { at: now, ports: [peer.port] },
      );
      void this.probe(address, peer.port, "relay", SCAN_TIMEOUT_MS * 2);
    }
    // 别让一直换地址的转告把表撑大：先去掉早就能再问的，还多就去掉最早的
    if (this.relayChecked.size > RELAY_CHECKED_MAX) {
      for (const [key, item] of this.relayChecked) {
        if (now - item.at >= RELAY_RECHECK_MS) this.relayChecked.delete(key);
      }
      while (this.relayChecked.size > RELAY_CHECKED_MAX) {
        const oldest = this.relayChecked.keys().next().value;
        if (oldest === undefined) break;
        this.relayChecked.delete(oldest);
      }
    }
  }

  /**
   * 转告来的地址去不去问：只问找同事会去的地方——本机所在的网段（网卡真正的网段，比扫的 /24 大也算）、和本机局域网
   * 地址在同一个 /16（192.168 除外，同 subnetInReach）、记住的还在用的网段、转告的那一台所在的 /24。
   * 本机虚拟网卡（容器网桥、虚拟机、VPN）所在的网段不问：那里是本机自己的容器和虚拟机，不是同事
   */
  private relayTargetAllowed(
    address: string,
    relayer: string,
    interfaces: Interfaces,
    ranges: readonly ScanRange[],
  ): boolean {
    const net = subnetOf(address);
    if (!net) return false;
    if (
      inScanRanges(address, ranges) ||
      scanInterfaces(interfaces).some((entry) => sameSubnet(entry.address, address, entry.netmask))
    )
      return true;
    if (inVirtualNetwork(address, interfaces)) return false;
    if (subnetOf(relayer) === net) return true;
    if (this.liveSubnets().some((item) => item.net === net && subnetInReach(item, ranges)))
      return true;
    const head = address.split(".").slice(0, 2).join(".");
    return (
      head !== "192.168" &&
      ranges.some((range) => range.address.split(".").slice(0, 2).join(".") === head)
    );
  }

  /** 记住的别的网段，过期的去掉（构造时还拿不到 Server 的时钟，用到时再清） */
  private liveSubnets(): RememberedSubnet[] {
    const now = this.now();
    this.stored.subnets = this.stored.subnets.filter(
      (item) => now - Date.parse(item.at) < SUBNET_KEEP_MS,
    );
    return this.stored.subnets;
  }

  /**
   * 平常扫记住的网段按什么顺序：换了网络的不扫；自己见过的在前、转告来的在后，各自最近见过的在前。
   * 一遍只扫前 SUBNETS_PER_SCAN 段（扫更多网段也就跳过这几段）
   */
  private scanSubnets(ranges: readonly ScanRange[]): RememberedSubnet[] {
    const live = this.liveSubnets().filter((subnet) => subnetInReach(subnet, ranges));
    const newest = (a: RememberedSubnet, b: RememberedSubnet) => b.at.localeCompare(a.at);
    return [
      ...live.filter((subnet) => !subnet.relayedBy).sort(newest),
      ...live.filter((subnet) => subnet.relayedBy).sort(newest),
    ];
  }

  /**
   * 认识的人不在本机扫的本网段里：记下他所在的 /24，以后打开面板时一起扫。最多 SUBNETS_MAX 段，按最近见到的留；
   * 隔一阵才写一次库。port 给了（我们自己问 hello 问通的端口）且不是 8787 就也记下，扫那一段时一起问；
   * 别人问过来时报的端口不记（报什么都行，记了就成了替他扫那一段的 22、445 一类端口），只记网段。
   * 一段最多记 SUBNET_PORTS_MAX 个端口，满了不换掉旧的：一直换端口的也只是那几个，不会每次都写库。
   * 返回这一段是不是刚记上的
   */
  private rememberSubnet(address: string, port?: number): boolean {
    const net = subnetOf(address);
    if (!net) return false;
    const ranges = scanRanges(this.interfaces(), this.specificListen());
    const from = ranges[0]?.cidr;
    if (!from || inScanRanges(address, ranges)) return false;
    const now = this.now();
    const existing = this.liveSubnets().find((item) => item.net === net);
    const known = existing?.ports ?? [];
    const newPort =
      port !== undefined &&
      port !== NEARBY_DEFAULT_PORT &&
      !known.includes(port) &&
      known.length < SUBNET_PORTS_MAX;
    if (
      existing &&
      existing.from === from &&
      !existing.relayedBy &&
      !newPort &&
      now - Date.parse(existing.at) < SUBNET_TOUCH_MS
    )
      return false;
    const ports = newPort ? [...known, port!] : known;
    // 转告来的那一段自己也见到人了：从此算自己见过的
    const entry: RememberedSubnet = {
      net,
      from,
      at: new Date(now).toISOString(),
      ...(ports.length ? { ports } : {}),
    };
    this.stored.subnets = trimSubnets([
      ...this.stored.subnets.filter((item) => item.net !== net),
      entry,
    ]);
    this.save();
    return !existing || Boolean(existing.relayedBy);
  }

  /**
   * 记住的别的网段里下一段要问的：按 scanSubnets 的顺序（自己最近见过的先问，转告来的在后），skip 里的（这一遍扫过的）
   * 跳过；每段问 8787 和在那一段见过的端口。only 给了就只看那几段。
   * 本网段比 /24 小（10.0.0.10/26）时，记住的 10.0.0.0/24 有一块就是本网段：那一块扫本网段时问过了，只问剩下的
   */
  private nextSubnet(
    skip: ReadonlySet<string>,
    only?: ReadonlySet<string>,
  ): { net: string; jobs: Array<{ address: string; port: number }> } | undefined {
    const interfaces = this.interfaces();
    const ranges = scanRanges(interfaces, this.specificListen());
    const own = new Set(scanInterfaces(interfaces).map((entry) => entry.address));
    for (const subnet of this.scanSubnets(ranges)) {
      if (skip.has(subnet.net) || (only !== undefined && !only.has(subnet.net))) continue;
      const base = toNumber(ipv4Octets(subnet.net)!);
      const ports = [...new Set([NEARBY_DEFAULT_PORT, ...(subnet.ports ?? [])])];
      const jobs: Array<{ address: string; port: number }> = [];
      for (let host = 1; host < 255; host += 1) {
        const address = fromNumber(base + host);
        if (own.has(address) || inScanRanges(address, ranges)) continue;
        for (const port of ports) jobs.push({ address, port });
      }
      // 整段都在本网段里（以前在别的网段时记下的、现在搬过来了）：不用再扫
      if (jobs.length > 0) return { net: subnet.net, jobs };
    }
    return undefined;
  }

  private noteProbed(peer: Probed): void {
    const key = `${peer.address}|${peer.port}`;
    this.probed.delete(key);
    this.probed.set(key, peer);
    // 同一个 IP 上最多几台、总共最多几台：先去掉最早的
    const sameAddress = [...this.probed.keys()].filter((other) =>
      other.startsWith(`${peer.address}|`),
    );
    for (const other of sameAddress.slice(0, -PROBED_PER_ADDRESS)) this.probed.delete(other);
    while (this.probed.size > PROBED_MAX) {
      const oldest = this.probed.keys().next().value;
      if (oldest === undefined) break;
      this.probed.delete(oldest);
    }
    this.rebuildPeers();
  }

  /** 按地址找到过的记下来，下次打开面板先直接问；隔一阵才写一次库 */
  private rememberPeer(
    peer: { id: string; name: string; address: string; port: number },
    manual: boolean,
  ): void {
    const now = this.now();
    const index = this.stored.known.findIndex((item) => item.id === peer.id);
    const existing = index >= 0 ? this.stored.known[index] : undefined;
    if (
      existing &&
      existing.name === peer.name &&
      existing.address === peer.address &&
      existing.port === peer.port &&
      (existing.manual || !manual) &&
      now - Date.parse(existing.at) < KNOWN_TOUCH_MS
    )
      return;
    const entry: KnownPeer = {
      id: peer.id,
      name: peer.name,
      address: peer.address,
      port: peer.port,
      at: new Date(now).toISOString(),
      ...(manual || existing?.manual ? { manual: true } : {}),
    };
    this.stored.known = trimKnown([
      ...this.stored.known.filter((item) => item.id !== peer.id),
      entry,
    ]);
    this.save();
  }

  /**
   * 已经按地址找到的再问一遍，确认还在（每 15 秒）；withKnown：连记住的一起问（只在打开面板时，
   * 走了的、换了地址的不用每 15 秒白问一遍）。不在本机网段、也不在记住的别的网段里的只问房主输入过的
   * （换了网络，以前网段的地址问了也是白问）。问已经问通过的那几台时带上转告名单
   */
  private probeKnown(withKnown: boolean): void {
    if (!this.active || this.closed) return;
    const interfaces = this.interfaces();
    const targets = new Map<
      string,
      { address: string; port: number; via: Probed["via"]; share: boolean }
    >();
    for (const item of this.probed.values()) {
      targets.set(`${item.address}|${item.port}`, {
        address: item.address,
        port: item.port,
        // 对方自己报上来的，我们连通了就算按地址找到的
        via: item.via === "hello" ? "scan" : item.via,
        share: item.via !== "hello",
      });
    }
    // 一个月没见的忘掉（构造时还拿不到 Server 的时钟，在这里清）
    const now = this.now();
    this.stored.known = this.stored.known.filter(
      (item) => now - Date.parse(item.at) < KNOWN_KEEP_MS,
    );
    const ranges = scanRanges(interfaces, this.specificListen());
    const reach = new Set(
      this.liveSubnets()
        .filter((subnet) => subnetInReach(subnet, ranges))
        .map((subnet) => subnet.net),
    );
    for (const item of withKnown ? this.stored.known : []) {
      const key = `${item.address}|${item.port}`;
      if (targets.has(key)) continue;
      if (
        !item.manual &&
        !localAddressFor(item.address, interfaces, { physicalOnly: true }) &&
        !reach.has(subnetOf(item.address) ?? "")
      )
        continue;
      targets.set(key, {
        address: item.address,
        port: item.port,
        via: item.manual ? "address" : "scan",
        share: false,
      });
    }
    for (const target of targets.values()) {
      void this.probe(target.address, target.port, target.via, SCAN_TIMEOUT_MS * 2, {
        share: target.share,
      });
    }
  }

  /** 页面点「再扫一遍」：正在扫就不重复扫（扫的时候页面上没有这个按钮）。返回现在是不是在扫 */
  scanNow(): boolean {
    if (this.closed || this.loopback) return false;
    // 点刷新和刚打开面板一样：mDNS 出错的话不等退避，马上再试（人可能刚去系统设置里给了权限）
    this.startBrowsing(this.options.browseIdleMs ?? NEARBY_BROWSE_IDLE_MS, true);
    if (!this.fullScanRunning()) void this.scan();
    return this.scanning;
  }

  /**
   * 按地址挨个问本网段，再问记住的别的网段：找到一台推一次名单；面板关了就停。不会 reject（在后台跑，没人接）。
   * 本网段第一遍等超时的，问完再慢慢问一遍（见 SCAN_RETRY_TIMEOUT_MS）；别的网段只问一遍（原因见下面）。
   * kind=subnets：房主刚手动加了别的网段的一台，本网段刚扫过，只扫 subnetQueue 里的那几段
   */
  private async scan(kind: "full" | "subnets" = "full"): Promise<void> {
    const run = ++this.scanRun;
    this.scanning = true;
    this.scanKind = kind;
    // 整遍会扫到所有记住的网段，排着的不用再单独扫
    if (kind === "full") this.subnetQueue.clear();
    try {
      this.emitState();
      const addresses =
        kind === "subnets" ? [] : scanTargets(this.interfaces(), this.specificListen());
      const ports = [...new Set([this.options.port, NEARBY_DEFAULT_PORT])];
      type Job = { address: string; port: number };
      const jobs: Job[] = addresses.flatMap((address) => ports.map((port) => ({ address, port })));
      const timedOut: number[] = [];
      // 再问的那一遍：问完了几个、其中有几个不是又等超时（问到了、被拒了，说明这个网络会回话）
      let retried = 0;
      let retryAnswered = 0;
      // first：本网段第一遍，等超时的记下来；retry：那些再问一遍，等久一点、同时问的少一点；subnets：记住的别的网段
      const sweep = async (list: Job[], mode: "first" | "retry" | "subnets") => {
        let next = 0;
        const worker = async () => {
          while (next < list.length && this.scanRun === run && !this.closed) {
            if (mode === "retry" && retried >= SCAN_RETRY_PROBE && retryAnswered === 0) return;
            const index = next;
            next += 1;
            const job = list[index]!;
            // 问之前它已经找到了（对方也在扫、问到了我们；转告来的问通了；记住的先问到了）：不用再问
            if (mode !== "first" && this.probed.has(`${job.address}|${job.port}`)) continue;
            const result = await this.probe(
              job.address,
              job.port,
              "scan",
              mode === "retry" ? SCAN_RETRY_TIMEOUT_MS : SCAN_TIMEOUT_MS,
            );
            const slow = result.kind === "unreachable" && result.timedOut;
            if (mode === "first" && slow) timedOut.push(index);
            if (mode === "retry") {
              retried += 1;
              if (!slow) retryAnswered += 1;
            }
          }
        };
        const concurrency = mode === "retry" ? SCAN_RETRY_CONCURRENCY : SCAN_CONCURRENCY;
        await Promise.all(
          Array.from({ length: Math.min(concurrency, list.length) }, () => worker()),
        );
      };
      if (jobs.length > 0) await sweep(jobs, "first");
      // 还是离自己近的先问，最多问 SCAN_RETRY_MAX 个
      timedOut.sort((a, b) => a - b);
      if (timedOut.length > 0 && this.scanRun === run && !this.closed)
        await sweep(
          timedOut.slice(0, SCAN_RETRY_MAX).map((index) => jobs[index]!),
          "retry",
        );
      // 记住的别的网段：本网段问完再扫，名单先出本网段和记住的人。跨网段时本机只 ARP 网关，开着的电脑由路由器
      // 转过去，1 秒内就拒绝或回 hello；没人的地址第二遍等 3 秒也一样等不到（2026-12 在公司网络上测：
      // 10.253.212.0/24 一下子问 128 个、等 1.5 秒和 32 个、等 3 秒问到的一样多），所以只问一遍
      // 一段一段地挑：扫的路上新记上的（房主手动加的、转告来问通的）这一遍也扫到。一遍最多扫 SUBNETS_PER_SCAN 段
      // （最近见过的先扫，转告来的排在自己见过的后面）：「扫更多网段」以后记住的有几十段，不每次都全扫一遍
      const swept = new Set<string>();
      while (this.scanRun === run && !this.closed && swept.size < SUBNETS_PER_SCAN) {
        const next = this.nextSubnet(swept, kind === "subnets" ? this.subnetQueue : undefined);
        if (!next) break;
        swept.add(next.net);
        this.subnetQueue.delete(next.net);
        await sweep(next.jobs, "subnets");
      }
      if (this.scanRun === run && kind === "subnets") this.subnetQueue.clear();
    } catch (error) {
      this.options.log?.warn({ err: error }, "nearby scan failed");
    } finally {
      // 中途面板关了：stopBrowsing 已经收拾好了
      if (this.scanRun === run && !this.closed) {
        this.scanning = false;
        this.scannedAt = this.now();
        this.wakeScanIdle();
        try {
          this.emitState();
        } catch {
          // 推给页面出错不影响下一遍
        }
      }
    }
  }

  /* ----- 扫更多网段（rd-mini #1158） ----- */

  /** 现在在扫的、或者点了会扫的那几块（10.253.0.0/16） */
  private wideRanges(): string[] {
    return [
      ...new Set(
        scanRanges(this.interfaces(), this.specificListen()).map((range) =>
          wideRangeOf(range.address),
        ),
      ),
    ];
  }

  /** 给页面看的扫更多网段：在扫的这一遍，或者上一次的结果（重启以后也在）；同事最近扫过同一个网络的也带上 */
  private wideView(): NearbyWideScan {
    const running = this.wide;
    const last = this.stored.wide;
    const ranges = running?.ranges ?? this.wideRanges();
    const heard = this.stored.wideHeard;
    const heardNewer =
      heard &&
      ranges.includes(heard.range) &&
      this.now() - Date.parse(heard.at) <= WIDE_HEARD_KEEP_MS &&
      (!last || Date.parse(heard.at) > Date.parse(last.endedAt))
        ? { heard: { by: heard.by, at: heard.at, range: heard.range } }
        : {};
    if (running)
      return {
        status: "running",
        ranges,
        total: running.total,
        done: running.done,
        found: running.found.size,
        // 平常的扫描在跑时各个 worker 都停在 scanIdle 等（见 runWide），这时不说「正在扫哪一段」，页面写「等这个
        // 网段先扫完」；平常的扫描开始、扫完都会推一次状态，扫完那次就又带上接着扫的那一段
        ...(running.current && !this.scanning ? { current: running.current } : {}),
        startedAt: new Date(running.startedAt).toISOString(),
        ...heardNewer,
      };
    if (!last) return { status: "idle", ranges, ...heardNewer };
    return {
      status: last.status,
      ranges,
      total: last.total,
      done: last.done,
      found: last.found,
      startedAt: last.startedAt,
      endedAt: last.endedAt,
      nextAt: new Date(Date.parse(last.endedAt) + NEARBY_WIDE_COOLDOWN_MS).toISOString(),
      ...heardNewer,
    };
  }

  /**
   * 房主点「扫更多网段」：在后台挨个问本机所在的整个 /16（见 wideScanPlan），面板关了也不停。正在扫就只回现在的状态，
   * 不新开；扫完或停下后 NEARBY_WIDE_COOLDOWN_MS 内不能再开。平常（打开面板、点刷新）就会扫的本网段和最近见过的
   * SUBNETS_PER_SCAN 段跳过
   */
  startWideScan(): NearbyState {
    if (this.closed || this.loopback)
      throw new HiveError("NEARBY_LOOPBACK", serverText("error.nearby.loopback"));
    if (this.wide) return this.state();
    const now = this.now();
    const last = this.stored.wide;
    const nextAt = last ? Date.parse(last.endedAt) + NEARBY_WIDE_COOLDOWN_MS : 0;
    if (now < nextAt)
      throw new HiveError(
        "NEARBY_WIDE_COOLDOWN",
        serverText("error.nearby.wide.cooldown", {
          minutes: Math.max(1, Math.ceil((nextAt - now) / 60_000)),
        }),
      );
    const interfaces = this.interfaces();
    const ranges = scanRanges(interfaces, this.specificListen());
    const skip = new Set(
      this.scanSubnets(ranges)
        .slice(0, SUBNETS_PER_SCAN)
        .map((subnet) => subnet.net),
    );
    const plan = wideScanPlan(interfaces, { only: this.specificListen(), skip });
    if (plan.segments.length === 0)
      throw new HiveError("NEARBY_WIDE_NOTHING", serverText("error.nearby.wide.nothing"));
    const run = ++this.wideRun;
    this.wide = {
      ranges: plan.ranges,
      total: plan.segments.length,
      done: 0,
      found: new Set(),
      // 第一次推之前就写上从哪一段开始（runWide 里拿到第一段时也是它），页面不会先闪一下「等这个网段先扫完」
      current: plan.segments[0]!,
      startedAt: now,
    };
    this.emitWideNow();
    void this.runWide(run, plan.segments);
    return this.state();
  }

  /** 点「停止」：扫到一半的记成停下了，也算 10 分钟。已经发出去的那几个问完照样记下来（最多等 1.5 秒） */
  stopWideScan(): NearbyState {
    this.finishWide("stopped");
    return this.state();
  }

  /** 一段里要问的：每个地址（不问本机的、本网段里的）问本机端口、8787 和在那一段见过的端口 */
  private segmentJobs(net: string): Array<{ address: string; port: number }> {
    const interfaces = this.interfaces();
    const ranges = scanRanges(interfaces, this.specificListen());
    const own = new Set(scanInterfaces(interfaces).map((entry) => entry.address));
    const remembered = this.stored.subnets.find((subnet) => subnet.net === net);
    const ports = [
      ...new Set([this.options.port, NEARBY_DEFAULT_PORT, ...(remembered?.ports ?? [])]),
    ];
    const base = toNumber(ipv4Octets(net)!);
    const jobs: Array<{ address: string; port: number }> = [];
    for (let host = 1; host < 255; host += 1) {
      const address = fromNumber(base + host);
      if (own.has(address) || inScanRanges(address, ranges)) continue;
      for (const port of ports) jobs.push({ address, port });
    }
    return jobs;
  }

  /**
   * 后台一段一段地问：和扫记住的网段一样 128 个一起问、每个等 1.5 秒、只问一遍。各段接着问，不等上一段的
   * 最后几个超时；平常的扫描在跑时先停下来等它（别两边一起把网络打满）。一段问完 done 加一，进度最多每秒推一次。
   * 不会 reject（在后台跑，没人接）
   */
  private async runWide(run: number, segments: readonly string[]): Promise<void> {
    const wide = this.wide!;
    const alive = () => this.wideRun === run && !this.closed;
    let next = 0;
    let jobs: Array<{ address: string; port: number }> = [];
    let jobIndex = 0;
    let net = "";
    /** 每段还没问完的 */
    const left = new Map<string, number>();
    const segmentDone = () => {
      wide.done += 1;
      this.emitWideProgress();
    };
    const take = () => {
      while (jobIndex >= jobs.length) {
        if (next >= segments.length) return undefined;
        net = segments[next]!;
        next += 1;
        jobs = this.segmentJobs(net);
        jobIndex = 0;
        wide.current = net;
        this.emitWideProgress();
        if (jobs.length === 0) segmentDone();
        else left.set(net, jobs.length);
      }
      jobIndex += 1;
      return { job: jobs[jobIndex - 1]!, net };
    };
    const worker = async () => {
      for (;;) {
        while (alive() && this.scanning) await this.scanIdle();
        if (!alive()) return;
        const item = take();
        if (!item) return;
        try {
          const already = this.probed.get(`${item.job.address}|${item.job.port}`);
          if (already) wide.found.add(already.id);
          else {
            const result = await this.probe(
              item.job.address,
              item.job.port,
              "scan",
              SCAN_TIMEOUT_MS,
              {
                background: true,
              },
            );
            if (result.kind === "found" && alive()) {
              wide.found.add(result.peer.id);
              this.emitWideProgress();
            }
          }
        } finally {
          const remaining = (left.get(item.net) ?? 1) - 1;
          if (remaining > 0) left.set(item.net, remaining);
          else {
            left.delete(item.net);
            if (alive()) segmentDone();
          }
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, () => worker()));
    } catch (error) {
      this.options.log?.warn({ err: error }, "nearby wide scan failed");
    }
    if (alive()) this.finishWide(wide.done >= wide.total ? "done" : "stopped");
  }

  /** 扫完、停下、Hive 退出：结果存下来（重启以后照样显示、照样算 10 分钟），马上推一次 */
  private finishWide(status: "done" | "stopped"): void {
    const wide = this.wide;
    if (!wide) return;
    this.wide = undefined;
    this.wideRun += 1;
    clearTimeout(this.wideEmitTimer);
    this.wideEmitTimer = undefined;
    this.stored.wide = {
      status,
      ranges: wide.ranges,
      total: wide.total,
      done: wide.done,
      found: wide.found.size,
      startedAt: new Date(wide.startedAt).toISOString(),
      endedAt: new Date(this.now()).toISOString(),
    };
    // 在等平常的扫描扫完的那几个 worker：叫醒，它们看到停了就退出
    this.wakeScanIdle();
    try {
      this.save();
    } catch (error) {
      this.options.log?.warn({ err: error }, "nearby wide scan save failed");
    }
    if (!this.closed) this.emitWideNow();
  }

  /** 扫更多网段开始、结束：马上推，攒着的进度不用再推 */
  private emitWideNow(): void {
    clearTimeout(this.wideEmitTimer);
    this.wideEmitTimer = undefined;
    this.lastWideEmit = this.now();
    this.emitState();
  }

  /** 扫更多网段的进度：最多每 NEARBY_WIDE_PROGRESS_MS 推一次，中间变了的攒到下一次 */
  private emitWideProgress(): void {
    if (this.wideEmitTimer || this.closed) return;
    const wait = this.lastWideEmit + NEARBY_WIDE_PROGRESS_MS - this.now();
    if (wait <= 0) {
      this.lastWideEmit = this.now();
      this.emitState();
      return;
    }
    this.wideEmitTimer = setTimeout(() => {
      this.wideEmitTimer = undefined;
      if (this.closed) return;
      this.lastWideEmit = this.now();
      this.emitState();
    }, wait);
    this.wideEmitTimer.unref();
  }

  /** 等平常的扫描扫完（面板关了、扫完、Hive 退出、扫更多网段停了都会叫醒；叫醒以后自己再看一眼还在不在扫） */
  private scanIdle(): Promise<void> {
    if (!this.scanning || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.scanIdleWaiters.add(resolve));
  }

  private wakeScanIdle(): void {
    const waiters = [...this.scanIdleWaiters];
    this.scanIdleWaiters.clear();
    for (const wake of waiters) wake();
  }

  /**
   * POST /api/nearby/hello（不登录）：别的 Hive 按地址来问。开着「让附近的人看到我」才回，回的和 mDNS TXT 一样多；
   * 带了 from 就把对方放进名单（一边找到就够）。拉黑的当作接口不存在
   */
  receiveHello(request: OfferRequest): { status: number; body: Record<string, unknown> } {
    const notFound = { status: 404, body: { code: "NOT_FOUND" } };
    if (this.closed || this.loopback || !this.visible) return notFound;
    const source = directPeerSource(request);
    if (!source) return { status: 403, body: { code: "NEARBY_FORBIDDEN" } };
    const now = this.now();
    if (!this.helloRate.take(source, now) || !this.helloRateTotal.take("*", now))
      return { status: 429, body: { code: "NEARBY_RATE_LIMITED" } };
    const body = nearbyHelloPayloadSchema.safeParse(request.body ?? {});
    if (!body.success) return { status: 400, body: { code: "INVALID" } };
    const from = body.data.from;
    if (this.isBlocked(from?.id ?? "", source)) return notFound;
    if (from && from.id !== this.stored.id) {
      this.noteProbed({
        id: from.id,
        name: from.name,
        ...(from.user ? { user: from.user } : {}),
        ...(from.version ? { version: from.version } : {}),
        caps: from.caps,
        address: source,
        port: from.port,
        lastSeen: now,
        via: "hello",
      });
      // 别的网段的人问过来了（他记住了我们这一段、或者手动加了我们）：他那一段以后也扫。只记网段，他报的端口
      // 不记，等我们自己问通了再记（见 rememberSubnet）
      try {
        this.rememberSubnet(source);
      } catch (error) {
        this.options.log?.warn({ err: error }, "nearby subnet save failed");
      }
    }
    // 对方转告的：面板开着才去问，问通了才列（拉黑的上面已经回了 404）。网段先过滤再记下；「扫完过整个网络」要报了自己才认
    this.considerRelayed(body.data.peers, source);
    this.considerRelayedSubnets(body.data.subnets, source);
    if (from) this.noteWideHeard(body.data.wide, from.user ?? from.name);
    const wide = body.data.subnets !== undefined ? this.wideNote() : undefined;
    return {
      status: 200,
      body: {
        v: NEARBY_PROTOCOL_VERSION,
        ...this.helloSelf(),
        // 对方带了 peers（空的也算）才回名单：老版本不认，不给它多发
        ...(body.data.peers !== undefined
          ? {
              peers: this.relayList(
                from ? { address: source, port: from.port, id: from.id } : { address: source },
              ),
            }
          : {}),
        // 网段也一样：对方带了 subnets 才回
        ...(body.data.subnets !== undefined
          ? { subnets: this.relaySubnets(SUBNET_REPLY_BYTES), ...(wide ? { wide } : {}) }
          : {}),
      },
    };
  }

  /**
   * 房主输入对方的地址：问一下，是开着的 SuperHive 就放进名单并记住。没写端口时先问本机的端口、再问 8787
   */
  async addPeer(raw: string): Promise<NearbyPeer> {
    if (this.loopback) throw new HiveError("NEARBY_LOOPBACK", serverText("error.nearby.loopback"));
    const parsed = parsePeerAddress(raw);
    if (!parsed)
      throw new HiveError("NEARBY_ADDRESS_INVALID", serverText("error.nearby.address.invalid"));
    const own = new Set(
      Object.values(this.interfaces())
        .flat()
        .map((entry) => entry?.address),
    );
    if (
      (own.has(parsed.address) || parsed.address.startsWith("127.")) &&
      (parsed.port === undefined || parsed.port === this.options.port)
    )
      throw new HiveError("NEARBY_ADDRESS_SELF", serverText("error.nearby.address.self"));
    this.startBrowsing(this.options.browseIdleMs ?? NEARBY_BROWSE_IDLE_MS);
    const ports = parsed.port
      ? [parsed.port]
      : [...new Set([this.options.port, NEARBY_DEFAULT_PORT])];
    let hidden = false;
    for (const port of ports) {
      const result = await this.probe(parsed.address, port, "address", HTTP_TIMEOUT_MS);
      // 加的是别的网段的人：那一段马上扫一遍，他那个网段的其他人也出来。正在扫整遍的话那一遍会接着扫到它；
      // 正在只扫前面手动加的那几段的话排在后面
      if (result.kind === "found" && result.newSubnet && this.active && !this.fullScanRunning()) {
        this.subnetQueue.add(subnetOf(result.peer.address)!);
        if (!this.scanning) void this.scan("subnets");
      }
      if (result.kind === "found")
        return (
          this.peerList.find((peer) => peer.id === result.peer.id) ?? {
            id: result.peer.id,
            name: result.peer.name,
            caps: result.peer.caps,
            address: result.peer.address,
            port: result.peer.port,
            lastSeen: new Date(result.peer.lastSeen).toISOString(),
            via: "address",
          }
        );
      if (result.kind === "self")
        throw new HiveError("NEARBY_ADDRESS_SELF", serverText("error.nearby.address.self"));
      if (result.kind === "hidden") hidden = true;
    }
    const shown = parsed.port ? `${parsed.address}:${parsed.port}` : parsed.address;
    throw hidden
      ? new HiveError(
          "NEARBY_ADDRESS_HIDDEN",
          serverText("error.nearby.address.hidden", { address: shown }),
        )
      : new HiveError(
          "NEARBY_ADDRESS_UNREACHABLE",
          serverText("error.nearby.address.unreachable", { address: shown }),
        );
  }

  /* ----- 发邀请 ----- */

  /**
   * 建一条定向邀请推给附近的这台 Hive。createInvite 由调用方建（核对房间、写库）；送不到时撤销，
   * 免得一条没人知道的链接还能用
   */
  async sendOffer(
    /** allowInvite 老调用方不给，按关；showFiles 不给按开（和邀请弹窗的默认一样） */
    request: Omit<SendNearbyOfferRequest, "allowInvite" | "showFiles"> & {
      allowInvite?: boolean;
      showFiles?: boolean;
      peerId: string;
    },
    actions: {
      createInvite(input: {
        roomId: string;
        expiresInMinutes: number | null;
        allowAgents: boolean;
        showTrace: boolean;
        showFiles: boolean;
        allowInvite: boolean;
        maxUses: number;
        redeemBefore: string;
        sentTo: { id: string; name: string };
      }): { invite: Invite; token: string };
      revokeInvite(id: string): void;
    },
  ): Promise<{ invite: Invite }> {
    if (this.loopback) throw new HiveError("NEARBY_LOOPBACK", serverText("error.nearby.loopback"));
    const peer = this.peerList.find((item) => item.id === request.peerId);
    if (!peer) throw new HiveError("NEARBY_PEER_GONE", serverText("error.nearby.peerGone"));
    if (!peer.caps.includes("invite"))
      throw new HiveError(
        "NEARBY_PEER_NO_INVITES",
        serverText("error.nearby.peerNoInvites", { name: peerTitle(peer) }),
      );
    const created = actions.createInvite({
      roomId: request.roomId,
      expiresInMinutes: request.expiresInMinutes,
      allowAgents: request.allowAgents,
      showTrace: request.showTrace,
      showFiles: request.showFiles ?? true,
      allowInvite: request.allowInvite ?? false,
      maxUses: 1,
      redeemBefore: new Date(this.now() + NEARBY_REDEEM_WINDOW_MS).toISOString(),
      // 邀请列表里写「发给 xx」：对方报了用户名就写用户名，没有写电脑名
      sentTo: { id: peer.id, name: peerTitle(peer) },
    });
    const listen = normalizeIp(this.options.listenHost);
    const specific = listen && listen !== "0.0.0.0" && listen !== "::" ? listen : undefined;
    let result: NearbyHttpResult;
    try {
      result = await this.http.postOffer(
        { address: peer.address, port: peer.port, ...(specific ? { localAddress: specific } : {}) },
        (localAddress) => ({
          fromId: this.stored.id,
          fromName: this.displayName,
          ...(request.inviter &&
          request.inviter.length <= 32 &&
          /^[\p{L}\p{N}_.-]+$/u.test(request.inviter)
            ? { inviter: request.inviter }
            : {}),
          inviteUrl: `http://${urlHost(localAddress || specific || localAddressFor(peer.address, this.interfaces()) || "127.0.0.1")}:${this.options.port}/#${request.roomId}?invite=${created.token}`,
        }),
      );
    } catch {
      actions.revokeInvite(created.invite.id);
      throw new HiveError(
        "NEARBY_UNREACHABLE",
        serverText("error.nearby.unreachable", { name: peerTitle(peer), address: peer.address }),
      );
    }
    if (result.status !== 202) {
      actions.revokeInvite(created.invite.id);
      throw new HiveError(
        "NEARBY_REFUSED",
        serverText("error.nearby.refused", {
          name: peerTitle(peer),
          status: String(result.status),
        }),
      );
    }
    this.trust(peer.name, peer.id);
    this.rememberPeer(peer, false);
    return { invite: created.invite };
  }

  /* ----- 收邀请 ----- */

  /** 收不收：开着「让附近的人看到我」和「收邀请」，Server 不是只听本机 */
  private get accepting(): boolean {
    return this.visible && this.stored.acceptOffers && !this.loopback;
  }

  private isBlocked(id: string, address: string): boolean {
    return this.stored.blocked.some((item) => item.id === id || item.address === address);
  }

  /** POST /api/nearby/offers；返回要回的状态码和内容 */
  async receiveOffer(
    request: OfferRequest,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const notFound = { status: 404, body: { code: "NOT_FOUND" } };
    if (this.closed || !this.accepting) return notFound;
    const check = checkOfferRequest(request);
    if (!check.ok) return { status: check.status, body: { code: check.code, text: check.text } };
    // 拉黑的当作接口不存在
    if (this.isBlocked(check.fromId, check.source)) return notFound;
    if (check.fromId === this.stored.id) return { status: 400, body: { code: "INVALID" } };
    const now = this.now();
    // 已经挂着、或者房主处理过的同一条：回的和新收下的一样，对方看不出差别
    if (this.known(check.token, now)) return { status: 202, body: { ok: true } };
    const rateLimited = {
      status: 429,
      body: { code: "NEARBY_RATE_LIMITED", text: serverText("error.nearby.offer.rateLimited") },
    };
    const pendingFromSource = [...this.offers.values()].filter(
      (offer) => offer.address === check.source,
    ).length;
    if (pendingFromSource >= PENDING_PER_SOURCE || this.offers.size >= PENDING_TOTAL)
      return rateLimited;
    // 回查之前先限次数：不能借这个接口让这台 Hive 不停地往外发请求
    if (!this.offerRate.take(check.source, now) || !this.offerRateTotal.take("*", now))
      return rateLimited;

    const unverified = {
      status: 422,
      body: { code: "NEARBY_UNVERIFIED", text: serverText("error.nearby.offer.unverified") },
    };
    let preview: NearbyHttpResult;
    try {
      preview = await this.http.previewInvite(check.origin, check.token);
    } catch {
      return unverified;
    }
    const body = preview.body as
      | {
          roomId?: unknown;
          roomName?: unknown;
          expiresAt?: unknown;
          state?: unknown;
          redeemBefore?: unknown;
        }
      | undefined;
    if (
      preview.status !== 200 ||
      !body ||
      body.state !== "valid" ||
      body.roomId !== check.roomId ||
      !(
        body.expiresAt === null ||
        (typeof body.expiresAt === "string" && Number.isFinite(Date.parse(body.expiresAt)))
      )
    )
      return unverified;
    if (this.closed || !this.accepting) return notFound;
    // 等回查的时候可能已经有同一条进来了，甚至已经被处理掉
    if (this.known(check.token, this.now())) return { status: 202, body: { ok: true } };

    const roomName = typeof body.roomName === "string" ? cleanRoomName(body.roomName) : undefined;
    const expiresAt = body.expiresAt as string | null;
    const deadlines = [now + NEARBY_REDEEM_WINDOW_MS];
    if (typeof body.redeemBefore === "string" && Number.isFinite(Date.parse(body.redeemBefore)))
      deadlines.push(Date.parse(body.redeemBefore));
    if (expiresAt) deadlines.push(Date.parse(expiresAt));
    const dismissAt = Math.max(now + 1_000, Math.min(...deadlines));
    const redeemBefore =
      typeof body.redeemBefore === "string" ? Date.parse(body.redeemBefore) : Number.NaN;
    const seen = this.stored.seen[check.fromName.toLocaleLowerCase()];
    const id = randomUUID();
    const offer: PendingOffer = {
      id,
      fromId: check.fromId,
      fromName: check.fromName,
      ...(check.inviter ? { inviter: check.inviter } : {}),
      address: check.source,
      roomId: check.roomId,
      ...(roomName ? { roomName } : {}),
      expiresAt,
      dismissAt: new Date(dismissAt).toISOString(),
      receivedAt: new Date(now).toISOString(),
      url: `${check.origin}/#${check.roomId}?invite=${check.token}`,
      ...(seen && seen.id !== check.fromId ? { changedId: true } : {}),
      token: check.token,
      timer: setTimeout(() => this.removeOffer(id), dismissAt - now),
      forgetAt: Number.isFinite(redeemBefore) ? Math.max(redeemBefore, dismissAt) : dismissAt,
    };
    offer.timer.unref();
    this.offers.set(id, offer);
    this.emitOffers();
    return { status: 202, body: { ok: true } };
  }

  /** 这条链接是不是正挂着、或者处理过还没到忘掉的时候 */
  private known(token: string, now: number): boolean {
    for (const [key, until] of this.handled) if (until <= now) this.handled.delete(key);
    return (
      this.handled.has(token) || [...this.offers.values()].some((offer) => offer.token === token)
    );
  }

  private remember(offer: PendingOffer): void {
    if (offer.forgetAt <= this.now()) return;
    this.handled.set(offer.token, offer.forgetAt);
    while (this.handled.size > HANDLED_MAX) {
      const oldest = this.handled.keys().next().value;
      if (oldest === undefined) break;
      this.handled.delete(oldest);
    }
  }

  listOffers(): NearbyOffer[] {
    return [...this.offers.values()]
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
      .map(offerView);
  }

  private emitOffers(): void {
    this.emit({ type: "offers", offers: this.listOffers() });
  }

  private removeOffer(id: string): boolean {
    const offer = this.offers.get(id);
    if (!offer) return false;
    clearTimeout(offer.timer);
    this.offers.delete(id);
    this.emitOffers();
    return true;
  }

  /** 房主处理掉一条：加入（accepted，以后同名就认这个 ID）或忽略 */
  resolveOffer(id: string, action: "accept" | "dismiss" | "block"): NearbyOffer {
    const offer = this.offers.get(id);
    if (!offer)
      throw new HiveError("NEARBY_OFFER_NOT_FOUND", serverText("error.nearby.offerNotFound"));
    const view = offerView(offer);
    // 加入、忽略过的同一条链接再推过来不再弹（拉黑的整台都当接口不存在）
    this.remember(offer);
    if (action === "accept") this.trust(offer.fromName, offer.fromId);
    if (action === "block") {
      this.block({ id: offer.fromId, name: offer.fromName, address: offer.address }, id);
    }
    this.removeOffer(id);
    return view;
  }

  /**
   * 不再接收这台的邀请和申请：按 Hive ID 加 IP 记下来，它挂着的其余邀请一起去掉、申请一起拒掉。
   * keepOfferId 是房主正在处理的那条邀请，由调用方自己去掉
   */
  private block(peer: { id: string; name: string; address: string }, keepOfferId?: string): void {
    this.stored.blocked = [
      ...this.stored.blocked.filter((item) => item.id !== peer.id && item.address !== peer.address),
      { ...peer, at: new Date(this.now()).toISOString() },
    ].slice(-100);
    this.save();
    const fromPeer = (item: { fromId: string; address: string }) =>
      item.fromId === peer.id || item.address === peer.address;
    let offersChanged = false;
    for (const other of [...this.offers.values()]) {
      if (other.id !== keepOfferId && fromPeer(other)) {
        clearTimeout(other.timer);
        this.offers.delete(other.id);
        offersChanged = true;
      }
    }
    if (offersChanged && keepOfferId === undefined) this.emitOffers();
    let knocksChanged = false;
    for (const knock of this.knocks.values()) {
      if (knock.state === "pending" && fromPeer(knock)) {
        this.settleKnock(knock, { status: "rejected" });
        knocksChanged = true;
      }
    }
    if (knocksChanged) this.emitKnocks();
    this.emit({ type: "state", state: this.state() });
  }

  /* ----- 申请加入：申请人这边（替页面去敲门） ----- */

  /** 连这台用的目标：只听某块网卡时从那块网卡连出去 */
  private target(address: string, port: number): NearbyTarget {
    const listen = normalizeIp(this.options.listenHost);
    const specific = listen && listen !== "0.0.0.0" && listen !== "::" ? listen : undefined;
    return { address, port, ...(specific ? { localAddress: specific } : {}) };
  }

  /**
   * 向附近的这台申请加入：对方收下后回配对码，之后在后台长轮询结果，有了结果经 outgoing 事件推给房主页面。
   * 同一台还在等的那条先撤回（对方也只让同一个 IP 挂一条）
   */
  async sendKnock(
    request: SendNearbyKnockRequest & { peerId: string },
  ): Promise<NearbyOutgoingKnock> {
    if (this.loopback) throw new HiveError("NEARBY_LOOPBACK", serverText("error.nearby.loopback"));
    const peer = this.peerList.find((item) => item.id === request.peerId);
    if (!peer) throw new HiveError("NEARBY_PEER_GONE", serverText("error.nearby.peerGone"));
    if (!peer.caps.includes("knock"))
      throw new HiveError(
        "NEARBY_PEER_NO_KNOCKS",
        serverText("error.nearby.peerNoKnocks", { name: peerTitle(peer) }),
      );
    for (const other of [...this.outgoing.values()]) {
      if (other.peerId === peer.id && other.status === "pending") this.dropOutgoing(other);
    }
    const target = this.target(peer.address, peer.port);
    let result: NearbyHttpResult;
    try {
      result = await this.knockHttp.postKnock(target, {
        fromId: this.stored.id,
        fromName: this.displayName,
        name: request.name,
        wantAgents: request.wantAgents,
      });
    } catch {
      throw new HiveError(
        "NEARBY_UNREACHABLE",
        serverText("error.nearby.unreachable", { name: peerTitle(peer), address: peer.address }),
      );
    }
    if (result.status === 429)
      throw new HiveError(
        "NEARBY_KNOCK_BUSY",
        serverText("error.nearby.knock.busy", { name: peerTitle(peer) }),
      );
    if (result.status !== 201)
      throw new HiveError(
        "NEARBY_REFUSED",
        serverText("error.nearby.knock.refused", {
          name: peerTitle(peer),
          status: String(result.status),
        }),
      );
    const receipt = nearbyKnockReceiptSchema.safeParse(result.body);
    if (!receipt.success)
      throw new HiveError(
        "NEARBY_REFUSED",
        serverText("error.nearby.knock.badReply", { name: peerTitle(peer) }),
      );
    if (this.closed) throw new HiveError("NEARBY_PEER_GONE", serverText("error.nearby.peerGone"));
    const now = this.now();
    // 对方说的作废时间不全信：最多等 10 分钟
    const expiresAt = Math.min(Date.parse(receipt.data.expiresAt), now + 2 * NEARBY_KNOCK_TTL_MS);
    const knock: OutgoingKnock = {
      id: randomUUID(),
      peerId: peer.id,
      peerName: peer.name,
      ...(peer.user ? { peerUser: peer.user } : {}),
      address: peer.address,
      name: request.name,
      wantAgents: request.wantAgents,
      code: receipt.data.code,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      remoteId: receipt.data.knockId,
      secret: receipt.data.secret,
      port: peer.port,
      ...(target.localAddress ? { localAddress: target.localAddress } : {}),
    };
    this.outgoing.set(knock.id, knock);
    this.rememberPeer(peer, false);
    this.trimOutgoing();
    this.emitOutgoing();
    void this.follow(knock);
    return outgoingView(knock);
  }

  listOutgoing(): NearbyOutgoingKnock[] {
    return [...this.outgoing.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(outgoingView);
  }

  /** 页面撤回还在等的申请，或者关掉已经有结果的那条 */
  dismissOutgoing(id: string): void {
    const knock = this.outgoing.get(id);
    if (!knock)
      throw new HiveError("NEARBY_KNOCK_NOT_FOUND", serverText("error.nearby.knockNotFound"));
    this.dropOutgoing(knock);
    this.emitOutgoing();
  }

  private dropOutgoing(knock: OutgoingKnock): void {
    clearTimeout(knock.timer);
    this.outgoing.delete(knock.id);
    // 还在等的告诉对方撤回，对方房主的卡片跟着消失；送不到也没关系，5 分钟后自己作废
    if (knock.status === "pending") {
      void this.knockHttp
        .withdrawKnock(
          {
            address: knock.address,
            port: knock.port,
            ...(knock.localAddress ? { localAddress: knock.localAddress } : {}),
          },
          knock.remoteId,
          knock.secret,
        )
        .catch(() => undefined);
    }
  }

  private trimOutgoing(): void {
    while (this.outgoing.size > OUTGOING_MAX) {
      const list = [...this.outgoing.values()];
      const oldest = list.find((item) => item.status !== "pending") ?? list[0]!;
      this.dropOutgoing(oldest);
    }
  }

  private emitOutgoing(): void {
    this.emit({ type: "outgoing", knocks: this.listOutgoing() });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
    });
  }

  /** 在后台长轮询对方，直到批准、拒绝、作废，或者页面撤回 */
  private async follow(knock: OutgoingKnock): Promise<void> {
    const target: NearbyTarget = {
      address: knock.address,
      port: knock.port,
      ...(knock.localAddress ? { localAddress: knock.localAddress } : {}),
    };
    const live = () =>
      !this.closed && this.outgoing.get(knock.id) === knock && knock.status === "pending";
    while (live()) {
      // 过了作废时间还没结果（对方重启了、一直连不上）：当对方没有回应
      if (this.now() > Date.parse(knock.expiresAt) + NEARBY_KNOCK_RETRY_MS) {
        this.finishOutgoing(knock, { status: "expired" });
        return;
      }
      const started = this.now();
      let result: NearbyHttpResult | undefined;
      try {
        result = await this.knockHttp.pollKnock(target, knock.remoteId, knock.secret);
      } catch {
        result = undefined;
      }
      if (!live()) return;
      // 对方不认这条了（重启、作废后取过结果）：当没有回应
      if (result?.status === 404) {
        this.finishOutgoing(knock, { status: "expired" });
        return;
      }
      const parsed =
        result?.status === 200 ? nearbyKnockStatusSchema.safeParse(result.body) : undefined;
      if (!parsed?.success || parsed.data.status === "pending") {
        // 连不上、回得不对，或者对方没挂住就回了 pending：等一会儿再问，别空转
        if (!parsed?.success || this.now() - started < 1_000)
          await this.sleep(NEARBY_KNOCK_RETRY_MS);
        continue;
      }
      this.finishOutgoing(knock, parsed.data);
      return;
    }
  }

  private finishOutgoing(knock: OutgoingKnock, status: NearbyKnockStatus): void {
    if (status.status === "approved") {
      // 链接只能指向我们连的那台：不能借批准把人带到第三方
      const link = parseNearbyInviteUrl(status.inviteUrl);
      if (!link || link.host !== normalizeIp(knock.address) || link.port !== knock.port) {
        this.options.log?.warn({ peer: knock.peerId }, "nearby knock approved with a foreign link");
        knock.status = "expired";
      } else {
        knock.status = "approved";
        knock.url = `http://${urlHost(link.host)}:${link.port}/#${link.roomId}?invite=${link.token}`;
        knock.allowAgents = status.allowAgents;
        if (status.rooms) knock.rooms = status.rooms;
        this.trust(knock.peerName, knock.peerId);
      }
    } else if (status.status !== "pending") {
      knock.status = status.status;
    }
    clearTimeout(knock.timer);
    knock.timer = setTimeout(() => {
      if (this.outgoing.get(knock.id) !== knock) return;
      this.outgoing.delete(knock.id);
      this.emitOutgoing();
    }, OUTGOING_KEEP_MS);
    knock.timer.unref();
    this.emitOutgoing();
  }

  /* ----- 申请加入：房主这边 ----- */

  /** 收不收申请：开着「让附近的人看到我」和「允许别人申请加入」，Server 不是只听本机 */
  private get acceptingKnocks(): boolean {
    return this.visible && this.stored.acceptKnocks && !this.loopback;
  }

  /** POST /api/nearby/knocks；返回要回的状态码和内容 */
  receiveKnock(request: KnockRequest): { status: number; body: Record<string, unknown> } {
    const notFound = { status: 404, body: { code: "NOT_FOUND" } };
    if (this.closed || !this.acceptingKnocks) return notFound;
    const source = directPeerSource(request);
    if (!source)
      return {
        status: 403,
        body: { code: "NEARBY_FORBIDDEN", text: serverText("error.nearby.knock.forbidden") },
      };
    const invalid = {
      status: 400,
      body: { code: "INVALID", text: serverText("error.request.invalid") },
    };
    const body = nearbyKnockPayloadSchema.safeParse(request.body);
    // 对方连的是本机哪个地址；拿不到时用和对方同一个网段的那块网卡
    const localAddress =
      (request.localAddress && normalizeIp(request.localAddress)) ||
      localAddressFor(source, this.interfaces()) ||
      "";
    if (!body.success || !localAddress || isLoopbackHost(localAddress)) return invalid;
    // 拉黑的当作接口不存在
    if (this.isBlocked(body.data.fromId, source)) return notFound;
    if (body.data.fromId === this.stored.id) return invalid;
    const now = this.now();
    const rateLimited = {
      status: 429,
      body: { code: "NEARBY_RATE_LIMITED", text: serverText("error.nearby.knock.rateLimited") },
    };
    const pending = [...this.knocks.values()].filter((knock) => knock.state === "pending");
    // 同一台重新申请（改了名字、面板关了又开）：换掉它原来那条。同一个 IP 上别的 Hive 只能等
    const previous = pending.find((knock) => knock.address === source);
    if (previous && previous.fromId !== body.data.fromId) return rateLimited;
    if (!previous && pending.length >= KNOCKS_PENDING_TOTAL) return rateLimited;
    if (!this.knockRate.take(source, now) || !this.knockRateTotal.take("*", now))
      return rateLimited;
    if (previous) this.settleKnock(previous, { status: "expired" });

    const seen = this.stored.seen[body.data.fromName.toLocaleLowerCase()];
    const id = randomUUID();
    const expiresAt = now + NEARBY_KNOCK_TTL_MS;
    const knock: IncomingKnock = {
      id,
      fromId: body.data.fromId,
      fromName: body.data.fromName,
      address: source,
      name: body.data.name,
      wantAgents: body.data.wantAgents,
      code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      receivedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      ...(seen && seen.id !== body.data.fromId ? { changedId: true } : {}),
      secret: randomBytes(32).toString("base64url"),
      localAddress,
      state: "pending",
      timer: setTimeout(() => {
        if (knock.state === "pending") {
          this.settleKnock(knock, { status: "expired" });
          this.emitKnocks();
        }
      }, NEARBY_KNOCK_TTL_MS),
      waiters: new Set(),
    };
    knock.timer.unref();
    this.knocks.set(id, knock);
    this.emitKnocks();
    const receipt: NearbyKnockReceipt = {
      knockId: id,
      secret: knock.secret,
      code: knock.code,
      expiresAt: knock.expiresAt,
    };
    return { status: 201, body: receipt };
  }

  /** 找到申请人自己的那条：来源 IP 和 secret 都要对得上；对不上的和不存在一样 */
  private lookupKnock(
    request: KnockLookup,
  ):
    | { ok: true; knock: IncomingKnock }
    | { ok: false; status: number; body: Record<string, unknown> } {
    if (this.closed) return { ok: false, status: 404, body: { code: "NOT_FOUND" } };
    const source = directPeerSource(request);
    if (!source)
      return {
        ok: false,
        status: 403,
        body: { code: "NEARBY_FORBIDDEN", text: serverText("error.nearby.knock.forbidden") },
      };
    const knock = this.knocks.get(request.id);
    if (!knock || knock.address !== source || !sameSecret(knock.secret, request.secret))
      return { ok: false, status: 404, body: { code: "NOT_FOUND" } };
    return { ok: true, knock };
  }

  /**
   * GET /api/nearby/knocks/:id：还没处理就挂着，最多 20 秒；有了结果，2 分钟内带对 secret 能重复取
   * （回包在路上丢了，申请人再问一次还拿得到）
   */
  async pollKnock(
    request: KnockLookup,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const found = this.lookupKnock(request);
    if (!found.ok) return { status: found.status, body: found.body };
    const { knock } = found;
    if (knock.state === "pending" && knock.waiters.size >= KNOCK_WAITERS_MAX)
      return { status: 200, body: { status: "pending" } };
    if (knock.state === "pending") {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          knock.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, NEARBY_KNOCK_POLL_MS);
        timer.unref();
        knock.waiters.add(wake);
      });
    }
    if (this.closed) return { status: 404, body: { code: "NOT_FOUND" } };
    if (knock.state === "pending") return { status: 200, body: { status: "pending" } };
    // 等的时候被撤回、到点删掉了
    if (this.knocks.get(knock.id) !== knock) return { status: 404, body: { code: "NOT_FOUND" } };
    // 取到了：链接已经交出去，到点删掉时不再撤销邀请
    knock.delivered = true;
    return { status: 200, body: knock.result ?? { status: "expired" } };
  }

  /** DELETE /api/nearby/knocks/:id：申请人撤回，房主的卡片跟着消失 */
  withdrawKnock(request: KnockLookup): { status: number; body: Record<string, unknown> } {
    const found = this.lookupKnock(request);
    if (!found.ok) return { status: found.status, body: found.body };
    const { knock } = found;
    const pending = knock.state === "pending";
    if (pending) this.settleKnock(knock, { status: "expired" });
    // 撤回的人不会再来取结果
    this.dropKnock(knock);
    if (pending) this.emitKnocks();
    return { status: 200, body: { ok: true } };
  }

  listKnocks(): NearbyKnock[] {
    return [...this.knocks.values()]
      .filter((knock) => knock.state === "pending")
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
      .map(knockView);
  }

  private emitKnocks(): void {
    this.emit({ type: "knocks", knocks: this.listKnocks() });
  }

  /** 有了结果：叫醒正在等的长轮询，留一会儿等申请人来取，取走或到点就删 */
  private settleKnock(knock: IncomingKnock, result: NearbyKnockStatus): void {
    knock.state = result.status === "pending" ? "expired" : result.status;
    knock.result = result;
    clearTimeout(knock.timer);
    knock.timer = setTimeout(() => this.dropKnock(knock), NEARBY_KNOCK_RESULT_MS);
    knock.timer.unref();
    for (const wake of [...knock.waiters]) wake();
  }

  /** 删掉一条；批准了却一直没人来取的，把那条邀请也撤销 */
  private dropKnock(knock: IncomingKnock): void {
    clearTimeout(knock.timer);
    if (this.knocks.get(knock.id) === knock) this.knocks.delete(knock.id);
    if (knock.inviteId && knock.revokeInvite && !knock.delivered) {
      try {
        knock.revokeInvite(knock.inviteId);
      } catch {
        // 已经撤销了
      }
    }
  }

  /**
   * 房主批准：建一条只能用一次、30 分钟内兑换、只能用申请时那个名字的定向邀请，roomIds 第一个是链接里的房间，
   * 其余的兑换时一起加上。createInvite 由调用方建（核对房间、名字有没有被占）
   */
  approveKnock(
    id: string,
    input: Omit<ApproveNearbyKnockRequest, "allowInvite" | "showFiles"> & {
      allowInvite?: boolean;
      showFiles?: boolean;
    },
    actions: {
      createInvite(input: {
        roomId: string;
        alsoRoomIds: string[];
        expiresInMinutes: number | null;
        allowAgents: boolean;
        showTrace: boolean;
        showFiles: boolean;
        allowInvite: boolean;
        maxUses: number;
        redeemBefore: string;
        sentTo: { id: string; name: string };
        forUsername: string;
      }): { invite: Invite; token: string };
      revokeInvite(id: string): void;
    },
  ): { invite: Invite } {
    const knock = this.knocks.get(id);
    if (!knock || knock.state !== "pending")
      throw new HiveError("NEARBY_KNOCK_NOT_FOUND", serverText("error.nearby.knockNotFound"));
    const roomIds = [...new Set(input.roomIds)];
    const created = actions.createInvite({
      roomId: roomIds[0]!,
      alsoRoomIds: roomIds.slice(1),
      expiresInMinutes: input.expiresInMinutes,
      allowAgents: input.allowAgents,
      showTrace: input.showTrace,
      showFiles: input.showFiles ?? true,
      allowInvite: input.allowInvite ?? false,
      maxUses: 1,
      redeemBefore: new Date(this.now() + NEARBY_REDEEM_WINDOW_MS).toISOString(),
      // 「发给 xx」写申请人的名字（批准的就是这个名字），不写对方的电脑名
      sentTo: { id: knock.fromId, name: knock.name },
      forUsername: knock.name,
    });
    this.settleKnock(knock, {
      status: "approved",
      inviteUrl: `http://${urlHost(knock.localAddress)}:${this.options.port}/#${roomIds[0]}?invite=${created.token}`,
      allowAgents: input.allowAgents,
      rooms: roomIds.length,
    });
    // 申请人一直没来取（面板关了、网断了）：链接没交出去，撤销掉
    knock.inviteId = created.invite.id;
    knock.revokeInvite = actions.revokeInvite;
    this.trust(knock.fromName, knock.fromId);
    this.emitKnocks();
    return { invite: created.invite };
  }

  /** 房主拒绝；block=不再接收这台的申请和邀请 */
  rejectKnock(id: string, block = false): NearbyKnock {
    const knock = this.knocks.get(id);
    if (!knock || knock.state !== "pending")
      throw new HiveError("NEARBY_KNOCK_NOT_FOUND", serverText("error.nearby.knockNotFound"));
    const view = knockView(knock);
    this.settleKnock(knock, { status: "rejected" });
    if (block) this.block({ id: knock.fromId, name: knock.fromName, address: knock.address });
    this.emitKnocks();
    return view;
  }
}

/** 对方给的房间名：只当显示用的文字，去掉控制字符、截短 */
function cleanRoomName(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return cleaned ? Array.from(cleaned).slice(0, 80).join("") : undefined;
}
