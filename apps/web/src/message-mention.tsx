import { createContext, useContext, type ReactNode } from "react";
import type { Participant } from "@superhive/protocol";
import { AvatarGlyph, avatarHueStyle } from "./avatar";

/** 只在已发送的正文里提供。成员变更时只更新提及，不重新解析整段 Markdown。 */
export const MentionMembers = createContext<ReadonlyMap<string, Participant> | undefined>(
  undefined,
);

export function MessageMention({ name, children }: { name: string; children: ReactNode }) {
  const members = useContext(MentionMembers);
  if (!members) return <mark>{children}</mark>;
  const member = members.get(name.toLocaleLowerCase());
  return (
    <mark className="message-mention">
      {member && (
        <span
          className={`mention-avatar ${member.type}`}
          style={member.type === "human" ? avatarHueStyle(member.username) : undefined}
          aria-hidden="true"
        >
          <AvatarGlyph
            type={member.type}
            name={member.username}
            avatar={member.avatar}
            provider={member.provider}
            decorative
          />
        </span>
      )}
      {children}
    </mark>
  );
}
