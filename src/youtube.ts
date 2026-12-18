/** Helpers for YouTube links in the music collection. */

export function isYouTubeUrl(url: string): boolean {
  return /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(url.trim());
}

/** Extracts the video id and/or playlist id from any common YouTube link shape. */
export function parseYouTubeUrl(url: string): { videoId: string; listId: string } | null {
  if (!isYouTubeUrl(url)) return null;
  const value = url.trim();
  const videoId = value.match(/[?&]v=([\w-]{11})/)?.[1]
    || value.match(/youtu\.be\/([\w-]{11})/)?.[1]
    || value.match(/\/(?:embed|shorts|live)\/([\w-]{11})/)?.[1]
    || "";
  const listId = value.match(/[?&]list=([\w-]+)/)?.[1] || "";
  if (!videoId && !listId) return null;
  return { videoId, listId };
}

/** Embed URL for the official YouTube player. Single videos loop; real playlists play in order. */
export function youTubeEmbedUrl(url: string, autoplay = true, options: { loop?: boolean; api?: boolean } = {}): string {
  const parsed = parseYouTubeUrl(url);
  if (!parsed) return "";
  const params = new URLSearchParams({ rel: "0", playsinline: "1" });
  if (autoplay) params.set("autoplay", "1");
  // enablejsapi lets the dashboard hear when a video ends, to move the queue on.
  if (options.api) params.set("enablejsapi", "1");
  const loop = options.loop !== false;
  // Auto-generated mixes (RD...) cannot be embedded, so those fall back to looping the video.
  const embeddableList = parsed.listId && !/^RD/i.test(parsed.listId) ? parsed.listId : "";
  if (parsed.videoId) {
    if (embeddableList) params.set("list", embeddableList);
    else if (loop) {
      params.set("loop", "1");
      params.set("playlist", parsed.videoId);
    }
    return `https://www.youtube.com/embed/${parsed.videoId}?${params.toString()}`;
  }
  if (!embeddableList) return "";
  params.set("list", embeddableList);
  return `https://www.youtube.com/embed/videoseries?${params.toString()}`;
}

/**
 * Direct youtube.com URL for desktop <webview> playback.
 * Running on youtube.com itself (first-party) avoids iframe embed restrictions
 * (Error 153, blocked third-party cookies, embed-disabled music videos) and shares
 * the user's YouTube login session inside Obsidian.
 */
export function youTubeWatchUrl(url: string, options: { start?: number; keepList?: boolean } = {}): string {
  const parsed = parseYouTubeUrl(url);
  if (!parsed) return "";
  if (parsed.videoId) {
    const params = new URLSearchParams({ v: parsed.videoId });
    if (options.keepList !== false && parsed.listId) params.set("list", parsed.listId);
    if (options.start && options.start > 0) params.set("t", String(Math.floor(options.start)));
    return `https://www.youtube.com/watch?${params.toString()}`;
  }
  if (!parsed.listId || /^RD/i.test(parsed.listId)) return "";
  const params = new URLSearchParams({ list: parsed.listId, autoplay: "1", rel: "0", playsinline: "1" });
  return `https://www.youtube.com/embed/videoseries?${params.toString()}`;
}

export interface ParsedYouTubeCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  expirationDate?: number;
}

const YOUTUBE_AUTH_COOKIE_NAMES = new Set([
  "LOGIN_INFO",
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
]);

export function hasYouTubeAuthCookie(cookies: ParsedYouTubeCookie[]): boolean {
  return cookies.some((cookie) => YOUTUBE_AUTH_COOKIE_NAMES.has(cookie.name));
}

export interface ParsedYouTubeCookieResult {
  cookies: ParsedYouTubeCookie[];
  /** True when the user pasted a curl command that itself had no -b / Cookie header. */
  curlHadNoCookie: boolean;
}

/** Reads one shell-quoted or bare token (handles '...', '\'', $'...', "...", and \ escapes). */
function readShellToken(input: string, start: number): { value: string; end: number } | null {
  let i = start;
  while (i < input.length && /\s/.test(input[i])) i += 1;
  if (i >= input.length) return null;
  let out = "";
  while (i < input.length && !/\s/.test(input[i])) {
    if (input[i] === "$" && input[i + 1] === "'") {
      i += 2;
      while (i < input.length && input[i] !== "'") {
        if (input[i] === "\\" && i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
        } else {
          out += input[i++];
        }
      }
      if (input[i] === "'") i += 1;
      continue;
    }
    if (input[i] === "'") {
      i += 1;
      while (i < input.length && input[i] !== "'") out += input[i++];
      if (input[i] === "'") i += 1;
      continue;
    }
    if (input[i] === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
        } else {
          out += input[i++];
        }
      }
      if (input[i] === '"') i += 1;
      continue;
    }
    if (input[i] === "\\" && i + 1 < input.length) {
      out += input[i + 1];
      i += 2;
      continue;
    }
    out += input[i++];
  }
  return { value: out, end: i };
}

function parseCookiePairs(header: string): ParsedYouTubeCookie[] {
  const cleaned = header.trim().replace(/^['"]|['"]$/g, "");
  const byName = new Map<string, ParsedYouTubeCookie>();
  for (const part of cleaned.split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || /[\s\r\n:,]/.test(name)) continue;
    byName.set(name, {
      name,
      value,
      domain: name.startsWith("__Host-") ? undefined : ".youtube.com",
      path: "/",
      secure: true,
    });
  }
  return Array.from(byName.values());
}

/**
 * Parses YouTube cookies from:
 * 1) JSON array (Cookie-Editor / EditThisCookie export)
 * 2) Netscape cookies.txt (7 tab-separated columns) or DevTools Application -> Cookies table
 * 3) DevTools "Copy as cURL" (-b / --cookie / -H 'cookie: ...', bash/zsh/cmd)
 * 4) DevTools "Copy as fetch" ("cookie": "...")
 * 5) Raw Cookie header or copied Request Headers block (single-line or two-line "cookie\n...")
 */
export function parseYouTubeCookiesDetailed(raw: string): ParsedYouTubeCookieResult {
  const text = (raw || "").trim();
  if (!text) return { cookies: [], curlHadNoCookie: false };

  // 1) JSON cookie array
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as Array<Record<string, unknown>>;
      if (Array.isArray(parsed)) {
        const out: ParsedYouTubeCookie[] = [];
        for (const item of parsed) {
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          const value = typeof item?.value === "string" ? item.value : "";
          const domain = typeof item?.domain === "string" ? item.domain.trim() : ".youtube.com";
          if (!name || !/(?:^|\.)(?:youtube\.com|google\.com)$/i.test(domain)) continue;
          const expiry = Number(item.expirationDate ?? item.expiry ?? 0);
          out.push({
            name,
            value,
            domain: name.startsWith("__Host-") ? undefined : domain,
            path: typeof item.path === "string" && item.path ? item.path : "/",
            secure: item.secure !== false || name.startsWith("__Secure-") || name.startsWith("__Host-"),
            expirationDate: Number.isFinite(expiry) && expiry > 0 ? expiry : undefined,
          });
        }
        if (out.length) return { cookies: out, curlHadNoCookie: false };
      }
    } catch {
      // Not valid JSON; continue trying other formats.
    }
  }

  // 2) Tab-separated: Netscape cookies.txt OR Chrome DevTools Application -> Cookies table
  const tabular: ParsedYouTubeCookie[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) continue;
    const cols = trimmed.replace(/^#HttpOnly_/, "").split("\t");
    if (cols.length >= 7 && /(?:^|\.)(?:youtube\.com|google\.com)$/i.test(cols[0].trim())) {
      const domain = cols[0].trim();
      const path = cols[2].trim() || "/";
      const secure = /^true$/i.test(cols[3].trim());
      const expiry = Number(cols[4].trim());
      const name = cols[5].trim();
      const value = cols.slice(6).join("\t").trim();
      if (!name) continue;
      tabular.push({
        name,
        value,
        domain: name.startsWith("__Host-") ? undefined : domain,
        path,
        secure: secure || name.startsWith("__Secure-") || name.startsWith("__Host-"),
        expirationDate: Number.isFinite(expiry) && expiry > 0 ? expiry : undefined,
      });
    } else if (cols.length >= 3 && /(?:^|\.)(?:youtube\.com|google\.com)$/i.test(cols[2].trim())) {
      const name = cols[0].trim();
      const value = cols[1].trim();
      const domain = cols[2].trim();
      const path = (cols[3] || "/").trim() || "/";
      if (!name || /[\s:]/.test(name)) continue;
      tabular.push({
        name,
        value,
        domain: name.startsWith("__Host-") ? undefined : domain,
        path,
        secure: true,
      });
    }
  }
  if (tabular.length) return { cookies: tabular, curlHadNoCookie: false };

  // 3) Copy as cURL (bash, zsh, Windows cmd)
  if (/^\s*curl(?:\.exe)?\b/i.test(text)) {
    const flat = text.replace(/\s*[\\^]\r?\n\s*/g, " ");
    const unescaped = flat.replace(/\^"/g, '"').replace(/\^([&|<>^%])/g, "$1");
    const tokens: string[] = [];
    let pos = 0;
    while (pos < unescaped.length) {
      const tok = readShellToken(unescaped, pos);
      if (!tok) break;
      tokens.push(tok.value);
      pos = tok.end;
    }
    const headers: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if ((tok === "-b" || tok === "--cookie") && i + 1 < tokens.length) {
        const next = tokens[++i];
        if (next.includes("=")) headers.push(next);
      } else if (/^--cookie=/i.test(tok)) {
        const val = tok.slice("--cookie=".length);
        if (val.includes("=")) headers.push(val);
      } else if ((tok === "-H" || tok === "--header") && i + 1 < tokens.length) {
        const match = tokens[++i].match(/^cookie\s*:\s*(.+)$/i);
        if (match) headers.push(match[1]);
      } else if (/^--header=/i.test(tok)) {
        const match = tok.slice("--header=".length).match(/^cookie\s*:\s*(.+)$/i);
        if (match) headers.push(match[1]);
      }
    }
    const cookies = parseCookiePairs(headers.join("; "));
    return { cookies, curlHadNoCookie: cookies.length === 0 };
  }

  // 4) Copy as fetch ("cookie": "...")
  const fetchCookie = text.match(/["']cookie["']\s*:\s*["']([^"'\r\n]+)["']/i)?.[1];
  if (fetchCookie) {
    const cookies = parseCookiePairs(fetchCookie);
    if (cookies.length) return { cookies, curlHadNoCookie: false };
  }

  // 5) Request Headers block: single-line ("cookie: ...") or two-line ("cookie\n..." / "cookie:\n...")
  const sameLine = text.match(/^\s*cookie\s*:\s*(.+)$/im)?.[1];
  if (sameLine) {
    const cookies = parseCookiePairs(sameLine);
    if (cookies.length) return { cookies, curlHadNoCookie: false };
  }
  const nextLine = text.match(/^\s*cookie\s*:?\s*\r?\n\s*([^\r\n]+)/im)?.[1];
  if (nextLine) {
    const cookies = parseCookiePairs(nextLine);
    if (cookies.length) return { cookies, curlHadNoCookie: false };
  }

  // 6) Fallback: find any line containing known YouTube cookies, or parse whole input as cookie pairs.
  const authLine = text.split(/\r?\n/).find((line) => /(?:SAPISID|LOGIN_INFO|__Secure-1PSID|__Secure-3PSID|VISITOR_INFO1_LIVE|SID)=/.test(line));
  if (authLine) {
    const cookies = parseCookiePairs(authLine.replace(/^\s*cookie\s*:\s*/i, ""));
    if (cookies.length) return { cookies, curlHadNoCookie: false };
  }

  return { cookies: parseCookiePairs(text.replace(/^\s*cookie\s*:\s*/i, "")), curlHadNoCookie: false };
}

export function parseYouTubeCookies(raw: string): ParsedYouTubeCookie[] {
  return parseYouTubeCookiesDetailed(raw).cookies;
}
