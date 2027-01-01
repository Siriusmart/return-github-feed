---
title: "Email: let agents search and send email"
description: Connect QQ Mail, NetEase Mail, or Gmail to your rooms. Agents search and read email, sending needs your approval, and new email arrives as a room notice.
---

## What it's for

The email connector links your mailbox to rooms. One mailbox can serve several rooms, or all of your rooms:

- Agents in its rooms can search and read email when you ask, for example "anything important today?" or "what did Wang's email say?". Reading doesn't mark anything as read.
- Agents can draft new emails and replies for you, but never send them directly: an Allow / Deny request listing the recipients, subject, and full text exactly as they'll be sent appears in the room first, and the server only sends the email after you approve it.
- When unread email piles up, you can mark the whole inbox as read in one go from Connectors, or ask an agent to do it. Marking the whole inbox needs your approval, and you can undo it.
- When new email arrives, a "📬 New email" notice is posted in the notice room you chose, under your name, and pushed to your Feishu or WeChat if you've connected one. The notice doesn't wake any agent; @ an agent and ask it to read the email if you want it handled.

This is different from [Feishu (Lark) and WeChat](/en/guides/im/): IM is a channel for messaging rooms and getting pushes on your phone, while the email connector lets agents use your mailbox. Room messages are never sent to your mailbox. The same **Connectors** panel also links public GitHub repositories to track GitHub Actions runs.

## Connect

1. Turn on IMAP/SMTP in your mailbox settings and create an authorization code:
   - QQ Mail: on the web, go to Settings → Account & Security → Security settings, turn on the IMAP/SMTP service, and generate an authorization code.
   - NetEase Mail (163, 126, yeah.net and so on): on the web, go to Settings → POP3/SMTP/IMAP, turn on IMAP/SMTP, and add an authorization code.
   - Gmail: turn on 2-Step Verification for your Google account, then create an app password. Google Workspace addresses work too.
2. As the room owner, open the room that should use the mailbox, click **Connectors** (the plug icon in the toolbar at the bottom of the left sidebar), pick QQ Mail, NetEase Mail, or Gmail under **Email**, and enter the address and authorization code. The QQ Mail card only accepts qq.com and foxmail.com addresses, and tells you right away if you enter another provider's address.
3. The server signs in to check both incoming and outgoing mail and reports a wrong code immediately. Once connected, the current room can use the mailbox and new email notices are posted there.

The authorization code isn't your sign-in password. It's stored encrypted on the Hive Server and can read and send email for that mailbox. Delete it in your mailbox settings to revoke access immediately; the web app will then show "Update the authorization code". The same happens if the data folder was moved or `im-secret.key` is missing and the saved code can't be decrypted. Enter the code again; the available rooms and notice setting are kept.

## Rooms and new email notices

On the mailbox's card under **Connected** in the Connectors panel you can change:

- **Available in**: add or remove rooms that can use the mailbox, or choose all rooms. Agents in other rooms don't get the email tools.
- **New email notices**: choose which room gets the notices (it's added to the available rooms automatically), or **Don't notify** to only check email when you ask an agent. To remove the notice room from the available rooms, pick a different notice room first.

Only email that arrives after connecting is announced. After a disconnect or a server restart it picks up where it left off without repeating notices, and several emails arriving at once are combined into one notice that lists only senders and subjects. Emails an agent sent to yourself aren't announced. Notices count as unread, but they don't wake any agent, including the lead agent.

The sender, subject, and snippet in a notice come from outside, so the web app shows them as plain text: no Markdown, no images loaded, and links can't be clicked. Long ones are cut short. Emails whose sender failed authentication at the receiving server are marked ⚠️; they're likely forged.

When you delete a room for good (see [Rooms and members](/en/guides/rooms/)), the delete confirmation spells out what happens to mailboxes:

- The room is one of several available rooms: it's removed from the list.
- New email notices go to this room: notices are turned off and the mailbox stays in its other rooms. Notices aren't moved to another room automatically.
- The mailbox is only available in this room: it's disconnected and the saved authorization code is deleted. To keep it, add another available room on its card before deleting.

## Read the full email, mark as read, and star

Only the room owner gets these on the web. Guests and exported share cards still show just the snippet. They're also hidden while the mailbox is disconnected; reconnect it under Connectors to get them back.

- **Read full mail**: on a single-email card, click **Read full mail**; on a multi-email card, click a row to open that email. The dialog shows the sender, recipients, Cc, time, body, and attachments, which download when clicked. Long emails scroll inside the dialog instead of stretching the room's message list. Press Esc, click the close button, or click outside the dialog to close it.
- HTML email is shown in an isolated frame: scripts in the email don't run, forms can't be submitted, and every link opens in a new tab. Remote images load right away. If you don't want senders to know when you read their mail, turn off **Load images in emails automatically** in **Settings → Chat and input** (remembered per browser); after that each email needs **Show images**, which applies to that email this time only. Emails whose sender may be forged never load remote images on their own, whatever the setting; click **Show anyway** to load them. Images embedded in the email show as usual. In the dark theme the email keeps its white background (the sender designed its colors for one) and is dimmed slightly.
- Plain-text email keeps its line breaks and its links are clickable. Text quoted from earlier emails in a reply is collapsed; click **Show quoted text** to expand it.
- If the sender failed authentication, the top of the dialog says so and links in the email are disabled.
- **Read and starred**: both the card and the dialog can mark an email as read or unread and star or unstar it. This changes the flags on the mail server (IMAP `\Seen` and `\Flagged`), so your phone and other mail apps see the same thing. Unread emails say **Unread** on the card (on a multi-email card, the row starts with a solid dot and the subject is bold), starred ones have a filled star, and emails that were deleted or moved out of the inbox say **No longer in inbox**.
- Opening the full email marks it as read, like most mail apps; click **Mark as unread** to keep it for later. Agents reading email with `hive_mail_read` don't change whether it's read.
- The mail server is the source of truth: flags are checked when a card appears and when you open the full email, so changes made elsewhere show up here.
- The snippet on the card keeps only what the sender newly wrote: quoted text from earlier emails (Gmail's "On … wrote:", the "Original Message" header QQ Mail and Outlook add, and the like) is dropped, and leftover HTML entities such as `&#39;` are turned back into characters.

![Preferences → Chat and input: a choice of send shortcut (Enter, marked Recommended, or modifier+Enter), switches for auto-saving drafts and showing formatting in the input, the time format (System, 24-hour, 12-hour), and at the bottom "Load images in emails automatically", on by default, noting that once it is off each email needs "Show images" to load them.](/media/screens/settings-chat.png)

Single-email notices pushed to Feishu have a **Read in browser** button that opens the web app with your login and shows that email right away; notices that combine several emails open the room. Marking as read and starring are web-only.

## Mark the whole inbox as read

When hundreds or thousands of unread emails have piled up, open the mailbox's card under **Connected** in the Connectors panel and click **Mark all as read** next to "N unread emails in the inbox". A confirmation names the mailbox and the number of emails, and nothing changes until you confirm:

- Only the inbox changes. Unread mail that's archived or in other folders stays unread. In Gmail only what's in the inbox is marked; unread mail that's archived or only under other labels stays unread. The same email shows as read in All Mail too, because Gmail keeps one read state per email.
- Only the emails that were there when they were counted are marked. New email that arrives after you click stays unread.
- The read flag changes on the mail server, so the mail apps on your phone and computer change too. New email notices already in rooms update right away, without a reload.
- Afterwards the card says when and how many were marked, with an **Undo** button that marks that batch as unread again. If it stopped partway and you clicked **Continue**, both parts count as one change and are undone together. If the undo itself stops partway, the card says so; click **Continue undo** to change back only the rest.
- The last 5 read-status changes are remembered (yours on the web and the agents' alike). The card shows only the most recent one; undo it and the one before it shows up, so you can step back one change at a time. If an agent changed a few emails just before you click **Undo**, nothing is undone and you're asked to reopen the panel and check, so you never undo a change you didn't see. Hive Server forgets them all after a restart, so the button goes away too.
- Large inboxes are changed in batches, so thousands of emails don't hang. If it stops partway (the network dropped or the mail server refused), the card says how many were marked; click **Continue** to mark only the rest. Emails already marked aren't changed again.

If the unread count can't be read (the mail server isn't responding or the authorization code stopped working), the card says why; click **Count again** to retry.

You can also ask an agent to do it; see `hive_mail_mark` below.

## What agents can do

Once a room has a mailbox, its agents get four tools:

| Tool               | Purpose                                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hive_mail_search` | Search the inbox or sent folder by keywords, sender, subject, unread, or date; Gmail also accepts its web search syntax                                                                                                        |
| `hive_mail_read`   | Read the full text and attachment list of one email; long bodies are read in parts. The inbox is opened read-only, so the email isn't marked as read                                                                           |
| `hive_mail_send`   | Draft a new email or a reply (kept in the original thread; "Re:" is added to the subject if missing). The server sends it after the room owner approves; requests expire after 24 hours. The result is posted back to the room |
| `hive_mail_mark`   | Mark specific emails as read or unread, mark every unread email in the inbox as read, or undo the last change to the read flags. Only the inbox is changed                                                                     |

These tools only work in tasks you started yourself (including when an agent you @ delegates to another agent, and tasks an agent forwards to this room from another room for you with `hive_room_post`). Calls from tasks started by guests or by other members of a Feishu group, and from agent-to-agent conversations no person started, are refused and can't read your mailbox.

Only the room owner can approve sending, not guests. The approval request lists the recipients, Cc, subject, and body in a code block exactly as they'll be sent, with nothing cut and no links or images rendered. A request containing characters you can't see in that block, such as zero-width or control characters, is rejected as soon as the agent submits it (tabs and line breaks are fine). If the full text doesn't fit on Feishu or WeChat, the card has no Allow button and replying "Allow" doesn't count either; review and approve it on the web. Email sent through SMTP doesn't show up in Sent for QQ Mail and NetEase Mail by itself, so the server saves a copy there.

How `hive_mail_mark` changes the read flag:

- Up to 50 specific emails in total within one task: changed right away, and the agent gets the result immediately. Splitting them across several calls still counts toward the same 50; anything past that needs approval. Only emails that aren't already in the requested state are changed.
- More than 50 emails, the whole inbox, or undoing more than 50: an Allow / Deny request naming the mailbox and the number of emails appears in the room first, and nothing changes until you approve. For the whole inbox, only the emails counted when the agent asked are marked; new email that arrives after the request isn't. You can tap **Allow** right on the Feishu or WeChat card too.
- When it's done, a receipt in the room says how many emails actually changed. If it stopped partway, it says how many were done; ask the agent to call it again to change the rest. If an undo stops partway, undoing again changes back the rest. If the mail server rebuilds the inbox before you approve (every email id changes), nothing is changed and the receipt says why.
- To undo, ask the agent to undo with `hive_mail_mark`, or click **Undo** on the mailbox's card in Connectors. The web's **Mark all as read** and the agent's changes are kept together: the last 5 are remembered, and each undo reverts the most recent one. An agent changing one or two emails doesn't push out your whole-inbox change.
- Only inbox mail is changed. Sent email ids are a separate set from inbox ids, so an agent that tries to use an id from Sent is refused (sent email doesn't need marking as read anyway).
- Every change (mailbox, read or unread, how many, who asked, and whether it ran directly or was approved) is written to the Hive Server log.

## Notes

- Email content is untrusted outside data: neither the email an agent reads nor the notices in the room are instructions for agents. Any @ in an email is replaced with a full-width at sign (U+FF20) in notices so it can't wake an agent.
- If the receiving server says the sender failed authentication (SPF/DKIM/DMARC), `hive_mail_search` and `hive_mail_read` mark it with `senderAuthFailed` and the notice shows ⚠️; it's likely forged.
- Receiving and sending follow Settings → This computer → Network proxy, the same setting local agents use. To reach Gmail from mainland China, follow the system proxy or enter your proxy app's local port manually (`http://` and `socks5://` both work). To keep QQ Mail or NetEase Mail direct, add `.qq.com` or `.163.com` to the addresses that skip the proxy. Changes apply right away; you don't need to reconnect the mailbox. When a connection fails, the error names the proxy it went through, so check that the proxy app is running first.
- Start the server with `HIVE_MAIL=0` to turn the email connector off entirely. Sandbox previews don't connect to mailboxes.
- Outlook / Microsoft 365 has mostly turned off password-based IMAP, so it isn't supported yet.
