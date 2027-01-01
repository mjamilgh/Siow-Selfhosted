import type { Channel, ChannelPermissionKey, UiMessage, User } from "./types";

/**
 * UI-side mirrors of the server's centralized permission model. These helpers
 * only decide which controls to show; the server enforces every rule on its
 * own and is always authoritative.
 */

export const ALL_GLOBAL_PERMISSIONS = [
  "manage_server",
  "manage_roles",
  "manage_channels",
  "manage_invites",
  "manage_members",
  "ban_members",
  "manage_sessions",
  "manage_storage",
  "view_audit",
  "manage_messages",
  "pin_messages",
  "manage_emojis",
] as const;

export const ALL_CHANNEL_PERMISSIONS: ChannelPermissionKey[] = [
  "view_channel",
  "send_messages",
  "edit_own_messages",
  "delete_own_messages",
  "delete_others_messages",
  "manage_messages",
  "pin_messages",
  "add_reactions",
  "join_voice",
  "speak",
  "manage_channel",
  "manage_channel_members",
  "use_music",
  "manage_music",
];

export type GlobalPermission = (typeof ALL_GLOBAL_PERMISSIONS)[number];

export function hasGlobal(user: User | null | undefined, global: string[], perm: string): boolean {
  if (!user) return false;
  return Boolean(user.is_owner) || global.includes(perm);
}

export function channelCan(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  perm: ChannelPermissionKey
): boolean {
  if (!user || !channel) return false;
  if (user.is_owner) return true;
  return Boolean(channel.permissions?.[perm]);
}

export function canViewChannel(user: User | null | undefined, channel: Channel | null | undefined): boolean {
  return channelCan(user, channel, "view_channel");
}

export function canSendInChannel(user: User | null | undefined, channel: Channel | null | undefined): boolean {
  return channelCan(user, channel, "send_messages");
}

export function canEditMessage(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  msg: UiMessage
): boolean {
  if (!user || !channel || msg.deleted_at || msg.status === "pending") return false;
  return msg.user.id === user.id && channelCan(user, channel, "edit_own_messages");
}

export function canDeleteMessage(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  msg: UiMessage,
  global: string[]
): boolean {
  if (!user || !channel || msg.deleted_at || msg.status === "pending") return false;
  const isOwn = msg.user.id === user.id;
  if (isOwn) {
    return (
      Boolean(user.is_owner) ||
      global.includes("manage_messages") ||
      channelCan(user, channel, "delete_own_messages") ||
      channelCan(user, channel, "manage_messages")
    );
  }
  return (
    Boolean(user.is_owner) ||
    global.includes("manage_messages") ||
    channelCan(user, channel, "delete_others_messages") ||
    channelCan(user, channel, "manage_messages")
  );
}

export function canPinMessage(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  global: string[]
): boolean {
  if (!user || !channel) return false;
  return (
    Boolean(user.is_owner) ||
    global.includes("pin_messages") ||
    channelCan(user, channel, "pin_messages")
  );
}

export function canReact(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  msg: UiMessage
): boolean {
  if (!user || !channel || msg.deleted_at) return false;
  return Boolean(user.is_owner) || channelCan(user, channel, "add_reactions");
}

export function canManageChannel(
  user: User | null | undefined,
  channel: Channel | null | undefined,
  global: string[]
): boolean {
  if (!user || !channel) return false;
  return (
    Boolean(user.is_owner) ||
    global.includes("manage_channels") ||
    channelCan(user, channel, "manage_channel")
  );
}

/**
 * Every signed-in user can open the administration modal: the Sessions tab is
 * always available so people can review and revoke their own devices, while
 * the other tabs appear only with the matching global permissions.
 */
export function canOpenAdmin(user: User | null | undefined): boolean {
  return Boolean(user);
}

/** True when the user can open at least one administration tab besides Sessions. */
export function hasAnyAdminTab(
  user: User | null | undefined,
  global: string[],
  channels: Channel[]
): boolean {
  if (!user) return false;
  if (user.is_owner) return true;
  const can = (p: string) => global.includes(p);
  return (
    can("manage_roles") ||
    can("manage_members") ||
    can("ban_members") ||
    can("manage_channels") ||
    channels.some((c) => Boolean(c.permissions?.manage_channel)) ||
    can("manage_invites") ||
    can("manage_emojis") ||
    can("manage_storage") ||
    can("view_audit")
  );
}
