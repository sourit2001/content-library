/** NetEase Cloud Music official outchain (embed) player. */

export interface NetEaseEmbed {
  src: string;
  /** iframe height in px for this player type. */
  height: number;
  /** Song id when this is a single song (used to look up its length). */
  songId: string;
}

/**
 * Builds the official outchain player for a NetEase song, program or playlist link.
 * type: 0 playlist, 2 song, 3 program. Songs with copyright limits may still refuse to play.
 */
export function netEaseEmbed(url: string): NetEaseEmbed | null {
  const value = (url || "").trim();
  if (!/music\.163\.com/i.test(value)) return null;
  const songId = value.match(/[#/?&]song[/?&]?id=(\d+)/i)?.[1] || value.match(/\/song\/(\d+)/i)?.[1] || "";
  if (songId) return { ...build(2, songId, 66), songId };
  const programId = value.match(/[#/?&]program[/?&]?id=(\d+)/i)?.[1] || value.match(/\/program\/(\d+)/i)?.[1] || "";
  if (programId) return build(3, programId, 66);
  if (/(?:djradio|\/dj)(?:[/?#]|$)/i.test(value)) return null;
  const playlistId = /playlist/i.test(value)
    ? value.match(/[?&]id=(\d+)/i)?.[1] || value.match(/playlist[/:](\d+)/i)?.[1] || ""
    : "";
  if (playlistId) return build(0, playlistId, 430);
  return null;
}

function build(type: number, id: string, playerHeight: number): NetEaseEmbed {
  return {
    src: `https://music.163.com/outchain/player?type=${type}&id=${id}&auto=1&height=${playerHeight}`,
    height: playerHeight + 20,
    songId: "",
  };
}

/** NetEase single-song id from any of its link shapes (desktop, #/ web, y.music mobile share), else "". */
export function netEaseSongId(url: string): string {
  const value = (url || "").trim();
  if (!/music\.163\.com/i.test(value)) return "";
  return value.match(/[#/?&]song[/?&]?id=(\d+)/i)?.[1] || value.match(/\/song\/(\d+)/i)?.[1] || "";
}

/** Short share hosts the NetEase / QQ apps put in their share text. */
export function isMusicShortLink(url: string): boolean {
  return /^https?:\/\/(?:163cn\.tv|163\.fm|url\.163\.com)\//i.test(url);
}

/**
 * Pull the link out of what a music app's "share" copies, e.g.
 * "分享Coldplay的单曲《Yellow》: https://y.music.163.com/m/song?id=123&uct2=… (来自@网易云音乐)",
 * and turn mobile NetEase pages into their desktop form so the rest of the plugin recognises them.
 */
export function normalizeMusicLink(text: string): string {
  const found = (text || "").match(/https?:\/\/[^\s"'<>()（）【】，。]+/i)?.[0] ?? (text || "").trim();
  const url = found.replace(/[)\]}>.,;!?，。；！？》」』]+$/u, "");
  const mobile = url.match(/^https?:\/\/(?:y|m)\.music\.163\.com\/m\/(song|playlist|album|program|djradio|dj)\?(?:[^#]*&)?id=(\d+)/i);
  if (mobile) return `https://music.163.com/${mobile[1].toLowerCase()}?id=${mobile[2]}`;
  return url;
}
