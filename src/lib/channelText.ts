import type { Channel } from "./types";
import type { TFn } from "../i18n";

export function channelLabel(ch: Pick<Channel, "id" | "name">, t: TFn): string {
  const key = `main.channel.${ch.id}`;
  const v = t(key);
  return v === key ? ch.name : v;
}

export function channelDesc(ch: Pick<Channel, "id">, t: TFn): string {
  const key = `main.channel.${ch.id}.desc`;
  const v = t(key);
  return v === key ? "" : v;
}
