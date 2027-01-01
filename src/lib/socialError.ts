/**
 * Maps stable server-side validation strings from the friends / DM endpoints to
 * i18n dictionary keys. Unknown errors fall back to the generic key.
 */
const EXACT: Record<string, string> = {
  "you cannot add yourself as a friend": "friends.errSelf",
  "you are already friends": "friends.errAlready",
  "you cannot send a friend request to this user": "friends.errBlocked",
  "you cannot accept this friend request": "friends.errBlocked",
  "you cannot block yourself": "friends.errSelf",
  "user not found": "friends.errNotFound",
  "friend request not found": "friends.errNotFound",
  "friend request is no longer pending": "friends.errPending",
  "enter a valid username": "friends.errUsername",
  "too many lookups, slow down": "friends.errRate",
  "too many friend requests, slow down": "friends.errRate",
  "you cannot message yourself": "dm.errSelf",
  "you cannot start a conversation with this user": "dm.errBlocked",
  "you cannot send messages in this conversation": "dm.errBlocked",
  "you must be friends to start a direct message": "dm.errNotFriends",
  "you can only message friends": "dm.errNotFriends",
  "message is too long (max 4000 characters)": "dm.errTooLong",
  "message is empty": "dm.errEmpty",
  "too many attachments (max 10)": "dm.errTooMany",
  "attachment is invalid or already used": "dm.errAttachment",
  "duplicate attachment": "dm.errAttachment",
  "client_id already used": "dm.errGeneric",
  "invalid client_id": "dm.errGeneric",
  "conversation not found": "dm.errUnavailable",
  "you are sending messages too quickly": "dm.errRate",
  "you do not have permission to upload files in any channel": "dm.errUploadDenied",
  "file is too large": "chat.tooLarge",
};

export function socialErrorKey(raw: string): string {
  const text = (raw ?? "").trim();
  if (EXACT[text]) return EXACT[text];
  const lower = text.toLowerCase();
  if (lower.includes("too large")) return "dm.errTooLarge";
  if (lower.includes("network")) return "friends.errNetwork";
  return "friends.errGeneric";
}
