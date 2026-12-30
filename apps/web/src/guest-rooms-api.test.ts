import { describe, expect, it } from "vitest";
import { sanitizeGuestServers } from "./guest-rooms-api";

const base = {
  origin: "http://10.0.0.2:8787",
  host: "10.0.0.2:8787",
  rooms: [{ id: "design", name: "设计评审", unread: true }],
  status: "ok",
  addedAt: "2026-12-15T06:00:00.000Z",
};

describe("sanitizeGuestServers：本机 Hive 回的别人的服务器", () => {
  it("编号、档位、@ 条数、飞书开关照本机 Hive 给的留着", () => {
    expect(
      sanitizeGuestServers([
        { ...base, key: "6c67d0d5187e", tier: "basic", mentions: 2, pushMentions: false },
      ]),
    ).toEqual([
      {
        ...base,
        key: "6c67d0d5187e",
        tier: "basic",
        mentions: 2,
        pushMentions: false,
      },
    ]);
  });

  it("还没看的 @ 在哪几个房间（mentionRooms）照留，不像房间 ID 的、重复的去掉", () => {
    const [server] = sanitizeGuestServers([
      { ...base, key: "6c67d0d5187e", mentions: 2, mentionRooms: ["design", "design", "../x", 3] },
    ]);
    expect(server?.mentionRooms).toEqual(["design"]);
    expect(sanitizeGuestServers([base])[0]).not.toHaveProperty("mentionRooms");
  });

  it("本机 Hive 比网页旧、没报编号和开关：编号是空串（不能用本机界面打开），开关当开着，这一行照样列", () => {
    expect(sanitizeGuestServers([base])).toEqual([{ ...base, key: "", pushMentions: true }]);
  });

  it("编号格式不对、不认识的档位、@ 条数不是非负整数的，都不要这一项，整行照样列", () => {
    const [server] = sanitizeGuestServers([
      { ...base, key: "../../etc", tier: "super", mentions: -1, pushMentions: "no" },
    ]);
    expect(server).toEqual({ ...base, key: "", pushMentions: true });
    expect(sanitizeGuestServers([{ ...base, key: "6C67D0D5187E", mentions: 1.5 }])[0]).toEqual({
      ...base,
      key: "",
      pushMentions: true,
    });
  });

  it("房间里的子会话摘要照留，规范 UUID、去重并丢弃非法条目", () => {
    const subId = "11111111-2222-4333-8444-55555555555A";
    const [server] = sanitizeGuestServers([
      {
        ...base,
        key: "6c67d0d5187e",
        rooms: [
          {
            id: "design",
            name: "设计评审",
            unread: true,
            sessions: [
              {
                id: "main",
                title: "ignored",
                archived: false,
                firstSeq: 0,
                latestSeq: 5,
                unread: false,
              },
              {
                id: subId,
                title: "子话题",
                archived: false,
                firstSeq: 6,
                latestSeq: 9,
                unread: true,
              },
              {
                id: subId.toLowerCase(),
                title: "重复",
                archived: false,
                firstSeq: 6,
                latestSeq: 9,
                unread: false,
              },
              {
                id: "../bad",
                title: "非法",
                archived: false,
                firstSeq: 0,
                latestSeq: 0,
                unread: false,
              },
            ],
          },
        ],
      },
    ]);
    expect(server?.rooms[0]?.sessions).toEqual([
      { id: "main", title: "", archived: false, firstSeq: 0, latestSeq: 5, unread: false },
      {
        id: subId.toLowerCase(),
        title: "子话题",
        archived: false,
        firstSeq: 6,
        latestSeq: 9,
        unread: true,
      },
    ]);
  });
});
