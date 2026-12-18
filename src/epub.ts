/**
 * Book import (EPUB and TXT) → Markdown. A book becomes a folder in the vault:
 *
 *   <shelf>/<Book>/<Book>.md          index note (cover, author, table of contents)
 *   <shelf>/<Book>/chapters/NN ….md   one note per chapter
 *   <shelf>/<Book>/images/…           images the chapters use
 *
 * The layout itself marks what is a book (see `isBookIndex` / `isBookChapter`), so the
 * dashboard never depends on the metadata cache having caught up with a fresh import.
 */
import { App, htmlToMarkdown, normalizePath, TFile, TFolder } from "obsidian";

const CHAPTER_FOLDER = "chapters";
const IMAGE_FOLDER = "images";

/* ------------------------------------------------------------------ */
/* Zip                                                                 */
/* ------------------------------------------------------------------ */

interface ZipEntry {
  method: number;
  compressedSize: number;
  offset: number;
}

class ZipReader {
  private entries = new Map<string, ZipEntry>();
  private view: DataView;
  private bytes: Uint8Array;

  constructor(buffer: ArrayBuffer) {
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    let end = -1;
    for (let i = this.bytes.length - 22; i >= Math.max(0, this.bytes.length - 22 - 65535); i -= 1) {
      if (this.view.getUint32(i, true) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error("not a zip file");
    const count = this.view.getUint16(end + 10, true);
    let pointer = this.view.getUint32(end + 16, true);
    for (let i = 0; i < count; i += 1) {
      if (pointer + 46 > this.bytes.length || this.view.getUint32(pointer, true) !== 0x02014b50) break;
      const flags = this.view.getUint16(pointer + 8, true);
      const method = this.view.getUint16(pointer + 10, true);
      const compressedSize = this.view.getUint32(pointer + 20, true);
      const nameLength = this.view.getUint16(pointer + 28, true);
      const extraLength = this.view.getUint16(pointer + 30, true);
      const commentLength = this.view.getUint16(pointer + 32, true);
      const offset = this.view.getUint32(pointer + 42, true);
      const rawName = this.bytes.subarray(pointer + 46, pointer + 46 + nameLength);
      let name: string;
      try {
        name = new TextDecoder("utf-8", { fatal: (flags & 0x800) === 0 }).decode(rawName);
      } catch {
        name = new TextDecoder("gbk").decode(rawName);
      }
      if (!name.endsWith("/")) this.entries.set(name, { method, compressedSize, offset });
      pointer += 46 + nameLength + extraLength + commentLength;
    }
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  async read(path: string): Promise<Uint8Array | null> {
    const entry = this.entries.get(path);
    if (!entry) return null;
    const nameLength = this.view.getUint16(entry.offset + 26, true);
    const extraLength = this.view.getUint16(entry.offset + 28, true);
    const start = entry.offset + 30 + nameLength + extraLength;
    const data = this.bytes.subarray(start, start + entry.compressedSize);
    if (entry.method === 0) return data;
    if (entry.method !== 8) throw new Error(`unsupported zip compression (${entry.method})`);
    const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async text(path: string): Promise<string | null> {
    const data = await this.read(path);
    return data ? new TextDecoder("utf-8").decode(data) : null;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function byLocalName(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagName("*")).filter((element) => element.localName === name);
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

/** Resolve an href found in `base` (a file path inside the zip) to a zip path, dropping any #fragment. */
function resolveHref(base: string, href: string): string {
  let clean = href.split("#")[0].split("?")[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep the raw href
  }
  if (!clean) return "";
  const parts = clean.startsWith("/") ? [] : dirname(base).split("/").filter(Boolean);
  for (const segment of clean.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function safeName(value: string, max = 80): string {
  return value
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, max)
    .trim();
}

function yaml(value: string): string {
  return JSON.stringify(value.replace(/\s+/g, " ").trim());
}

function parseXml(source: string): Document {
  return new DOMParser().parseFromString(source, "application/xml");
}

function parseChapter(source: string): Document {
  const strict = new DOMParser().parseFromString(source, "application/xhtml+xml");
  if (!strict.getElementsByTagName("parsererror").length && strict.body) return strict;
  return new DOMParser().parseFromString(source, "text/html");
}

/* ------------------------------------------------------------------ */
/* Book layout                                                         */
/* ------------------------------------------------------------------ */

/** The index note of an imported book: `<Book>/<Book>.md` beside a `chapters` folder. */
export function isBookIndex(app: App, file: TFile): boolean {
  const parent = file.parent;
  if (!parent || file.extension !== "md" || file.basename !== parent.name) return false;
  return app.vault.getAbstractFileByPath(`${parent.path}/${CHAPTER_FOLDER}`) instanceof TFolder;
}

/** The index note a chapter belongs to, or null when the file isn't a book chapter. */
export function bookIndexForChapter(app: App, file: TFile): TFile | null {
  const parent = file.parent;
  const book = parent?.parent;
  if (!parent || !book || file.extension !== "md" || parent.name !== CHAPTER_FOLDER) return null;
  const index = app.vault.getAbstractFileByPath(`${book.path}/${book.name}.md`);
  return index instanceof TFile ? index : null;
}

export function isBookChapter(app: App, file: TFile): boolean {
  return bookIndexForChapter(app, file) !== null;
}

/** Chapters of a book in reading order (file names start with a zero-padded number). */
export function bookChapters(app: App, index: TFile): TFile[] {
  const folder = index.parent ? app.vault.getAbstractFileByPath(`${index.parent.path}/${CHAPTER_FOLDER}`) : null;
  if (!(folder instanceof TFolder)) return [];
  return folder.children
    .filter((child): child is TFile => child instanceof TFile && child.extension === "md")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

export interface EpubImportResult {
  index: TFile;
  title: string;
  chapters: number;
}

interface ManifestItem {
  path: string;
  type: string;
  properties: string;
}

interface Chapter {
  title: string;
  /** Nodes already imported into the main document. */
  container: HTMLElement;
}

async function ensureFolder(app: App, path: string): Promise<void> {
  let current = "";
  for (const segment of path.split("/").filter(Boolean)) {
    current = current ? `${current}/${segment}` : segment;
    if (!app.vault.getAbstractFileByPath(current)) await app.vault.createFolder(current);
  }
}

async function readToc(zip: ZipReader, manifest: Map<string, ManifestItem>, ncxId: string): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const add = (base: string, href: string | null, label: string | null | undefined) => {
    const text = (label ?? "").replace(/\s+/g, " ").trim();
    if (!href || !text) return;
    const path = resolveHref(base, href);
    if (path && !labels.has(path)) labels.set(path, text);
  };
  const nav = Array.from(manifest.values()).find((item) => /\bnav\b/.test(item.properties));
  if (nav) {
    const source = await zip.text(nav.path);
    if (source) {
      const doc = parseChapter(source);
      const navs = byLocalName(doc, "nav");
      const toc = navs.find((element) => (element.getAttribute("epub:type") ?? element.getAttribute("type") ?? "").includes("toc")) ?? navs[0];
      for (const link of toc ? byLocalName(toc, "a") : []) add(nav.path, link.getAttribute("href"), link.textContent);
    }
  }
  if (labels.size) return labels;
  const ncx = manifest.get(ncxId) ?? Array.from(manifest.values()).find((item) => item.type === "application/x-dtbncx+xml");
  if (ncx) {
    const source = await zip.text(ncx.path);
    if (source) {
      for (const point of byLocalName(parseXml(source), "navPoint")) {
        const content = byLocalName(point, "content")[0];
        const text = byLocalName(point, "text")[0];
        add(ncx.path, content?.getAttribute("src") ?? null, text?.textContent);
      }
    }
  }
  return labels;
}

/** Turn a vault .epub, or one picked from disk, into a book folder under `shelfFolder`. */
export async function importEpub(
  app: App,
  data: ArrayBuffer,
  shelfFolder: string,
  fallbackTitle: string,
  sourceEpubPath = "",
  labels: BookLabels = { contents: "Contents", section: (index) => `Section ${index}` },
): Promise<EpubImportResult> {
  const zip = new ZipReader(data);
  const encryption = await zip.text("META-INF/encryption.xml");
  if (encryption) {
    // Font obfuscation is harmless; any other algorithm means the text itself is DRM-encrypted.
    const algorithms = Array.from(encryption.matchAll(/Algorithm\s*=\s*["']([^"']+)["']/g)).map((match) => match[1]);
    if (algorithms.some((algorithm) => !/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(algorithm))) {
      throw new Error("DRM");
    }
  }
  const container = await zip.text("META-INF/container.xml");
  const opfPath = container ? byLocalName(parseXml(container), "rootfile")[0]?.getAttribute("full-path") ?? "" : "";
  const opfSource = opfPath ? await zip.text(opfPath) : null;
  if (!opfSource) throw new Error("not an EPUB");
  const opf = parseXml(opfSource);

  const meta = (name: string) => byLocalName(opf, name)[0]?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const title = meta("title") || fallbackTitle;
  const author = byLocalName(opf, "creator").map((element) => element.textContent?.trim() ?? "").filter(Boolean).join(", ");
  const descriptionHtml = byLocalName(opf, "description")[0]?.textContent ?? "";
  const description = descriptionHtml ? htmlToMarkdown(descriptionHtml).trim() : "";

  const manifest = new Map<string, ManifestItem>();
  for (const item of byLocalName(opf, "item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (!id || !href) continue;
    manifest.set(id, {
      path: resolveHref(opfPath, href),
      type: item.getAttribute("media-type") ?? "",
      properties: item.getAttribute("properties") ?? "",
    });
  }
  const spineElement = byLocalName(opf, "spine")[0];
  const spine = byLocalName(opf, "itemref")
    .map((ref) => manifest.get(ref.getAttribute("idref") ?? ""))
    .filter((item): item is ManifestItem => Boolean(item));
  if (!spine.length) throw new Error("empty EPUB");
  const toc = await readToc(zip, manifest, spineElement?.getAttribute("toc") ?? "");
  const spinePaths = new Set(spine.map((item) => item.path));
  const tocUsable = Array.from(toc.keys()).filter((path) => spinePaths.has(path)).length >= 2;

  const bookFolder = allocateBookFolder(app, shelfFolder, title, fallbackTitle);

  // Images are written on first use and referenced by vault path.
  const imagePaths = new Map<string, string>();
  const usedImageNames = new Set<string>();
  const saveImage = async (zipPath: string): Promise<string> => {
    const known = imagePaths.get(zipPath);
    if (known !== undefined) return known;
    const bytes = await zip.read(zipPath);
    if (!bytes) {
      imagePaths.set(zipPath, "");
      return "";
    }
    const base = zipPath.split("/").pop() ?? "image";
    const extension = base.includes(".") ? base.slice(base.lastIndexOf(".")).toLowerCase() : "";
    const stem = safeName(base.replace(/\.[^.]+$/, ""), 60).replace(/\s+/g, "-") || "image";
    let name = `${stem}${extension}`;
    let suffix = 2;
    while (usedImageNames.has(name.toLowerCase())) {
      name = `${stem}-${suffix}${extension}`;
      suffix += 1;
    }
    usedImageNames.add(name.toLowerCase());
    await ensureFolder(app, `${bookFolder}/${IMAGE_FOLDER}`);
    const path = `${bookFolder}/${IMAGE_FOLDER}/${name}`;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await app.vault.createBinary(path, copy.buffer);
    imagePaths.set(zipPath, path);
    return path;
  };

  // Chapters: a new one starts at every spine file the table of contents names.
  const chapters: Chapter[] = [];
  const imageTokens: string[] = [];
  for (const item of spine) {
    if (!/html|xml/i.test(item.type) && !/\.x?html?$/i.test(item.path)) continue;
    const source = await zip.text(item.path);
    if (!source) continue;
    const doc = parseChapter(source);
    const body = doc.body ?? byLocalName(doc, "body")[0];
    if (!body) continue;
    const holder = document.createElement("div");
    for (const node of Array.from(body.childNodes)) holder.appendChild(document.importNode(node, true));
    holder.querySelectorAll("script, style, link, iframe, object, embed").forEach((element) => element.remove());
    // Inline SVG wrappers around a cover image become a plain <img>.
    for (const svgImage of Array.from(holder.querySelectorAll("svg image"))) {
      const href = svgImage.getAttribute("xlink:href") ?? svgImage.getAttribute("href") ?? "";
      const image = document.createElement("img");
      image.setAttribute("src", href);
      (svgImage.closest("svg") ?? svgImage).replaceWith(image);
    }
    for (const image of Array.from(holder.querySelectorAll("img"))) {
      const src = image.getAttribute("src") ?? "";
      const zipPath = /^(https?:|data:)/i.test(src) ? "" : resolveHref(item.path, src);
      const saved = zipPath ? await saveImage(zipPath) : "";
      if (!saved) {
        image.remove();
        continue;
      }
      image.setAttribute("src", `cldimg://${imageTokens.length}`);
      image.setAttribute("alt", "");
      imageTokens.push(saved);
    }
    // Links between chapter files don't survive the move to notes; keep their text.
    for (const link of Array.from(holder.querySelectorAll("a"))) {
      const href = link.getAttribute("href") ?? "";
      if (/^(https?:|mailto:)/i.test(href)) continue;
      link.replaceWith(...Array.from(link.childNodes));
    }
    const hasText = (holder.textContent ?? "").trim().length > 0;
    const hasImage = holder.querySelector("img") !== null;
    if (!hasText && !hasImage) continue;
    const heading = holder.querySelector("h1, h2, h3")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const label = toc.get(item.path) ?? "";
    const startsChapter = !tocUsable || Boolean(label) || !chapters.length;
    if (startsChapter) {
      chapters.push({ title: label || heading, container: holder });
    } else {
      const current = chapters[chapters.length - 1];
      current.container.appendChild(document.createElement("hr"));
      while (holder.firstChild) current.container.appendChild(holder.firstChild);
    }
  }
  if (!chapters.length) throw new Error("empty EPUB");

  // Cover.
  const coverId = byLocalName(opf, "meta").find((element) => element.getAttribute("name") === "cover")?.getAttribute("content") ?? "";
  const coverItem = Array.from(manifest.values()).find((item) => /\bcover-image\b/.test(item.properties))
    ?? manifest.get(coverId)
    ?? Array.from(manifest.entries()).find(([id, item]) => /cover/i.test(id) && item.type.startsWith("image/"))?.[1];
  const coverPath = coverItem && coverItem.type.startsWith("image/") ? await saveImage(coverItem.path) : "";

  const converted: BookChapter[] = [];
  for (const chapter of chapters) {
    const markdown = htmlToMarkdown(chapter.container)
      .replace(/!\[[^\]]*\]\(cldimg:\/\/(\d+)\)/g, (_match, token: string) => `![[${imageTokens[Number(token)]}]]`)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // Skip a spine item that is nothing but the cover picture.
    if (chapters.length > 1 && !chapter.title && coverPath && markdown === `![[${coverPath}]]`) continue;
    converted.push({ title: chapter.title, markdown });
  }
  return writeBook(app, bookFolder, { title, author, description, coverPath, sourcePath: sourceEpubPath }, converted, labels);
}

interface BookChapter {
  title: string;
  markdown: string;
}

interface BookMeta {
  title: string;
  author: string;
  description: string;
  coverPath: string;
  /** The vault file this book was converted from, if any (keeps it off the shelf afterwards). */
  sourcePath: string;
}

type BookLabels = { contents: string; section: (index: number) => string };

/** A free folder for a new book on the shelf: "<shelf>/<title>", or "<title> 2", "<title> 3", … */
function allocateBookFolder(app: App, shelfFolder: string, title: string, fallbackTitle: string): string {
  const shelf = normalizePath(shelfFolder);
  const folderName = safeName(title) || safeName(fallbackTitle) || "Book";
  let bookFolder = normalizePath(`${shelf}/${folderName}`);
  let counter = 2;
  while (app.vault.getAbstractFileByPath(bookFolder)) {
    bookFolder = normalizePath(`${shelf}/${folderName} ${counter}`);
    counter += 1;
  }
  return bookFolder;
}

/** Write the chapter notes, then the index note (last, so a failed import never leaves a book card behind). */
async function writeBook(app: App, bookFolder: string, meta: BookMeta, chapters: BookChapter[], labels: BookLabels): Promise<EpubImportResult> {
  const { title, author, description, coverPath } = meta;
  const bookName = bookFolder.split("/").pop() ?? title;
  await ensureFolder(app, `${bookFolder}/${CHAPTER_FOLDER}`);
  const indexPath = `${bookFolder}/${bookName}.md`;
  const width = Math.max(2, String(chapters.length).length);
  const written: Array<{ path: string; title: string }> = [];
  for (const chapter of chapters) {
    const number = written.length + 1;
    const chapterTitle = chapter.title || labels.section(number);
    let markdown = chapter.markdown;
    if (!/^#{1,3}\s/m.test(markdown.slice(0, 400))) markdown = `# ${chapterTitle}\n\n${markdown}`;
    const fileName = `${String(number).padStart(width, "0")} ${safeName(chapterTitle, 60) || labels.section(number)}.md`;
    const path = `${bookFolder}/${CHAPTER_FOLDER}/${fileName}`;
    const frontmatter = [
      "---",
      `title: ${yaml(chapterTitle)}`,
      author ? `author: ${yaml(author)}` : "",
      `book: ${yaml(`[[${indexPath}|${title}]]`)}`,
      `chapter: ${number}`,
      "---",
    ].filter(Boolean).join("\n");
    await app.vault.create(path, `${frontmatter}\n\n${markdown}\n`);
    written.push({ path, title: chapterTitle });
  }

  const frontmatter = [
    "---",
    `bookTitle: ${yaml(title)}`,
    author ? `bookAuthor: ${yaml(author)}` : "",
    coverPath ? `cover: ${yaml(coverPath)}` : "",
    `chapters: ${written.length}`,
    meta.sourcePath ? `bookFile: ${yaml(meta.sourcePath)}` : "",
    "---",
  ].filter(Boolean).join("\n");
  const contents = written.map((entry) => `- [[${entry.path}|${entry.title.replace(/[|\]]/g, " ")}]]`).join("\n");
  const body = [`# ${title}`, author, description, `## ${labels.contents}`, contents].filter(Boolean).join("\n\n");
  const index = await app.vault.create(indexPath, `${frontmatter}\n\n${body}\n`);
  return { index, title, chapters: written.length };
}

/* ------------------------------------------------------------------ */
/* TXT                                                                 */
/* ------------------------------------------------------------------ */

/** Plain-text books come as UTF-8, UTF-16 (with BOM) or, very often for Chinese, GBK / GB18030. */
export function decodeText(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

const CN_NUMBER = "0-9０-９零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟";
const HEADING_PATTERNS = [
  // 第一章 / 第12回 / 第三卷 风起 / 第一部分
  new RegExp(`^第[${CN_NUMBER}]+\\s*(?:章|回|节|卷|集|部分|部|篇|幕)(?:$|[\\s　:：、.．·,，—\\-]+.{0,40}$|[^\\s　，。,]{1,16}$)`),
  // 序章, 楔子, 后记 …, alone or followed by a short title
  /^(?:序章|序言|序|楔子|引子|引言|前言|自序|代序|后记|尾声|终章|结语|番外|附录)(?:$|[\s\u3000:：、.．·—\-]+.{0,40}$|[一二三四五六七八九十0-9]{1,3}(?:$|[\s\u3000:：、].{0,40}$))/,
  // Chapter 1 / CHAPTER XII / Part One / Prologue
  /^(?:chapter|part|book)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b.{0,60}$/i,
  /^(?:prologue|epilogue|introduction|preface|afterword|foreword)\b.{0,40}$/i,
];

function isHeadingLine(line: string): boolean {
  if (!line || line.length > 40) return false;
  // A sentence, not a heading.
  if (/[。！？!?…”」』]$/.test(line) && line.length > 12) return false;
  return HEADING_PATTERNS.some((pattern) => pattern.test(line));
}

/** One paragraph per non-empty line; characters Markdown would read as syntax at a line start are escaped. */
function textToMarkdown(lines: string[]): string {
  return lines
    .map((line) => line.replace(/^[\s\u3000\u00a0]+|[\s\u3000\u00a0]+$/g, ""))
    .filter(Boolean)
    .map((line) => line
      .replace(/^(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|={3,}|-{3,}|\*{3,}|_{3,})/, "\\$1")
      .replace(/([*_`[\]<])/g, "\\$1"))
    .join("\n\n");
}

/** Split text with no recognisable chapter headings into parts of roughly `size` characters, at line breaks. */
function splitBySize(lines: string[], size: number): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const line of lines) {
    current.push(line);
    length += line.length;
    if (length >= size) {
      parts.push(current);
      current = [];
      length = 0;
    }
  }
  if (current.some((line) => line.trim())) parts.push(current);
  return parts;
}

const META_LINE = /^(?:书名|作者|著者|title|author)\s*[:：]|^(?:目录|目\s+录|contents)$/i;
const trimLine = (line: string) => line.replace(/^[\s\u3000\u00a0]+|[\s\u3000\u00a0]+$/g, "");
const headingKey = (line: string) => trimLine(line).replace(/[\s\u3000\u00a0:：、.．·,，—-]+/g, "").toLowerCase();

export function splitTxtChapters(text: string, labels: { opening: string }): { chapters: BookChapter[]; author: string; title: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const head = lines.slice(0, 40).map(trimLine);
  const metaValue = (pattern: RegExp) => head.map((line) => line.match(pattern)?.[1]?.trim() ?? "").find(Boolean) ?? "";
  const author = metaValue(/^(?:作者|著者|author)\s*[:：]\s*(.{1,40})$/i);
  const title = metaValue(/^(?:书名|title)\s*[:：]\s*《?(.{1,60}?)》?$/i);
  const starts: number[] = [];
  lines.forEach((line, index) => {
    if (isHeadingLine(trimLine(line))) starts.push(index);
  });
  // A table of contents lists the headings again before the text: when a heading reappears
  // later, the earlier copy was a contents entry. Headings with nothing under them go too.
  const keys = starts.map((start) => headingKey(lines[start]));
  const headings = starts.filter((start, i) => {
    if (keys.indexOf(keys[i], i + 1) > i) return false;
    const next = starts[i + 1] ?? lines.length;
    return lines.slice(start + 1, next).some((line) => line.trim().length > 0) || i === starts.length - 1;
  });
  if (headings.length < 2) {
    return { author, title, chapters: splitBySize(lines, 12000).map((part) => ({ title: "", markdown: textToMarkdown(part) })) };
  }
  const chapters: BookChapter[] = [];
  const opening = lines.slice(0, headings[0]).filter((line) => !META_LINE.test(trimLine(line)) && !isHeadingLine(trimLine(line)));
  const openingText = textToMarkdown(opening);
  if (openingText.replace(/\s/g, "").length > 120) chapters.push({ title: labels.opening, markdown: openingText });
  headings.forEach((start, i) => {
    const end = headings[i + 1] ?? lines.length;
    const heading = trimLine(lines[start]);
    const body = textToMarkdown(lines.slice(start + 1, end));
    chapters.push({ title: heading, markdown: `# ${heading}${body ? `\n\n${body}` : ""}` });
  });
  return { author, title, chapters };
}

/** Turn a plain-text book into a book folder under `shelfFolder`. */
export async function importTxt(
  app: App,
  data: ArrayBuffer,
  shelfFolder: string,
  fileTitle: string,
  sourcePath = "",
  labels: BookLabels & { opening: string } = { contents: "Contents", section: (index) => `Section ${index}`, opening: "Opening" },
): Promise<EpubImportResult> {
  const text = decodeText(data);
  if (!text.trim()) throw new Error("empty TXT");
  const { chapters, author, title: statedTitle } = splitTxtChapters(text, labels);
  const title = statedTitle || fileTitle.trim() || "Book";
  if (!chapters.length) throw new Error("empty TXT");
  const bookFolder = allocateBookFolder(app, shelfFolder, title, fileTitle);
  return writeBook(app, bookFolder, { title, author, description: "", coverPath: "", sourcePath }, chapters, labels);
}

/** Import by file extension. */
export function importBook(
  app: App,
  data: ArrayBuffer,
  extension: string,
  shelfFolder: string,
  fileTitle: string,
  sourcePath: string,
  labels: BookLabels & { opening: string },
): Promise<EpubImportResult> {
  return extension.toLowerCase() === "txt"
    ? importTxt(app, data, shelfFolder, fileTitle, sourcePath, labels)
    : importEpub(app, data, shelfFolder, fileTitle, sourcePath, labels);
}
