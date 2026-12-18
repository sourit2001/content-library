import {
  App,
  ItemView,
  MarkdownRenderer,
  Menu,
  Modal,
  normalizePath,
  Notice,
  Platform,
  requestUrl,
  TFile,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import glassBackground from "../assets/cld-glass-green-bg.jpg";
import type ContentLibraryDashboardPlugin from "./main";
import {
  SOURCE_KIND_LABELS,
  SOURCE_GROUP_LABELS,
  THEME_LABELS,
  type ContentItem,
  type ContentSource,
  type DashboardTheme,
  type PodcastSubscription,
  type SourceGroup,
  type WebPreview,
} from "./types";
import type { NetEasePlaylist } from "./main";
import { hasYouTubeAuthCookie, isYouTubeUrl, parseYouTubeCookiesDetailed, youTubeEmbedUrl, youTubeWatchUrl, type ParsedYouTubeCookie } from "./youtube";
import { isMusicShortLink, netEaseEmbed, netEaseSongId, normalizeMusicLink } from "./netease";
import { extractPodcastUrl, isPodcastShowLink, podcastPlatform, spotifyEmbedUrl, timestampSeconds } from "./podcast";
import { DOUYIN_PLACEHOLDER_TITLE, QUARK_PLACEHOLDER_TITLE, VIDEO_PLATFORM_LABELS, XHS_PLACEHOLDER_TITLE, extractVideoUrl, quarkVideoId, videoEmbedUrl, videoFromFrontmatter, videoPlatform, videoUrlAt, type VideoPlatform } from "./video";
import { SOURCE_LABELS, TIME_LABELS, dateLocale, sourceLabel, t } from "./i18n";
import { packName } from "./packs";
import { AIChatPanel } from "./ai-view";
import { bookChapters, bookIndexForChapter, importBook, isBookIndex } from "./epub";

export const CONTENT_LIBRARY_VIEW_TYPE = "content-library-dashboard-view";
const ANNOTATION_SOURCE_ID = "system-dashboard-annotations";

type StoredAnnotation = {
  quote: string;
  note: string;
  heading: string;
  sourceLine: string;
  timeLine: string;
  start: number;
  end: number;
};

type CommandHost = { commands?: { executeCommandById(id: string): boolean } };

export class ContentLibraryView extends ItemView {
  private activeSourceId = "today";
  private selected: ContentItem | null = null;
  /** AI chat drawer: one panel per dashboard, kept alive across re-renders. */
  private aiOpen = false;
  private aiDrawer: HTMLElement | null = null;
  private aiPanel: AIChatPanel | null = null;
  private aiResize: ResizeObserver | null = null;
  private aiScroll: number | null = null;

  /** Open, close or toggle the AI drawer without re-rendering the dashboard. */
  toggleAI(open = !this.aiOpen): void {
    this.aiOpen = open;
    const shell = this.contentEl.querySelector<HTMLElement>(":scope > .cld-root");
    if (shell) this.mountAI(shell);
    this.contentEl.querySelectorAll(".cld-ai-toggle").forEach((button) => button.toggleClass("is-active", open));
    if (open) window.setTimeout(() => this.aiPanel?.focusInput(), 50);
  }

  private mountAI(shell: HTMLElement): void {
    shell.toggleClass("has-ai", this.aiOpen);
    if (!this.aiOpen) {
      this.aiDrawer?.detach();
      return;
    }
    if (!this.aiDrawer) {
      this.aiDrawer = createDiv({ cls: "cld-ai-drawer cld-glass" });
      this.aiPanel = this.addChild(new AIChatPanel(this.app, this.plugin, () => this.toggleAI(false), this.aiDrawer.createDiv()));
      // Keep the drawer exactly one screen tall while the dashboard scrolls under it.
      this.aiResize = new ResizeObserver(() => this.sizeAIDrawer());
      this.aiResize.observe(this.contentEl);
      this.register(() => this.aiResize?.disconnect());
    }
    shell.appendChild(this.aiDrawer);
    this.sizeAIDrawer();
    this.aiPanel?.setScroll(this.aiScroll);
    this.aiScroll = null;
  }

  private sizeAIDrawer(): void {
    if (!this.aiDrawer) return;
    const height = Math.max(320, this.contentEl.clientHeight - 32);
    this.aiDrawer.setCssStyles({ height: `${height}px` });
  }

  private aiToggleButton(parent: HTMLElement): void {
    const button = this.iconButton(parent, "messages-square", t("AI 对话"));
    button.addClass("cld-ai-toggle");
    button.toggleClass("is-active", this.aiOpen);
    button.addEventListener("click", () => this.toggleAI());
  }

  /** The note open in the dashboard's reader, for the AI chat's "include current note". */
  currentNoteFile(): TFile | null {
    return this.detailOpen && this.selected ? this.selected.file : null;
  }
  private detailOpen = false;
  private audio: HTMLAudioElement | null = null;
  private ambientUnsubscribe: (() => void) | null = null;
  private audioItemId: string | null = null;
  private playing = false;
  private autoplayItemId: string | null = null;
  private searchQuery = "";
  private durationCache = new Map<string, string>();
  private expandedMusicPlaylists = new Set<string>();
  private musicDetailItemPath: string | null = null;
  private youTubeDock: HTMLElement | null = null;
  private youTubeDockPosition: { left: number; top: number } | null = null;
  private youTubeDockMinimized = false;
  private youTubeDockLarge = false;
  private musicQueue: Array<{ title: string; url: string; duration?: number; audioPath?: string; file?: TFile }> = [];
  private musicQueueIndex = -1;
  private musicQueueTimer: number | null = null;
  private musicQueueToken = 0;
  private dockFrame: HTMLIFrameElement | null = null;
  /** Desktop webview for full-page players (YouTube, B站, 夸克网盘) where iframes fail or lack login/quality controls. */
  private dockWebview: BiliWebview | null = null;
  /** Native <audio> or <video> element inside the floating dock (for uploaded local media). */
  private dockMedia: HTMLMediaElement | null = null;
  private dockReload: (() => void) | null = null;
  private dockLoginButton: HTMLButtonElement | null = null;
  /** The 视频收藏 video currently in the floating player, so timestamps can seek it. */
  private videoDock: { path: string; platform: VideoPlatform; videoId: string; part: number; url: string; loaded: boolean; last: number; pendingSeek: number | null } | null = null;
  /** Video plays in place at the top of its note (true) or in the small floating window (false). */
  private videoInline = true;
  /** The spot at the top of the open video note the player sits on when it plays in place. */
  private videoAnchor: { path: string; el: HTMLElement } | null = null;
  private videoAnchorObserver: ResizeObserver | null = null;
  private videoSyncQueued = false;
  private quarkLoginOpen = false;
  private youTubeLoginOpen = false;
  private youTubeLoginNoticeShown = false;
  /** Audio element of the player on the open reading page (podcast links seek it from show notes). */
  private readingAudio: HTMLAudioElement | null = null;
  private inspirationOffset = 0;
  private inspirationHourKey = "";
  private readingScrollCleanup: (() => void) | null = null;
  private sidebarScrollTop = 0;
  private navScrollLeft = 0;
  private articleReturnItem: ContentItem | null = null;
  private draggedNavItem: { kind: "group" | "source"; id: string } | null = null;

  constructor(leaf: WorkspaceLeaf, private plugin: ContentLibraryDashboardPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return CONTENT_LIBRARY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Content Library";
  }

  override getIcon(): string {
    return "layout-dashboard";
  }

  override async onOpen(): Promise<void> {
    this.inspirationOffset = Math.floor(Math.random() * 1_000_000);
    this.inspirationHourKey = this.currentInspirationHour();
    this.registerInterval(window.setInterval(() => {
      if (this.app.workspace.getActiveViewOfType(ContentLibraryView)?.leaf === this.leaf && document.hasFocus()) {
        void this.plugin.recordUsageMinute().then(() => {
          const value = this.contentEl.querySelector<HTMLElement>('[data-metric="usage"] strong');
          if (value) value.textContent = formatUsage(this.plugin.todayUsageMinutes());
        });
      }
    }, 60_000));
    this.registerInterval(window.setInterval(() => this.updateTodayClock(), 1_000));
    this.registerDomEvent(window, "message", (event: MessageEvent) => this.onPlayerMessage(event));
    // Keep an in-page video player on its spot while the page scrolls or the pane resizes.
    this.registerDomEvent(this.containerEl, "scroll", () => { if (this.videoDock) this.syncVideoDock(); }, { capture: true, passive: true });
    this.registerDomEvent(window, "resize", () => { if (this.videoDock) this.syncVideoDock(); });
    this.registerInterval(window.setInterval(() => {
      if (this.app.workspace.getActiveViewOfType(ContentLibraryView)?.leaf !== this.leaf || this.detailOpen || this.activeSourceId !== "today") return;
      const hour = this.currentInspirationHour();
      if (hour === this.inspirationHourKey) return;
      this.inspirationHourKey = hour;
      this.inspirationOffset += 1;
      void this.refresh();
    }, 60_000));
    await this.refresh();
  }

  override async onClose(): Promise<void> {
    this.videoAnchorObserver?.disconnect();
    this.readingScrollCleanup?.();
    this.destroyAudio();
    this.stopMusicQueue();
    this.closeYouTubeDock();
    this.ambientUnsubscribe?.();
    this.ambientUnsubscribe = null;
    // Ambience belongs to the dashboard: stop it when the last dashboard closes.
    const others = this.app.workspace.getLeavesOfType(CONTENT_LIBRARY_VIEW_TYPE).filter((leaf) => leaf.view !== this);
    if (!others.length) this.plugin.ambient.stop();
  }

  async refresh(): Promise<void> {
    this.readingScrollCleanup?.();
    this.readingScrollCleanup = null;
    const root = this.contentEl;
    // Moving the AI drawer to the new shell resets its scroll; remember where the chat was.
    this.aiScroll = this.aiPanel?.getScroll() ?? null;
    root.empty();
    root.addClass("cld-view-content");
    const pack = this.plugin.packs.active();
    const theme = pack ? pack.base : this.plugin.settings.theme;
    const shell = root.createDiv({ cls: `cld-root cld-theme-${theme} cld-mode-${this.plugin.settings.themeMode} cld-annotation-${this.plugin.settings.annotationHighlight}${pack ? ` cld-pack cld-pack-${pack.id}` : ""}` });
    if (theme === "glass") {
      shell.style.setProperty("--cld-glass-background", `url("${glassBackground}")`);
    }
    if (pack) this.plugin.packs.applyToElement(shell, pack);
    this.plugin.applyGlass(shell);
    const podcastHome = !this.detailOpen && this.isPodcastMode();
    const musicHome = !this.detailOpen && this.isMusicMode();
    // The layout gets its own size container so its responsive rules follow the space
    // actually left beside the AI drawer, not the whole window.
    const area = shell.createDiv({ cls: "cld-layout-area" });
    const layout = area.createDiv({ cls: `cld-layout${this.detailOpen ? " is-detail" : ""}${podcastHome ? " is-podcast" : ""}${musicHome ? " is-music" : ""}` });
    this.renderSidebar(layout);
    const main = layout.createEl("main", { cls: "cld-main" });
    if (this.detailOpen && this.selected) await this.renderDetail(main, this.selected);
    else {
      this.renderTopbar(main);
      await this.renderHome(main);
      if (this.isPodcastMode()) await this.renderPodcastInspector(layout);
      else if (!this.isMusicMode()) this.renderInspector(layout);
    }
    this.mountAI(shell);
    if (this.videoDock) this.syncVideoDock();
  }

  private enabledSources(): ContentSource[] {
    const sources = this.plugin.settings.sources.filter((source) => source.enabled && source.folder);
    const folder = this.plugin.settings.annotationFolder.trim() || "Dashboard Notes";
    if (sources.some((source) => source.folder.replace(/\/$/, "") === folder.replace(/\/$/, ""))) return sources;
    return [...sources, {
      id: ANNOTATION_SOURCE_ID,
      name: t("我的批注"),
      folder,
      kind: "generic",
      group: "ideas",
      icon: "notebook-pen",
      coverPath: "",
      enabled: true,
    }];
  }

  private activeSource(): ContentSource | undefined {
    return this.enabledSources().find((entry) => entry.id === this.activeSourceId);
  }

  private isPodcastMode(): boolean {
    const source = this.activeSource();
    if (!source || source.kind === "music" || source.kind === "video" || source.kind === "podlink") return false;
    return source.kind === "podcast" || this.plugin.indexer.sourceStats(source.folder).audio > 0;
  }

  private isMusicMode(): boolean {
    const source = this.activeSource();
    return Boolean(source && (source.kind === "music" || this.currentItems().some((item) => Boolean(item.playlistUrl))));
  }

  private currentItems(): ContentItem[] {
    const sources = this.enabledSources();
    if (this.activeSourceId === "today") {
      const all = this.plugin.indexer.all(sources, 240);
      const viewed = all
        .filter((item) => this.plugin.viewedAt(item.file) > 0)
        .sort((a, b) => this.plugin.viewedAt(b.file) - this.plugin.viewedAt(a.file));
      if (viewed.length) return viewed.slice(0, 36);
      return all.filter((item) => item.kind !== "book").slice(0, 36);
    }
    const source = sources.find((entry) => entry.id === this.activeSourceId);
    return source ? this.plugin.indexer.list(source) : [];
  }

  private renderSidebar(layout: HTMLElement): void {
    const aside = layout.createEl("aside", { cls: "cld-sidebar cld-glass", attr: { "aria-label": t("内容导航") } });
    const brand = aside.createDiv({ cls: "cld-brand" });
    brand.createSpan({ cls: "cld-brand-name", text: "Mori" });
    const nav = aside.createEl("nav", { cls: "cld-nav" });
    aside.addEventListener("scroll", () => {
      this.sidebarScrollTop = aside.scrollTop;
    });
    nav.addEventListener("scroll", () => {
      this.navScrollLeft = nav.scrollLeft;
    });
    nav.addEventListener("wheel", (event) => {
      if (nav.scrollWidth <= nav.clientWidth) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      const previous = nav.scrollLeft;
      nav.scrollLeft += delta;
      if (nav.scrollLeft !== previous) event.preventDefault();
    }, { passive: false });
    this.bindNavDragAndDrop(nav);
    nav.createEl("p", { cls: "cld-nav-section-label", text: t("主页") });
    this.renderNavButton(nav, "today", t("今天"), "home", this.plugin.indexer.all(this.enabledSources(), 8).length);
    const groupOrder = this.plugin.settings.sourceGroupOrder;
    for (const group of groupOrder) {
      const sources = this.enabledSources().filter((source) => source.group === group);
      if (!sources.length) continue;
      nav.createEl("p", {
        cls: "cld-nav-section-label cld-draggable-nav-group",
        text: t(SOURCE_GROUP_LABELS[group]),
        attr: { draggable: "true", "data-nav-group": group },
      });
      for (const source of sources) this.renderFolderButton(nav, source);
    }
    const add = aside.createEl("button", { cls: "cld-add-source", attr: { type: "button" } });
    const icon = add.createSpan();
    setIcon(icon, "folder-plus");
    add.createSpan({ text: t("添加文件夹") });
    add.addEventListener("click", () => this.plugin.openSettingTab());
    window.requestAnimationFrame(() => {
      if (!aside.isConnected) return;
      aside.scrollTop = this.sidebarScrollTop;
      nav.scrollLeft = this.navScrollLeft;
    });
  }

  private renderFolderButton(parent: HTMLElement, source: ContentSource): void {
    const count = this.plugin.indexer.list(source, 99).length;
    const button = parent.createEl("button", {
      cls: `cld-folder-nav${this.activeSourceId === source.id ? " is-active" : ""}`,
      attr: {
        type: "button",
        "aria-pressed": String(this.activeSourceId === source.id),
        draggable: "true",
        "data-nav-source": source.id,
      },
    });
    button.createSpan({ text: source.name });
    button.createEl("small", { text: t("{count} 项", { count }) });
    button.addEventListener("click", () => {
      this.activeSourceId = source.id;
      this.selected = null;
      this.detailOpen = false;
      this.searchQuery = "";
      void this.refresh();
    });
  }

  private bindNavDragAndDrop(nav: HTMLElement): void {
    nav.addEventListener("dragstart", (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>("[data-nav-group], [data-nav-source]");
      if (!target) return;
      const group = target.dataset.navGroup;
      const source = target.dataset.navSource;
      this.draggedNavItem = group
        ? { kind: "group", id: group }
        : source
          ? { kind: "source", id: source }
          : null;
      if (!this.draggedNavItem) return;
      target.addClass("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", this.draggedNavItem.id);
      }
    });
    nav.addEventListener("dragover", (event) => {
      if (!this.draggedNavItem) return;
      const selector = this.draggedNavItem.kind === "group" ? "[data-nav-group]" : "[data-nav-source]";
      const target = (event.target as HTMLElement).closest<HTMLElement>(selector);
      if (!target || (this.draggedNavItem.kind === "group" && target.dataset.navGroup === this.draggedNavItem.id) || (this.draggedNavItem.kind === "source" && target.dataset.navSource === this.draggedNavItem.id)) return;
      event.preventDefault();
      target.addClass("is-drag-over");
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    });
    nav.addEventListener("dragleave", (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>(".is-drag-over");
      target?.removeClass("is-drag-over");
    });
    nav.addEventListener("drop", (event) => {
      event.preventDefault();
      const dragged = this.draggedNavItem;
      if (!dragged) return;
      const selector = dragged.kind === "group" ? "[data-nav-group]" : "[data-nav-source]";
      const target = (event.target as HTMLElement).closest<HTMLElement>(selector);
      target?.removeClass("is-drag-over");
      this.draggedNavItem = null;
      if (!target) return;
      if (dragged.kind === "group") void this.moveGroupByDrop(dragged.id, target.dataset.navGroup || "");
      else void this.moveSourceByDrop(dragged.id, target.dataset.navSource || "");
    });
    nav.addEventListener("dragend", () => {
      nav.querySelectorAll(".is-dragging, .is-drag-over").forEach((element) => element.removeClass("is-dragging", "is-drag-over"));
      this.draggedNavItem = null;
    });
  }

  private async moveGroupByDrop(draggedId: string, targetId: string): Promise<void> {
    const order = this.plugin.settings.sourceGroupOrder;
    const from = order.indexOf(draggedId as SourceGroup);
    const to = order.indexOf(targetId as SourceGroup);
    if (from < 0 || to < 0 || from === to) return;
    [order[from], order[to]] = [order[to], order[from]];
    await this.plugin.saveSettings(false);
    await this.refresh();
  }

  private async moveSourceByDrop(draggedId: string, targetId: string): Promise<void> {
    const sources = this.plugin.settings.sources;
    const from = sources.findIndex((source) => source.id === draggedId);
    const to = sources.findIndex((source) => source.id === targetId);
    if (from < 0 || to < 0 || from === to || sources[from].group !== sources[to].group) return;
    [sources[from], sources[to]] = [sources[to], sources[from]];
    await this.plugin.saveSettings(false);
    await this.refresh();
  }

  private updateTodayClock(): void {
    const now = new Date();
    const clock = this.contentEl.querySelector<HTMLElement>(".cld-live-clock");
    if (clock) clock.textContent = new Intl.DateTimeFormat(dateLocale(), { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(now);
    const greeting = this.contentEl.querySelector<HTMLElement>(".cld-live-greeting");
    if (greeting) greeting.textContent = greetingForHour(now.getHours());
  }

  private renderNavButton(parent: HTMLElement, id: string, label: string, iconName: string, count: number): void {
    const button = parent.createEl("button", {
      cls: `cld-nav-item${this.activeSourceId === id ? " is-active" : ""}`,
      attr: { type: "button", "aria-pressed": String(this.activeSourceId === id) },
    });
    const icon = button.createSpan({ cls: "cld-nav-icon" });
    setIcon(icon, iconName);
    button.createSpan({ cls: "cld-nav-label", text: label });
    button.createSpan({ cls: "cld-nav-count", text: String(count) });
    button.addEventListener("click", () => {
      this.activeSourceId = id;
      this.selected = null;
      this.detailOpen = false;
      this.searchQuery = "";
      void this.refresh();
    });
  }

  private renderTopbar(main: HTMLElement): void {
    const header = main.createEl("header", { cls: "cld-topbar" });
    const greeting = header.createDiv();
    const source = this.activeSource();
    const podcastMode = this.isPodcastMode();
    if (this.activeSourceId === "today" && !podcastMode) {
      const today = new Date();
      greeting.createEl("div", { cls: "cld-live-date", text: new Intl.DateTimeFormat(dateLocale(), { year: "numeric", month: "long", day: "numeric", weekday: "long" }).format(today) });
    } else {
      greeting.createEl("small", { text: podcastMode ? t("收听空间") : new Intl.DateTimeFormat(dateLocale(), { month: "long", day: "numeric", weekday: "long" }).format(new Date()) });
    }
    greeting.createEl("h1", { cls: podcastMode ? "" : "cld-live-greeting", text: podcastMode ? "Podcast" : greetingForHour(new Date().getHours()) });
    const actions = header.createDiv({ cls: "cld-topbar-actions" });
    const select = actions.createEl("select", { cls: "dropdown cld-theme-select", attr: { "aria-label": t("主体配色") } });
    for (const [value, label] of Object.entries(THEME_LABELS)) {
      select.createEl("option", { value, text: t(label) });
    }
    const installedPacks = this.plugin.packs.installed();
    if (installedPacks.length) {
      const group = select.createEl("optgroup", { attr: { label: t("素材包") } });
      for (const pack of installedPacks) group.createEl("option", { value: `pack:${pack.id}`, text: packName(pack) });
    }
    select.createEl("option", { value: "__store", text: t("更多素材包…") });
    const activePack = this.plugin.packs.active();
    const currentValue = activePack ? `pack:${activePack.id}` : this.plugin.settings.theme;
    select.value = currentValue;
    select.addEventListener("change", async () => {
      const value = select.value;
      if (value === "__store") {
        select.value = currentValue;
        this.plugin.openPackStore();
        return;
      }
      if (value.startsWith("pack:")) {
        await this.plugin.packs.apply(value.slice(5));
        return;
      }
      if (!(await this.plugin.packs.useBuiltin(value as DashboardTheme))) {
        select.value = currentValue;
        this.plugin.openPackStore();
      }
    });
    this.renderAmbientControl(actions);
    this.aiToggleButton(actions);
    if (podcastMode) {
      const search = this.iconButton(actions, "search", t("搜索节目"));
      search.addEventListener("click", () => {
        const next = window.prompt(t("搜索节目"), this.searchQuery);
        if (next === null) return;
        this.searchQuery = next.trim();
        void this.refresh();
      });
    }
    if (!podcastMode) {
      if (source && (source.kind === "book" || source.group === "bookshelf")) {
        const add = actions.createEl("button", { cls: "cld-topbar-text-button", attr: { type: "button" } });
        setIcon(add.createSpan(), "book-plus");
        add.createSpan({ text: t("导入书籍") });
        add.setAttr("title", t("支持 EPUB 和 TXT"));
        add.addEventListener("click", () => this.pickBooks(source));
      }
      if (source && source.id !== ANNOTATION_SOURCE_ID) {
        const create = actions.createEl("button", { cls: "cld-topbar-text-button", attr: { type: "button" } });
        const createIcon = create.createSpan();
        setIcon(createIcon, "file-plus-2");
        create.createSpan({ text: t("新建笔记") });
        create.addEventListener("click", () => {
          new NoteTitleModal(this.app, source.name, async (title) => {
            const file = await this.plugin.createNoteInSource(source, title);
            new Notice(t("已创建 {path}", { path: file.path }));
          }).open();
        });
      }
      const settings = this.iconButton(actions, "settings-2", "Dashboard settings");
      settings.addEventListener("click", () => this.plugin.openSettingTab());
    }
  }

  private renderAmbientControl(actions: HTMLElement): void {
    this.ambientUnsubscribe?.();
    this.ambientUnsubscribe = null;
    const pack = this.plugin.packs.active();
    if (!pack?.ambient) return;
    const ambient = this.plugin.ambient;
    const wrap = actions.createDiv({ cls: "cld-ambient" });
    const button = this.iconButton(wrap, "audio-lines", t("环境音"));
    const volume = wrap.createEl("input", {
      cls: "cld-ambient-volume",
      attr: { type: "range", min: "0", max: "100", "aria-label": t("环境音音量") },
    });
    volume.value = String(Math.round(ambient.volume * 100));
    volume.addEventListener("input", () => ambient.setVolume(Number(volume.value) / 100));
    const update = () => {
      const on = ambient.isPlayingFor(pack);
      wrap.toggleClass("is-playing", on);
      wrap.toggleClass("is-held", on && ambient.held);
      button.setAttr("aria-label", on ? (ambient.held ? t("环境音（播客播放中，已暂停）") : t("关闭环境音")) : t("播放环境音"));
    };
    button.addEventListener("click", async () => {
      await ambient.toggle(pack);
      update();
    });
    update();
    this.ambientUnsubscribe = ambient.onChange(update);
  }

  private async renderHome(main: HTMLElement): Promise<void> {
    const items = this.currentItems();
    const source = this.activeSource();
    if (source?.kind === "podlink") {
      this.renderHomeBanner(main, source, items.length, true);
      this.renderPodcastLinkLibrary(main, source, items);
      return;
    }
    if (source?.kind === "video") {
      this.renderHomeBanner(main, source, items.length, false);
      this.renderVideoLibrary(main, source, items);
      return;
    }
    if (this.isMusicMode()) {
      this.renderHomeBanner(main, source, items.length, false);
      await this.renderMusicLibrary(main, items);
      return;
    }
    if (this.isPodcastMode()) {
      this.renderHomeBanner(main, source, items.length, true);
      this.renderPodcastLibrary(main, "Podcast", items);
      return;
    }
    this.renderHomeBanner(main, source, items.length, false);

    const isDashboardHome = this.activeSourceId === "today";
    const metricItems = isDashboardHome ? this.plugin.indexer.all(this.enabledSources(), 120) : items;
    const metrics = main.createEl("section", { cls: "cld-metrics", attr: { "aria-label": t("内容概览") } });
    const today = metricItems.filter((item) => Date.now() - item.modified < 24 * 60 * 60 * 1000).length;
    const books = metricItems.filter((item) => item.kind === "book").length;
    const audio = metricItems.filter((item) => item.kind === "podcast").length;
    this.metric(metrics, "today", t("今日"), String(today), Math.min(100, today * 12));
    if (isDashboardHome) this.metric(metrics, "usage", t("使用时间"), formatUsage(this.plugin.todayUsageMinutes()), Math.min(100, this.plugin.todayUsageMinutes() / 1.2));
    this.metric(metrics, "books", t("阅读"), String(books), Math.min(100, books * 9));
    this.metric(metrics, "audio", t("收听"), String(audio), Math.min(100, audio * 13));

    if (!items.length) {
      const empty = main.createDiv({ cls: "cld-empty cld-glass" });
      empty.createEl("h3", { text: t("这个栏目还没有内容") });
      empty.createEl("p", { text: t("在设置中选择一个包含笔记或音频的 Vault 文件夹。") });
      return;
    }
    if (isDashboardHome) {
      await this.renderDailyInspiration(main);
      this.renderActivity(main, metricItems);
    }

    const sectionHead = main.createDiv({ cls: "cld-section-head cld-recent-head" });
    sectionHead.createEl("strong", { text: isDashboardHome ? t("最近查看") : source?.name || t("内容") });
    const hasViewedItems = isDashboardHome && items.some((item) => this.plugin.viewedAt(item.file) > 0);
    sectionHead.createEl("small", {
      text: isDashboardHome && !hasViewedItems ? t("暂无查看记录 · 先展示最新文章") : t("{count} 项", { count: items.length }),
    });
    const grid = main.createDiv({ cls: "cld-library-grid cld-recent-grid" });
    for (const item of items.slice(0, 20)) this.renderContentCard(grid, item);
  }

  /** 播客收藏: followed shows plus episodes saved from Apple Podcasts / 小宇宙 / Spotify links. */
  private renderPodcastLinkLibrary(main: HTMLElement, source: ContentSource, items: ContentItem[]): void {
    const episodes = items.filter((item) => item.file.extension === "md");
    const shows = this.plugin.settings.podcastSubscriptions.filter((entry) => (
      entry.sourceId === source.id || !this.plugin.settings.sources.some((other) => other.id === entry.sourceId)
    ));
    // Opening the page counts as a chance to look for new episodes (throttled in the plugin).
    if (shows.length) void this.plugin.checkPodcastSubscriptions();
    const sectionHead = main.createDiv({ cls: "cld-section-head cld-music-section-head" });
    const heading = sectionHead.createDiv();
    heading.createEl("strong", { text: t("播客收藏") });
    heading.createEl("p", { text: t("粘贴 Apple 播客、小宇宙或 Spotify 的单集或节目主页链接；关注的节目有更新会自动拉取") });
    const actions = sectionHead.createDiv({ cls: "cld-music-section-actions" });
    actions.createEl("small", { text: t("{count} 期", { count: episodes.length }) });
    if (shows.length) {
      const check = actions.createEl("button", { cls: "cld-text-button", text: t("检查更新"), attr: { type: "button" } });
      check.addEventListener("click", () => void this.checkShows(check));
    }
    const add = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("添加播客"), attr: { type: "button" } });
    add.addEventListener("click", () => {
      new PodcastLinkModal(this.app, source.name, async (link, follow) => {
        const notice = new Notice(t("正在获取节目信息…"), 0);
        try {
          if (follow) {
            const result = await this.plugin.subscribePodcast(source, link);
            notice.hide();
            new Notice(result.added
              ? t("已关注：{name}，最新一期已加入，以后有更新会自动拉取", { name: result.title })
              : t("已关注：{name}", { name: result.title }), 6000);
          } else {
            const { file, episode } = await this.plugin.createPodcastEpisodeNote(source, link);
            notice.hide();
            if (episode.fromShowLink) new Notice(t("这是节目主页链接，已添加最新一期：{name}", { name: episode.title }), 6000);
            else new Notice(t("已添加：{name}", { name: file.basename }));
            if (episode.platform === "spotify" && !episode.audioUrl) new Notice(t("Spotify 不提供音频文件，这一期会用 Spotify 播放器播放。"), 6000);
          }
          await this.refresh();
        } catch (error) {
          notice.hide();
          throw error;
        }
      }).open();
    });
    if (shows.length) this.renderFollowedShows(main, shows, episodes);
    if (!episodes.length) {
      const empty = main.createDiv({ cls: "cld-empty cld-glass" });
      empty.createEl("strong", { text: t("还没有播客") });
      empty.createEl("p", { text: t("点击右上角“添加播客”，粘贴分享链接即可。") });
      return;
    }
    const grid = main.createDiv({ cls: "cld-library-grid cld-recent-grid" });
    for (const item of episodes) this.renderContentCard(grid, item);
  }

  /** 视频收藏: YouTube, Bilibili, Quark Drive and uploaded local videos saved as notes with timestamped key points. */
  private renderVideoLibrary(main: HTMLElement, source: ContentSource, items: ContentItem[]): void {
    const videos = items.filter((item) => item.file.extension === "md");
    const sectionHead = main.createDiv({ cls: "cld-section-head cld-music-section-head" });
    const heading = sectionHead.createDiv();
    heading.createEl("strong", { text: t("视频收藏") });
    heading.createEl("p", { text: t("粘贴 YouTube、B站、抖音、小红书或夸克网盘链接，也可上传本地视频；有创作者章节的视频会自动生成带时间戳的要点") });
    const actions = sectionHead.createDiv({ cls: "cld-music-section-actions" });
    actions.createEl("small", { text: t("{count} 个视频", { count: videos.length }) });
    const upload = actions.createEl("button", { cls: "cld-text-button", text: t("上传本地视频"), attr: { type: "button", title: t("支持 MP4、MOV、WebM、M4V、MKV") } });
    upload.addEventListener("click", () => this.pickLocalVideos(source));
    const add = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("添加视频"), attr: { type: "button" } });
    add.addEventListener("click", () => {
      new VideoLinkModal(this.app, source.name, async (link, title) => {
        const notice = new Notice(t("正在获取视频信息…"), 0);
        try {
          const { file, video, existed } = await this.plugin.createVideoNote(source, link, title);
          notice.hide();
          if (existed) new Notice(t("这个视频已经收藏过了：{name}", { name: file.basename }), 5000);
          else if (video.platform === "quark") new Notice(t("已添加：{name}。第一次播放时请先在播放器里登录夸克网盘。", { name: file.basename }), 6000);
          else if (video.platform === "douyin" || video.platform === "xiaohongshu") new Notice(t("已添加：{name}。如果播放时提示登录，点右上角登录一次即可。", { name: file.basename }), 5000);
          else if (video.chapters.length) new Notice(t("已添加：{name}（{count} 个要点）", { name: file.basename, count: video.chapters.length }), 5000);
          else new Notice(t("已添加：{name}。这个视频没有创作者章节，暂时没有要点。", { name: file.basename }), 6000);
          await this.refresh();
        } catch (error) {
          notice.hide();
          throw error;
        }
      }).open();
    });
    if (!videos.length) {
      const empty = main.createDiv({ cls: "cld-empty cld-glass" });
      empty.createEl("strong", { text: t("还没有视频") });
      empty.createEl("p", { text: t("点击右上角“添加视频”粘贴链接，或点“上传本地视频”导入电脑里的视频文件。") });
      return;
    }
    const grid = main.createDiv({ cls: "cld-library-grid cld-recent-grid" });
    for (const item of videos) this.renderContentCard(grid, item);
  }

  private pickLocalVideos(source: ContentSource): void {
    const input = this.contentEl.ownerDocument.createElement("input");
    input.type = "file";
    input.accept = "video/*,.mp4,.mov,.webm,.m4v,.mkv,.ogv";
    input.multiple = true;
    input.addEventListener("change", async () => {
      const selected = Array.from(input.files ?? []);
      if (!selected.length) return;
      let added = 0;
      for (const file of selected) {
        const notice = new Notice(t("正在导入视频：{name}…", { name: file.name }), 0);
        try {
          await this.plugin.importLocalVideo(source, file);
          added += 1;
        } catch (error) {
          new Notice(error instanceof Error ? error.message : t("导入失败：{name}", { name: file.name }), 6000);
        } finally {
          notice.hide();
        }
      }
      if (added) {
        new Notice(t("已导入 {count} 个本地视频", { count: added }));
        await this.refresh();
      }
    }, { once: true });
    input.click();
  }

  private resolveVaultMedia(path: string, origin?: TFile): string {
    const resolved = this.plugin.indexer.resolveResource(path, origin);
    if (resolved) return resolved;
    const normalized = normalizePath(path.replace(/^\/+/, ""));
    return normalized ? this.app.vault.adapter.getResourcePath(normalized) : "";
  }

  private openLocalVaultFile(path: string): void {
    const normalized = normalizePath(path.replace(/^\/+/, ""));
    const host = this.app as unknown as { openWithDefaultApp?: (filePath: string) => void };
    if (normalized && typeof host.openWithDefaultApp === "function") {
      host.openWithDefaultApp(normalized);
      return;
    }
    new Notice(t("文件路径：{path}", { path: normalized || path }));
  }

  private videoOf(item: ContentItem): { platform: VideoPlatform; videoId: string; part: number; url: string } | null {
    const frontmatter = (this.app.metadataCache.getFileCache(item.file)?.frontmatter ?? {}) as Record<string, unknown>;
    return videoFromFrontmatter(frontmatter);
  }

  /**
   * Top of a video note. The player itself lives outside the page (so a dashboard refresh never
   * reloads it) and is laid over this spot; scrolled out of view, it shrinks to the small window.
   */
  private renderVideoPoster(parent: HTMLElement, item: ContentItem): void {
    const video = this.videoOf(item);
    const box = parent.createDiv({ cls: "cld-video-poster cld-glass" });
    const override = this.plugin.settings.coverOverrides[item.file.path] || "";
    const coverUrl = this.plugin.indexer.resolveResource(override, item.file) || item.cover;
    // A div, not a <button>: the dashboard's button styles would override the frame's size.
    const stage = box.createDiv({ cls: "cld-video-poster-stage", attr: { role: "button", tabindex: "0", "aria-label": t("在 Obsidian 里播放") } });
    if (coverUrl) stage.style.backgroundImage = `url("${coverUrl.replace(/"/g, "%22")}")`;
    const play = stage.createSpan({ cls: "cld-video-poster-play" });
    setIcon(play, "play");
    // Frame follows the video's own shape (a 9:16 Bilibili video gets a tall frame, not black bars).
    const savedAspect = Number(this.app.metadataCache.getFileCache(item.file)?.frontmatter?.aspect) || 0;
    if (savedAspect > 0) this.applyVideoAspect(stage, savedAspect);
    else if (video) {
      void this.plugin.videoAspect(item.file).then((aspect) => {
        if (aspect > 0 && stage.isConnected) this.applyVideoAspect(stage, aspect);
      });
    }
    const bar = box.createDiv({ cls: "cld-video-poster-bar" });
    const label = bar.createDiv();
    label.createEl("small", { text: video ? `${t(VIDEO_PLATFORM_LABELS[video.platform])}${item.subtitle && item.subtitle !== item.source.name ? ` · ${item.subtitle}` : ""}` : t("视频") });
    label.createEl("span", { text: t("点下面要点里的时间戳，播放器会跳到那个位置") });
    const buttons = bar.createDiv({ cls: "cld-video-poster-actions" });
    const mode = buttons.createEl("button", { cls: "cld-text-button", attr: { type: "button" } });
    const updateMode = () => {
      mode.setText(this.videoInline ? t("小窗播放") : t("回到页面内播放"));
      mode.toggleClass("is-hidden", !(this.videoDock?.path === item.file.path));
    };
    mode.addEventListener("click", () => {
      this.videoInline = !this.videoInline;
      updateMode();
      this.syncVideoDock();
    });
    if (video?.platform === "bilibili" && Platform.isDesktopApp) {
      // Guests only get low quality; logging in inside Obsidian unlocks 720P/1080P.
      const login = buttons.createEl("button", { cls: "cld-text-button", text: t("登录 B站提升清晰度"), attr: { type: "button", title: t("B站内嵌播放器不登录最高 360P") } });
      login.addEventListener("click", () => {
        openSiteLogin(this.app, t("登录 B站"), "https://passport.bilibili.com/login", (url) => !/passport\.bilibili\.com/i.test(url) && /bilibili\.com/i.test(url), () => this.reloadVideoDock(item));
      });
    }
    if (video?.platform === "quark" && Platform.isDesktopApp) {
      const login = buttons.createEl("button", { cls: "cld-text-button", text: t("登录夸克网盘"), attr: { type: "button" } });
      login.addEventListener("click", () => {
        openSiteLogin(this.app, t("登录夸克网盘"), "https://pan.quark.cn/", isQuarkLoggedInUrl, () => this.reloadVideoDock(item));
      });
    }
    if (video?.platform === "youtube" && Platform.isDesktopApp) {
      const login = buttons.createEl("button", { cls: "cld-text-button", text: t("登录 YouTube"), attr: { type: "button", title: t("遇到 YouTube 要求登录验证时，在这里登录一次即可") } });
      login.addEventListener("click", () => {
        this.openYouTubeLogin(() => this.reloadVideoDock(item));
      });
    }
    if (video?.platform === "douyin" && Platform.isDesktopApp) {
      const login = buttons.createEl("button", { cls: "cld-text-button", text: t("登录抖音"), attr: { type: "button", title: t("遇到抖音要求登录时，在这里扫码登录一次即可") } });
      login.addEventListener("click", () => {
        this.openShortVideoLogin("douyin", () => this.reloadVideoDock(item));
      });
    }
    if (video?.platform === "xiaohongshu" && Platform.isDesktopApp) {
      const login = buttons.createEl("button", { cls: "cld-text-button", text: t("登录小红书"), attr: { type: "button", title: t("遇到小红书要求登录时，在这里扫码登录一次即可") } });
      login.addEventListener("click", () => {
        this.openShortVideoLogin("xiaohongshu", () => this.reloadVideoDock(item));
      });
    }
    const open = buttons.createEl("button", { cls: "cld-text-button", text: video?.platform === "local" ? t("系统播放器打开 ↗") : t("浏览器打开 ↗"), attr: { type: "button" } });
    open.addEventListener("click", () => {
      if (video?.platform === "local") {
        this.openLocalVaultFile(video.url);
        return;
      }
      const at = this.videoDock?.path === item.file.path ? this.videoDock.last : 0;
      void openExternalUrl(video ? videoUrlAt(video.url, video.platform, at) : item.externalUrl);
    });
    if (!video) {
      stage.addClass("is-disabled");
      return;
    }
    this.setVideoAnchor(item.file.path, stage);
    const start = () => {
      this.videoInline = true;
      this.playVideoInDock(item);
      updateMode();
    };
    stage.addEventListener("click", start);
    stage.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); start(); } });
    // Opening a video note shows its player, without interrupting something already playing.
    // (On mobile webview-only platforms can only open in the browser, so they wait for a tap there.)
    const webviewOnly = video.platform === "quark" || video.platform === "douyin" || video.platform === "xiaohongshu";
    if (!this.youTubeDock && !(webviewOnly && !Platform.isDesktopApp)) this.playVideoInDock(item, undefined, false);
    updateMode();
    this.syncVideoDock();
  }

  /** Reloads the video player (after logging in), or starts it if it isn't open. */
  private reloadVideoDock(item: ContentItem): void {
    const current = this.videoDock;
    if (current && current.path === item.file.path && this.dockWebview?.isConnected) {
      current.loaded = false;
      if (current.platform === "quark" || current.platform === "douyin" || current.platform === "xiaohongshu") current.pendingSeek = current.last || null;
      const nextUrl = (current.platform === "quark" || current.platform === "douyin" || current.platform === "xiaohongshu")
        ? current.url
        : current.platform === "youtube"
          ? youTubeWatchUrl(current.url, { start: current.last, keepList: false })
          : biliPageUrl(current.videoId, current.part, current.last);
      if (this.dockWebview.getAttribute("src") === nextUrl && typeof this.dockWebview.reload === "function") {
        this.dockWebview.reload();
      } else {
        this.dockWebview.setAttribute("src", nextUrl);
      }
      return;
    }
    if (current && current.path === item.file.path && this.dockFrame?.isConnected) {
      this.dockFrame.src = videoEmbedUrl(current.platform, current.videoId, current.part, current.last, false);
      return;
    }
    this.playVideoInDock(item, undefined, false);
  }

  private applyVideoAspect(stage: HTMLElement, aspect: number): void {
    stage.style.setProperty("--cld-video-aspect", String(aspect));
    stage.toggleClass("is-vertical", aspect < 1);
    if (this.videoDock?.path === this.videoAnchor?.path && this.videoAnchor?.el === stage) {
      this.youTubeDock?.style.setProperty("--cld-video-aspect", String(aspect));
    }
    this.syncVideoDock();
    window.requestAnimationFrame(() => this.syncVideoDock());
  }

  private setVideoAnchor(path: string, el: HTMLElement): void {
    this.videoAnchor = { path, el };
    this.videoAnchorObserver?.disconnect();
    this.videoAnchorObserver = new ResizeObserver(() => this.syncVideoDock());
    this.videoAnchorObserver.observe(el);
  }

  /** Lays the player over its note's top spot, or lets it float as the small window. */
  private syncVideoDock(): void {
    if (this.videoSyncQueued) return;
    this.videoSyncQueued = true;
    window.requestAnimationFrame(() => {
      this.videoSyncQueued = false;
      const dock = this.youTubeDock;
      if (!dock) return;
      const anchor = this.videoAnchor;
      const host = this.containerEl.getBoundingClientRect();
      const view = this.contentEl.getBoundingClientRect();
      const rect = anchor?.el.isConnected ? anchor.el.getBoundingClientRect() : null;
      const visible = rect && rect.height > 0
        ? Math.max(0, Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top)) / rect.height
        : 0;
      const inline = Boolean(this.videoInline && this.videoDock && anchor && anchor.path === this.videoDock.path && rect && visible >= 0.5);
      if (inline && rect) {
        dock.addClass("is-inline");
        dock.setCssStyles({
          left: `${rect.left - host.left}px`,
          top: `${rect.top - host.top}px`,
          width: `${rect.width}px`,
          right: "auto",
          bottom: "auto",
          clipPath: `inset(${Math.max(0, view.top - rect.top)}px 0 ${Math.max(0, rect.bottom - view.bottom)}px 0 round 12px)`,
        });
        dock.style.setProperty("--cld-inline-height", `${rect.height}px`);
        return;
      }
      if (!dock.hasClass("is-inline")) return;
      dock.removeClass("is-inline");
      dock.setCssStyles({ left: "", top: "", width: "", right: "", bottom: "", clipPath: "" });
      dock.style.removeProperty("--cld-inline-height");
      if (this.youTubeDockPosition) this.placeYouTubeDock(this.youTubeDockPosition.left, this.youTubeDockPosition.top);
    });
  }

  /** Plays a video note in the floating player; with `seconds`, jumps there (and starts playing). */
  private playVideoInDock(item: ContentItem, seconds?: number, autoplay = true): void {
    const video = this.videoOf(item);
    if (!video) {
      if (item.externalUrl) void openExternalUrl(item.externalUrl);
      return;
    }
    const current = this.videoDock;
    if (current && current.path === item.file.path && this.dockMedia?.isConnected) {
      if (this.youTubeDockMinimized) {
        this.youTubeDockMinimized = false;
        this.youTubeDock?.removeClass("is-minimized");
      }
      if (seconds === undefined) return;
      current.last = seconds;
      if (this.dockMedia.readyState >= 1) {
        this.dockMedia.currentTime = seconds;
        void this.dockMedia.play().catch(() => undefined);
      } else {
        current.pendingSeek = seconds;
      }
      return;
    }
    if (current && current.path === item.file.path && this.dockWebview?.isConnected) {
      if (this.youTubeDockMinimized) {
        this.youTubeDockMinimized = false;
        this.youTubeDock?.removeClass("is-minimized");
      }
      if (seconds === undefined) return;
      current.last = seconds;
      if (current.loaded) void this.dockWebview.executeJavaScript(webSeekScript(seconds)).catch(() => undefined);
      else if (current.platform === "bilibili") this.dockWebview.setAttribute("src", biliPageUrl(current.videoId, current.part, seconds));
      else if (current.platform === "youtube") this.dockWebview.setAttribute("src", youTubeWatchUrl(current.url, { start: seconds, keepList: false }));
      else current.pendingSeek = seconds;
      return;
    }
    if (current && current.path === item.file.path && this.dockFrame?.isConnected) {
      if (this.youTubeDockMinimized) {
        this.youTubeDockMinimized = false;
        this.youTubeDock?.removeClass("is-minimized");
      }
      if (seconds === undefined) return;
      current.last = seconds;
      if (current.platform === "youtube" && current.loaded && this.dockFrame.contentWindow) {
        const target = this.dockFrame.contentWindow;
        target.postMessage(JSON.stringify({ event: "command", func: "seekTo", args: [seconds, true], id: 1, channel: "widget" }), "*");
        target.postMessage(JSON.stringify({ event: "command", func: "playVideo", args: [], id: 1, channel: "widget" }), "*");
      } else {
        // Bilibili's player has no seek API for embeds: reload it at the new time.
        this.dockFrame.src = videoEmbedUrl(current.platform, current.videoId, current.part, seconds, true);
      }
      return;
    }
    this.stopMusicQueue();
    const start = seconds ?? 0;
    const src = videoEmbedUrl(video.platform, video.videoId, video.part, start, autoplay || seconds !== undefined);
    if ((video.platform === "quark" || video.platform === "douyin" || video.platform === "xiaohongshu") && !Platform.isDesktopApp) {
      void openExternalUrl(video.url);
      return;
    }
    const needsPendingSeek = video.platform === "quark" || video.platform === "local" || video.platform === "douyin" || video.platform === "xiaohongshu";
    const state = { path: item.file.path, ...video, loaded: false, last: start, pendingSeek: needsPendingSeek && start > 0 ? start : null as number | null };
    const playNow = autoplay || seconds !== undefined;
    let webview: BiliWebview | null = null;
    let dockOptions: { onLogin?: () => void; loginLabel?: string; onReload?: () => void; media?: HTMLMediaElement | null; externalLabel?: string; onExternal?: () => void } = {};
    if (video.platform === "local") {
      const mediaUrl = this.resolveVaultMedia(video.url, item.file);
      if (!mediaUrl) {
        new Notice(t("找不到这个本地视频文件：{path}", { path: video.url }), 6000);
        return;
      }
      const videoEl = document.createElement("video");
      videoEl.src = mediaUrl;
      videoEl.controls = true;
      videoEl.playsInline = true;
      videoEl.preload = "metadata";
      videoEl.addEventListener("loadedmetadata", () => {
        state.loaded = true;
        const target = state.pendingSeek ?? (start > 0 ? start : null);
        state.pendingSeek = null;
        if (target !== null) videoEl.currentTime = target;
        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          const aspect = Math.round((videoEl.videoWidth / videoEl.videoHeight) * 10000) / 10000;
          this.youTubeDock?.style.setProperty("--cld-video-aspect", String(aspect));
        }
        if (playNow) void videoEl.play().catch(() => undefined);
      }, { once: true });
      videoEl.addEventListener("timeupdate", () => {
        state.last = videoEl.currentTime;
      });
      dockOptions = {
        media: videoEl,
        externalLabel: t("系统播放器打开 ↗"),
        onExternal: () => this.openLocalVaultFile(video.url),
      };
    } else if (video.platform === "bilibili" && Platform.isDesktopApp) {
      webview = createBiliWebview(video.videoId, video.part, start, playNow, () => { state.loaded = true; });
    } else if (video.platform === "youtube" && Platform.isDesktopApp) {
      const watchUrl = youTubeWatchUrl(video.url, { start, keepList: false });
      if (watchUrl) {
        webview = createYouTubeWebview({
          url: watchUrl,
          autoplay: playNow,
          mode: "video",
          onReady: () => { state.loaded = true; },
          onLoginNeeded: () => this.notifyYouTubeLoginNeeded(),
          onRequestLogin: () => this.openYouTubeLogin(() => this.reloadVideoDock(item)),
        });
        dockOptions = {
          onLogin: () => this.openYouTubeLogin(() => this.reloadVideoDock(item)),
          onReload: () => this.reloadVideoDock(item),
        };
      }
    } else if ((video.platform === "douyin" || video.platform === "xiaohongshu") && Platform.isDesktopApp) {
      const sitePlatform = video.platform;
      webview = createShortVideoWebview({
        platform: sitePlatform,
        url: video.url,
        autoplay: playNow,
        onReady: (view) => {
          state.loaded = true;
          if (state.pendingSeek !== null) {
            void view.executeJavaScript(webSeekScript(state.pendingSeek)).catch(() => undefined);
            state.pendingSeek = null;
          }
        },
        onAspect: (detected) => {
          if (detected <= 0) return;
          if (this.videoAnchor?.path === item.file.path && this.videoAnchor.el.isConnected) {
            this.applyVideoAspect(this.videoAnchor.el, detected);
          } else if (this.videoDock?.path === item.file.path) {
            this.youTubeDock?.style.setProperty("--cld-video-aspect", String(detected));
          }
          void this.plugin.setVideoAspect(item.file, detected);
        },
        onTitle: (detectedTitle) => {
          void this.adoptShortVideoTitle(item, sitePlatform, detectedTitle);
        },
        onRequestLogin: () => {
          this.openShortVideoLogin(sitePlatform, () => this.reloadVideoDock(item));
        },
      });
      dockOptions = {
        onLogin: () => this.openShortVideoLogin(sitePlatform, () => this.reloadVideoDock(item)),
        loginLabel: sitePlatform === "douyin" ? t("登录抖音") : t("登录小红书"),
        onReload: () => this.reloadVideoDock(item),
      };
    } else if (video.platform === "quark") {
      webview = createQuarkWebview(video.url, playNow, (view) => {
        state.loaded = true;
        if (state.pendingSeek !== null) {
          void view.executeJavaScript(webSeekScript(state.pendingSeek)).catch(() => undefined);
          state.pendingSeek = null;
        }
        void this.adoptQuarkTitle(item, view);
      }, () => {
        // Not signed in: show the big centred login window instead of the cramped player.
        if (this.quarkLoginOpen) return;
        this.quarkLoginOpen = true;
        openSiteLogin(this.app, t("登录夸克网盘"), "https://pan.quark.cn/", isQuarkLoggedInUrl, () => {
          this.quarkLoginOpen = false;
          this.reloadVideoDock(item);
        });
      });
    }
    this.openPlayerDock(item.title, src, () => videoUrlAt(state.url, state.platform, state.last), null, false, webview, dockOptions);
    this.videoDock = state;
    this.youTubeDock?.addClass("is-video");
    const aspect = Number(this.app.metadataCache.getFileCache(item.file)?.frontmatter?.aspect) || 0;
    if (aspect > 0) this.youTubeDock?.style.setProperty("--cld-video-aspect", String(aspect));
    this.syncVideoDock();
    const frame = this.dockFrame as HTMLIFrameElement | null;
    frame?.addEventListener("load", () => {
      state.loaded = true;
      if (state.platform === "youtube") frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*");
    });
  }

  /** A new 夸克网盘 video note is named after the file shown in Quark's player. */
  private async adoptQuarkTitle(item: ContentItem, view: BiliWebview): Promise<void> {
    const title = String(this.app.metadataCache.getFileCache(item.file)?.frontmatter?.title || "");
    if (title && title !== QUARK_PLACEHOLDER_TITLE && title !== t(QUARK_PLACEHOLDER_TITLE)) return;
    try {
      const name = String(await view.executeJavaScript(QUARK_TITLE_SCRIPT) || "").trim();
      if (!name) return;
      await this.plugin.setVideoTitle(item.file, name);
      new Notice(t("已识别视频名称：{name}", { name }));
    } catch {
      // Keep the placeholder; the user can rename the note.
    }
  }

  /** Replaces placeholder titles ("抖音视频" / "小红书视频") with the real title read from the player page. */
  private async adoptShortVideoTitle(item: ContentItem, platform: "douyin" | "xiaohongshu", detected: string): Promise<void> {
    const clean = detected.trim();
    if (!clean) return;
    const current = String(this.app.metadataCache.getFileCache(item.file)?.frontmatter?.title || "");
    const placeholder = platform === "douyin" ? DOUYIN_PLACEHOLDER_TITLE : XHS_PLACEHOLDER_TITLE;
    if (current && current !== placeholder && current !== t(placeholder)) return;
    try {
      await this.plugin.setVideoTitle(item.file, clean);
      new Notice(t("已识别视频名称：{name}", { name: clean }));
    } catch {
      // Keep placeholder.
    }
  }

  private confirmDeleteVideo(item: ContentItem): void {
    new ConfirmDeleteModal(this.app, item.title, async () => {
      if (this.videoDock?.path === item.file.path) this.closeYouTubeDock();
      await this.plugin.deleteVideoNote(item.file);
      if (this.selected?.id === item.id) {
        this.selected = null;
        this.detailOpen = false;
      }
      new Notice(t("已删除：{name}（可在废纸篓恢复）", { name: item.title }));
      await this.refresh();
    }).open();
  }

  private renderFollowedShows(main: HTMLElement, shows: PodcastSubscription[], episodes: ContentItem[]): void {
    const wrap = main.createDiv({ cls: "cld-followed-shows" });
    wrap.createEl("small", { cls: "cld-followed-label", text: t("关注的节目 · {count}", { count: shows.length }) });
    const row = wrap.createDiv({ cls: "cld-followed-row" });
    for (const show of shows) {
      const card = row.createDiv({ cls: "cld-followed-show cld-glass" });
      const cover = card.createDiv({ cls: "cld-followed-cover" });
      if (show.cover) cover.style.backgroundImage = `url("${show.cover.replace(/"/g, "%22")}")`;
      else setIcon(cover, "podcast");
      const copy = card.createDiv({ cls: "cld-followed-copy" });
      copy.createEl("strong", { text: show.title });
      const count = episodes.filter((item) => item.subtitle === show.title).length;
      copy.createEl("small", { text: `${t("{count} 期", { count })} · ${t("{time}检查", { time: relativeTime(show.lastChecked) })}` });
      const tools = card.createDiv({ cls: "cld-followed-tools" });
      const check = tools.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("检查更新"), title: t("检查更新") } });
      setIcon(check, "refresh-cw");
      check.addEventListener("click", () => void this.checkShows(check, show.id));
      const remove = tools.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("取消关注"), title: t("取消关注") } });
      setIcon(remove, "user-minus");
      remove.addEventListener("click", () => {
        new ConfirmModal(this.app, t("取消关注“{name}”？", { name: show.title }), t("已经收藏的单集会保留，以后不再自动拉取这个节目的更新。"), t("取消关注"), async () => {
          await this.plugin.unsubscribePodcast(show.id);
          new Notice(t("已取消关注：{name}", { name: show.title }));
          await this.refresh();
        }).open();
      });
    }
  }

  private async checkShows(button: HTMLButtonElement, onlyId = ""): Promise<void> {
    button.disabled = true;
    button.addClass("is-loading");
    try {
      const added = await this.plugin.checkPodcastSubscriptions(true, onlyId);
      if (!added) new Notice(t("没有新的一期"));
    } finally {
      button.disabled = false;
      button.removeClass("is-loading");
    }
    await this.refresh();
  }

  private confirmDeletePodcastEpisode(item: ContentItem): void {
    new ConfirmDeleteModal(this.app, item.title, async () => {
      if (this.audioItemId === item.id || this.selected?.id === item.id) this.destroyAudio();
      await this.plugin.deletePodcastEpisodeNote(item.file);
      if (this.selected?.id === item.id) {
        this.selected = null;
        this.detailOpen = false;
      }
      new Notice(t("已删除：{name}（可在废纸篓恢复）", { name: item.title }));
      await this.refresh();
    }).open();
  }

  private async renderMusicLibrary(main: HTMLElement, items: ContentItem[]): Promise<void> {
    const playlists = items.filter((item) => Boolean(item.playlistUrl || item.audioPath));
    const sectionHead = main.createDiv({ cls: "cld-section-head cld-music-section-head" });
    const heading = sectionHead.createDiv();
    heading.createEl("strong", { text: t("音乐收藏") });
    heading.createEl("p", { text: t("支持网易云、QQ 音乐、YouTube 链接和本地音频；网易云、YouTube 和本地音频可以直接在这里播放") });
    const actions = sectionHead.createDiv({ cls: "cld-music-section-actions" });
    actions.createEl("small", { text: t("{count} 项收藏", { count: playlists.length }) });
    if (playlists.length) {
      const playAll = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("▶ 顺序循环播放"), attr: { type: "button", title: t("从上到下依次播放收藏，播完回到第一个") } });
      playAll.addEventListener("click", () => void this.startCollectionQueue(playlists));
    }
    if (Platform.isDesktopApp && playlists.some((item) => isYouTubeUrl(item.playlistUrl))) {
      const loginYt = actions.createEl("button", { cls: "cld-text-button", text: t("登录 YouTube"), attr: { type: "button", title: t("遇到 YouTube 要求登录验证时，在这里登录一次即可") } });
      loginYt.addEventListener("click", () => this.openYouTubeLogin());
    }
    const upload = actions.createEl("button", { cls: "cld-text-button", text: t("上传本地音频"), attr: { type: "button", title: t("支持 MP3、M4A、WAV、FLAC、AAC、OGG") } });
    upload.addEventListener("click", () => {
      const source = this.activeSource();
      if (source) this.pickLocalMusic(source);
    });
    const add = actions.createEl("button", { cls: "cld-text-button", text: t("添加音乐"), attr: { type: "button" } });
    add.addEventListener("click", () => {
      const source = this.activeSource();
      if (!source) return;
      new MusicPlaylistModal(this.app, source.name, async (shared, customTitle) => {
        const url = await this.plugin.resolveMusicShareLink(shared);
        if (!isSupportedMusicUrl(url)) throw new Error(t("没能识别这个链接。请在音乐 App 里点“分享 → 复制链接”后再粘贴。"));
        const playlist = await this.loadMusicCollection(url);
        const isSong = playlist?.collectionType === "song" || Boolean(netEaseSongId(url));
        const fallbackName = isYouTubeUrl(url) ? t("YouTube 视频") : isQqMusicUrl(url) ? t("QQ音乐歌单") : isSong ? t("网易云单曲") : t("网易云歌单");
        const name = customTitle || (playlist?.collectionType === "song" && playlist.creator ? `${playlist.title} - ${playlist.creator}` : playlist?.title) || fallbackName;
        const file = await this.plugin.createMusicPlaylistNote(source, url, name);
        new Notice(t("已添加：{name}", { name: file.basename }));
        await this.refresh();
      }).open();
    });
    if (!playlists.length) {
      const empty = main.createDiv({ cls: "cld-empty cld-glass" });
      empty.createEl("h3", { text: t("还没有收藏的音乐") });
      empty.createEl("p", { text: t("点击右上角“添加音乐”粘贴链接，或点“上传本地音频”导入电脑里的音乐文件。") });
      return;
    }
    const detailItem = playlists.find((item) => item.file.path === this.musicDetailItemPath);
    if (detailItem) {
      const playlist = detailItem.playlistUrl ? await this.loadMusicCollection(detailItem.playlistUrl) : null;
      const preview = (!detailItem.playlistUrl || playlist?.cover) ? null : await this.plugin.getWebPreview(detailItem.playlistUrl);
      await this.renderMusicPlaylist(main, detailItem, playlist, preview);
      return;
    }
    const grid = main.createDiv({ cls: "cld-music-card-grid" });
    for (const item of playlists) {
      const playlist = item.playlistUrl ? await this.loadMusicCollection(item.playlistUrl) : null;
      const preview = (!item.playlistUrl || playlist?.cover) ? null : await this.plugin.getWebPreview(item.playlistUrl);
      this.renderMusicPlaylistCard(grid, item, playlist, preview);
    }
  }

  private pickLocalMusic(source: ContentSource): void {
    const input = this.contentEl.ownerDocument.createElement("input");
    input.type = "file";
    input.accept = "audio/*,.mp3,.m4a,.wav,.flac,.aac,.ogg,.opus";
    input.multiple = true;
    input.addEventListener("change", async () => {
      const selected = Array.from(input.files ?? []);
      if (!selected.length) return;
      let added = 0;
      for (const file of selected) {
        const notice = new Notice(t("正在导入音频：{name}…", { name: file.name }), 0);
        try {
          await this.plugin.importLocalMusic(source, file);
          added += 1;
        } catch (error) {
          new Notice(error instanceof Error ? error.message : t("导入失败：{name}", { name: file.name }), 6000);
        } finally {
          notice.hide();
        }
      }
      if (added) {
        new Notice(t("已导入 {count} 首本地音频", { count: added }));
        await this.refresh();
      }
    }, { once: true });
    input.click();
  }

  private renderMusicPlaylistCard(parent: HTMLElement, item: ContentItem, playlist: NetEasePlaylist | null, preview: WebPreview | null): void {
    const isLocal = !item.playlistUrl && Boolean(item.audioPath);
    const card = parent.createEl("button", { cls: "cld-music-card cld-glass", attr: { type: "button", "aria-label": t("打开{title}", { title: item.title }) } });
    const cover = card.createDiv({ cls: "cld-music-card-cover" });
    const coverUrl = playlist?.cover || item.cover || preview?.image || "";
    if (coverUrl) cover.style.backgroundImage = `url("${coverUrl.replace(/"/g, "%22")}")`;
    else {
      setIcon(cover.createSpan(), "music-2");
      cover.createEl("small", { text: isLocal ? t("本地") : t("音乐") });
    }
    const copy = card.createDiv({ cls: "cld-music-card-copy" });
    const ext = isLocal ? (item.audioPath.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase() || t("音频")) : "";
    const platform = isLocal ? t("本地音频") : musicPlatformLabel(item.playlistUrl);
    const contentType = isLocal ? ext : playlist?.collectionType === "video" ? t("视频") : playlist?.collectionType === "song" ? t("单曲") : playlist?.collectionType === "album" ? t("专辑") : isNetEaseProgramUrl(item.playlistUrl) ? t("节目") : t("歌单");
    copy.createEl("small", { text: `${platform} · ${contentType}` });
    copy.createEl("h3", { text: item.title });
    copy.createEl("p", { text: isLocal ? t("本地文件 · 点击播放") : playlist?.collectionType === "song" ? playlist.creator : playlist ? t("{count} 条内容 · 点击查看", { count: playlist.trackCount }) : t("点击查看详情") });
    card.addEventListener("click", () => {
      this.musicDetailItemPath = item.file.path;
      void this.refresh();
    });
    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const menu = new Menu();
      if (isLocal) menu.addItem((menuItem) => menuItem.setTitle(t("在这里播放")).setIcon("play").onClick(() => this.openLocalAudioDock(item.title, item.audioPath, item.file)));
      if (item.file.extension === "md") menu.addItem((menuItem) => menuItem.setTitle(t("编辑名称")).setIcon("pencil").onClick(() => this.openMusicPlaylistNameEditor(item)));
      menu.addItem((menuItem) => menuItem.setTitle(t("删除")).setIcon("trash-2").onClick(() => this.confirmDeleteMusicItem(item)));
      menu.showAtMouseEvent(event);
    });
  }

  private async renderMusicPlaylist(parent: HTMLElement, item: ContentItem, playlist: NetEasePlaylist | null, preview: WebPreview | null): Promise<void> {
    const isLocal = !item.playlistUrl && Boolean(item.audioPath);
    const back = parent.createEl("button", { cls: "cld-text-button cld-music-back", text: t("‹ 返回音乐收藏"), attr: { type: "button" } });
    back.addEventListener("click", () => {
      this.musicDetailItemPath = null;
      void this.refresh();
    });
    const card = parent.createDiv({ cls: "cld-music-playlist cld-glass" });
    const head = card.createDiv({ cls: "cld-music-playlist-head" });
    const cover = head.createDiv({ cls: "cld-music-playlist-cover" });
    const coverUrl = playlist?.cover || item.cover || preview?.image || "";
    if (coverUrl) cover.style.backgroundImage = `url("${coverUrl.replace(/"/g, "%22")}")`;
    else {
      setIcon(cover.createSpan(), "music-2");
      cover.createEl("small", { text: isLocal ? t("本地音频") : t("网易云歌单") });
    }
    const expanded = this.expandedMusicPlaylists.has(item.file.path);
    cover.setAttr("role", "button");
    cover.setAttr("tabindex", "0");
    cover.setAttr("aria-label", expanded ? t("收起列表") : t("展开列表"));
    cover.addEventListener("click", () => {
      if (expanded) this.expandedMusicPlaylists.delete(item.file.path);
      else this.expandedMusicPlaylists.add(item.file.path);
      void this.refresh();
    });
    cover.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      cover.click();
    });
    const copy = head.createDiv({ cls: "cld-music-playlist-copy" });
    const ext = isLocal ? (item.audioPath.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase() || t("音频")) : "";
    const platform = isLocal ? t("本地音频") : musicPlatformLabel(item.playlistUrl);
    const contentType = isLocal ? ext : playlist?.collectionType === "video" ? t("视频") : playlist?.collectionType === "song" ? t("单曲") : playlist?.collectionType === "album" ? t("专辑") : isNetEaseProgramUrl(item.playlistUrl) ? t("节目") : t("歌单");
    copy.createEl("small", { text: `${platform} · ${contentType}` });
    const title = copy.createEl("h3", { text: item.title, attr: { title: item.file.extension === "md" ? t("点击编辑名称") : "" } });
    if (item.file.extension === "md") title.addEventListener("click", () => this.openMusicPlaylistNameEditor(item));
    const fallbackText = isLocal
      ? item.audioPath
      : isNetEaseProgramUrl(item.playlistUrl)
        ? t("这是网易云节目链接，不是标准歌单；点击后打开对应页面")
        : isQqMusicUrl(item.playlistUrl)
          ? t("QQ 音乐歌单 · 点击后在 QQ 音乐 App 打开")
          : t("歌单暂时无法同步，仍可打开原始链接");
    copy.createEl("p", { text: playlist ? `${playlist.creator} · ${t("{count} 首歌曲", { count: playlist.trackCount })}` : fallbackText });
    const actions = head.createDiv({ cls: "cld-music-playlist-actions" });
    if (item.file.extension === "md") {
      const edit = actions.createEl("button", { cls: "cld-text-button", text: t("编辑名称"), attr: { type: "button" } });
      edit.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openMusicPlaylistNameEditor(item);
      });
    }
    const remove = actions.createEl("button", { cls: "cld-text-button mod-warning", text: t("删除"), attr: { type: "button" } });
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      this.confirmDeleteMusicItem(item);
    });
    if (isLocal) {
      const play = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("在这里播放"), attr: { type: "button" } });
      play.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openLocalAudioDock(item.title, item.audioPath, item.file);
      });
      const openFile = actions.createEl("button", { cls: "cld-text-button", text: t("系统打开 ↗"), attr: { type: "button" } });
      openFile.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openLocalVaultFile(item.audioPath);
      });
      card.createEl("small", { cls: "cld-music-track-more", text: t("本地音频，播放器会停靠在面板右下角，切换页面也不会停。单曲播放时会自动循环。") });
      return;
    }
    const isNetEase = !isQqMusicUrl(item.playlistUrl) && !isYouTubeUrl(item.playlistUrl);
    const listEmbed = isNetEase ? netEaseEmbed(item.playlistUrl) : null;
    const queueTracks = isNetEase && playlist?.tracks.length
      ? playlist.tracks.filter((track) => track.playable !== false && Boolean(netEaseEmbed(track.url))).map((track) => ({ title: track.title, url: track.url, duration: track.duration }))
      : [];
    if (queueTracks.length || listEmbed) {
      const playAll = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("▶ 循环播放"), attr: { type: "button", title: t("从第一首开始依次播放，播完回到开头") } });
      playAll.addEventListener("click", (event) => {
        event.stopPropagation();
        if (queueTracks.length) {
          this.startMusicQueue(queueTracks);
          return;
        }
        this.stopMusicQueue();
        if (listEmbed) this.openPlayerDock(item.title, listEmbed.src, item.playlistUrl, listEmbed.height);
      });
    }
    if (isYouTubeUrl(item.playlistUrl)) {
      const play = actions.createEl("button", { cls: "cld-text-button mod-cta", text: t("在这里播放"), attr: { type: "button" } });
      play.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openYouTubeDock(item.title, item.playlistUrl);
      });
      if (Platform.isDesktopApp) {
        const login = actions.createEl("button", { cls: "cld-text-button", text: t("登录 YouTube"), attr: { type: "button", title: t("遇到 YouTube 要求登录验证时，在这里登录一次即可") } });
        login.addEventListener("click", (event) => {
          event.stopPropagation();
          this.openYouTubeLogin();
        });
      }
      const browser = actions.createEl("button", { cls: "cld-text-button", text: t("浏览器打开 ↗"), attr: { type: "button" } });
      browser.addEventListener("click", (event) => {
        event.stopPropagation();
        void openExternalUrl(item.playlistUrl);
      });
      const canPlay = Platform.isDesktopApp ? Boolean(youTubeWatchUrl(item.playlistUrl)) : Boolean(youTubeEmbedUrl(item.playlistUrl));
      card.createEl("small", { cls: "cld-music-track-more", text: canPlay
        ? t("播放器会停靠在面板右下角，切换页面也不会停。单个视频会自动循环。")
        : t("这是 YouTube 自动生成的合辑，无法嵌入播放。请粘贴单个视频或自建播放列表（list=PL...）的链接。") });
      return;
    }
    if (!playlist?.tracks.length) {
      card.createEl("small", { cls: "cld-music-track-more", text: isQqMusicUrl(item.playlistUrl) ? t("QQ 音乐歌单的歌曲列表暂未同步，点击上方按钮在 App 中查看。") : t("这个链接没有可同步的歌曲列表，请确认它是 music.163.com/playlist?id=... 歌单链接。") });
      return;
    }
    if (queueTracks.length) {
      const blocked = playlist.tracks.filter((track) => track.playable === false).length;
      card.createEl("small", { cls: "cld-music-track-more", text: blocked
        ? t("点歌曲直接在这里播放。有 {count} 首因版权或 VIP 限制不能在这里播（灰色），循环播放时会自动跳过，可点“仅 App ↗”在 App 里听。", { count: blocked })
        : t("点歌曲直接在这里播放。部分歌曲因版权限制无法外链播放，可点右侧“App ↗”在 App 里听。") });
    }
    const visibleTracks = expanded ? playlist.tracks : playlist.tracks.slice(0, 500);
    const list = card.createDiv({ cls: "cld-music-track-list", attr: { role: "list" } });
    for (const [index, track] of visibleTracks.entries()) {
      const row = list.createEl("button", { cls: "cld-music-track", attr: { type: "button", role: "listitem" } });
      row.createSpan({ cls: "cld-music-track-number", text: String(index + 1).padStart(2, "0") });
      const trackCover = row.createSpan({ cls: "cld-music-track-cover" });
      if (track.cover) trackCover.style.backgroundImage = `url("${track.cover.replace(/"/g, "%22")}")`;
      else setIcon(trackCover, "music-2");
      const trackCopy = row.createSpan({ cls: "cld-music-track-copy" });
      trackCopy.createEl("strong", { text: track.title });
      trackCopy.createEl("small", { text: `${track.artist}${track.album ? ` · ${track.album}` : ""}` });
      const blockedTrack = track.playable === false;
      if (blockedTrack) row.addClass("is-unavailable");
      const trackEmbed = isQqMusicUrl(item.playlistUrl) || blockedTrack ? null : netEaseEmbed(track.url);
      const appLink = row.createSpan({ cls: "cld-music-track-open", text: trackEmbed ? t("App ↗") : blockedTrack ? t("仅 App ↗") : t("App 播放 ↗") });
      if (blockedTrack) row.setAttribute("title", t("这首因版权或 VIP 限制只能在网易云 App 里听"));
      if (trackEmbed) {
        row.setAttribute("title", t("点击在这里播放"));
        appLink.addClass("is-link");
        appLink.setAttribute("title", t("在 App 中打开"));
        appLink.addEventListener("click", (event) => {
          event.stopPropagation();
          void openMusicApp(track.url || item.playlistUrl);
        });
        // Start from this track and keep going down the list.
        row.addEventListener("click", () => {
          const startAt = queueTracks.findIndex((entry) => entry.url === track.url);
          if (startAt >= 0) this.startMusicQueue(queueTracks, startAt);
          else {
            this.stopMusicQueue();
            this.openPlayerDock(track.title, trackEmbed.src, track.url, trackEmbed.height);
          }
        });
      } else {
        row.addEventListener("click", () => openMusicApp(track.url || item.playlistUrl));
      }
    }
    const count = card.createDiv({ cls: "cld-music-track-count" });
    count.createEl("small", { text: t("已显示 {shown} / 共 {total} 条", { shown: visibleTracks.length, total: playlist.trackCount }) });
    if (playlist.tracks.length > 500) {
      const toggle = count.createEl("button", { cls: "cld-text-button", text: expanded ? t("收起") : t("显示全部（{count} 条）", { count: playlist.tracks.length }), attr: { type: "button" } });
      toggle.addEventListener("click", () => {
        if (expanded) this.expandedMusicPlaylists.delete(item.file.path);
        else this.expandedMusicPlaylists.add(item.file.path);
        void this.refresh();
      });
    }
    if (playlist.tracks.length < playlist.trackCount) card.createEl("small", { cls: "cld-music-track-more", text: t("已同步 {count} 条，完整列表请在平台 App 查看", { count: playlist.tracks.length }) });
  }

  private loadMusicCollection(url: string): Promise<NetEasePlaylist | null> {
    if (isYouTubeUrl(url)) return this.plugin.getYouTubeCollection(url);
    if (isQqMusicUrl(url)) return this.plugin.getQqMusicCollection(url);
    return this.plugin.getNetEasePlaylist(url);
  }

  /**
   * The YouTube player lives outside contentEl, so dashboard re-renders
   * (which empty contentEl) never reload it and the music keeps playing.
   */
  private openYouTubeDock(title: string, url: string): void {
    if (Platform.isDesktopApp) {
      const watchUrl = youTubeWatchUrl(url);
      if (!watchUrl) {
        new Notice(t("这个 YouTube 链接无法嵌入播放。"));
        return;
      }
      this.stopMusicQueue();
      const webview = createYouTubeWebview({
        url: watchUrl,
        autoplay: true,
        mode: "loop",
        onLoginNeeded: () => this.notifyYouTubeLoginNeeded(),
        onRequestLogin: () => this.openYouTubeLogin(),
      });
      this.openPlayerDock(title, "", url, null, false, webview, {
        onLogin: () => this.openYouTubeLogin(),
        onReload: () => this.openYouTubeDock(title, url),
      });
      return;
    }
    const src = youTubeEmbedUrl(url);
    if (!src) {
      new Notice(t("这个 YouTube 链接无法嵌入播放。"));
      return;
    }
    this.stopMusicQueue();
    this.openPlayerDock(title, src, url, null);
  }

  /** Opens the YouTube auth dialog (browser cookie import + isolated login window), then reloads any active YouTube dock. */
  private openYouTubeLogin(onDone?: () => void): void {
    if (this.youTubeLoginOpen) return;
    this.youTubeLoginOpen = true;
    const finish = (reloaded: boolean) => {
      this.youTubeLoginOpen = false;
      if (!reloaded) return;
      this.youTubeLoginNoticeShown = false;
      this.dockLoginButton?.removeClass("is-attention");
      if (onDone) onDone();
      else this.dockReload?.();
    };
    new YouTubeLoginModal(
      this.app,
      () => finish(true),
      () => finish(false),
      () => {
        // Fallback: direct login window on our isolated partition (away from Obsidian's defaultSession UA hook).
        const yt = youTubeSession();
        openSiteLogin(
          this.app,
          t("登录 YouTube"),
          YOUTUBE_LOGIN_URL,
          isYouTubeLoggedInUrl,
          () => finish(true),
          {
            userAgent: cleanChromeUserAgent(),
            partition: yt?.partition,
            description: t("登录后点“完成”，播放器会重新加载，之后就可以正常播放 YouTube。登录只保存在这台电脑的 Obsidian 里。"),
          },
        );
      },
    ).open();
  }

  /** Opens Douyin (/user/self auto-opens QR login) or Xiaohongshu login window in Obsidian's shared session. */
  private openShortVideoLogin(platform: "douyin" | "xiaohongshu", onDone: () => void): void {
    const isDouyin = platform === "douyin";
    const heading = isDouyin ? t("登录抖音") : t("登录小红书");
    const loginUrl = isDouyin ? "https://www.douyin.com/user/self" : "https://www.xiaohongshu.com/explore";
    const description = isDouyin
      ? t("扫码登录抖音后点“完成”，播放器会自动刷新。登录只保存在这台电脑的 Obsidian 里。")
      : t("扫码登录小红书后点“完成”，播放器会自动刷新。登录只保存在这台电脑的 Obsidian 里。");
    new Notice(
      isDouyin
        ? t("请在弹出的窗口里登录抖音，登录完成后直接关闭窗口即可自动刷新播放器。")
        : t("请在弹出的窗口里登录小红书，登录完成后直接关闭窗口即可自动刷新播放器。"),
      6000,
    );
    openSiteLogin(this.app, heading, loginUrl, () => false, onDone, { description });
  }

  /** Highlights the dock's login button when YouTube asks to sign in (e.g. bot check on a shared IP). */
  private notifyYouTubeLoginNeeded(): void {
    this.dockLoginButton?.addClass("is-attention");
    if (this.youTubeLoginNoticeShown) return;
    this.youTubeLoginNoticeShown = true;
    new Notice(t("YouTube 要求登录验证，请点播放器顶部的登录按钮或“登录 YouTube”登录一次即可恢复播放。"), 7000);
  }

  /** Plays a local audio file inside the compact floating player dock (loops when played solo). */
  private openLocalAudioDock(title: string, audioPath: string, origin?: TFile): void {
    const mediaUrl = this.resolveVaultMedia(audioPath, origin);
    if (!mediaUrl) {
      new Notice(t("找不到这个本地音频文件：{path}", { path: audioPath }), 6000);
      return;
    }
    this.stopMusicQueue();
    const audioEl = document.createElement("audio");
    audioEl.src = mediaUrl;
    audioEl.controls = true;
    audioEl.autoplay = true;
    audioEl.loop = true;
    audioEl.preload = "auto";
    this.openPlayerDock(title, "", "", 64, false, null, {
      media: audioEl,
      externalLabel: t("系统打开 ↗"),
      onExternal: () => this.openLocalVaultFile(audioPath),
    });
    void audioEl.play().catch(() => undefined);
  }

  /** Whole-collection loop: NetEase playlists and podcasts expand into their tracks; local audio plays natively. */
  private async startCollectionQueue(items: ContentItem[]): Promise<void> {
    const entries: Array<{ title: string; url: string; duration?: number; audioPath?: string; file?: TFile }> = [];
    let skipped = 0;
    for (const item of items) {
      const url = item.playlistUrl;
      if (!url && item.audioPath) {
        entries.push({ title: item.title, url: "", audioPath: item.audioPath, file: item.file });
        continue;
      }
      if (isQqMusicUrl(url)) { skipped += 1; continue; }
      if (isYouTubeUrl(url)) { entries.push({ title: item.title, url }); continue; }
      const single = netEaseEmbed(url);
      if (single && (single.songId || /program/i.test(url))) { entries.push({ title: item.title, url }); continue; }
      const collection = await this.plugin.getNetEasePlaylist(url);
      const tracks = (collection?.tracks || []).filter((track) => track.playable !== false && Boolean(netEaseEmbed(track.url)));
      if (tracks.length) entries.push(...tracks.map((track) => ({ title: track.title, url: track.url, duration: track.duration })));
      else if (single) entries.push({ title: item.title, url });
      else skipped += 1;
    }
    if (skipped) new Notice(t("已跳过 {count} 个不能在这里播放的收藏（如 QQ 音乐）。", { count: skipped }));
    this.startMusicQueue(entries, 0, false);
  }

  private startMusicQueue(entries: Array<{ title: string; url: string; duration?: number; audioPath?: string; file?: TFile }>, startAt = 0, warn = true): void {
    const playable = entries.filter((entry) => Boolean(entry.audioPath || this.queueEmbed(entry.url)));
    if (!playable.length) {
      new Notice(t("收藏里没有能在这里播放的内容（支持网易云、YouTube 和本地音频）。"));
      return;
    }
    if (warn && playable.length < entries.length) new Notice(t("已跳过 {count} 个不能在这里播放的收藏（如 QQ 音乐）。", { count: entries.length - playable.length }));
    this.musicQueue = playable;
    const startEntry = entries[startAt];
    const index = startEntry ? playable.indexOf(startEntry) : 0;
    this.playQueueAt(index >= 0 ? index : 0);
  }

  private queueEmbed(url: string): { src: string; height: number | null; songId: string; selfAdvances: boolean; useWebview: boolean } | null {
    if (isYouTubeUrl(url)) {
      if (Platform.isDesktopApp) {
        const src = youTubeWatchUrl(url, { keepList: false });
        return src ? { src, height: null, songId: "", selfAdvances: true, useWebview: true } : null;
      }
      const src = youTubeEmbedUrl(url, true, { loop: false, api: true });
      return src ? { src, height: null, songId: "", selfAdvances: true, useWebview: false } : null;
    }
    if (isQqMusicUrl(url)) return null;
    const embed = netEaseEmbed(url);
    return embed ? { src: embed.src, height: embed.height, songId: embed.songId, selfAdvances: false, useWebview: false } : null;
  }

  private playQueueAt(index: number): void {
    if (!this.musicQueue.length) return;
    const total = this.musicQueue.length;
    this.musicQueueIndex = ((index % total) + total) % total;
    const entry = this.musicQueue[this.musicQueueIndex];
    this.clearMusicQueueTimer();
    const token = ++this.musicQueueToken;
    if (entry.audioPath) {
      const mediaUrl = this.resolveVaultMedia(entry.audioPath, entry.file);
      if (!mediaUrl) {
        this.advanceMusicQueue(token);
        return;
      }
      const audioEl = document.createElement("audio");
      audioEl.src = mediaUrl;
      audioEl.controls = true;
      audioEl.autoplay = true;
      audioEl.preload = "auto";
      audioEl.addEventListener("ended", () => {
        window.setTimeout(() => this.advanceMusicQueue(token), 400);
      });
      this.openPlayerDock(entry.title, "", "", 64, true, null, {
        media: audioEl,
        externalLabel: t("系统打开 ↗"),
        onExternal: () => this.openLocalVaultFile(entry.audioPath!),
      });
      void audioEl.play().catch(() => undefined);
      return;
    }
    const embed = this.queueEmbed(entry.url);
    if (!embed) return;
    if (embed.useWebview) {
      let ended = false;
      const webview = createYouTubeWebview({
        url: embed.src,
        autoplay: true,
        mode: "queue",
        onEnded: () => {
          if (ended) return;
          ended = true;
          window.setTimeout(() => this.advanceMusicQueue(token), 600);
        },
        onLoginNeeded: () => this.notifyYouTubeLoginNeeded(),
        onRequestLogin: () => this.openYouTubeLogin(),
      });
      this.openPlayerDock(entry.title, "", entry.url, embed.height, true, webview, {
        onLogin: () => this.openYouTubeLogin(),
        onReload: () => { if (this.musicQueue.length) this.playQueueAt(this.musicQueueIndex); },
      });
      return;
    }
    this.openPlayerDock(entry.title, embed.src, entry.url, embed.height, true);
    // NetEase's embed has no "ended" signal, so songs and podcast episodes move on after their length.
    const schedule = (duration: number) => {
      if (token !== this.musicQueueToken || !duration) return;
      this.musicQueueTimer = window.setTimeout(() => this.advanceMusicQueue(token), duration + 3_000);
    };
    if (entry.duration) schedule(entry.duration);
    else if (embed.songId) void this.plugin.getNetEaseSongDuration(embed.songId).then(schedule);
  }

  private advanceMusicQueue(token = this.musicQueueToken): void {
    if (token !== this.musicQueueToken || !this.musicQueue.length) return;
    this.playQueueAt(this.musicQueueIndex + 1);
  }

  private clearMusicQueueTimer(): void {
    if (this.musicQueueTimer !== null) window.clearTimeout(this.musicQueueTimer);
    this.musicQueueTimer = null;
  }

  private stopMusicQueue(): void {
    this.clearMusicQueueTimer();
    this.musicQueueToken += 1;
    this.musicQueue = [];
    this.musicQueueIndex = -1;
  }

  /** YouTube iframe API messages: playerState 0 means the video ended. */
  private onPlayerMessage(event: MessageEvent): void {
    if (!this.musicQueue.length || !this.dockFrame || event.source !== this.dockFrame.contentWindow) return;
    if (!/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com$/i.test(event.origin)) return;
    let data: { event?: string; info?: unknown } | null = null;
    try {
      data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      return;
    }
    if (!data) return;
    const ended = (data.event === "onStateChange" && data.info === 0)
      || (data.event === "infoDelivery" && (data.info as { playerState?: number } | null)?.playerState === 0);
    if (ended) {
      const token = this.musicQueueToken;
      window.setTimeout(() => this.advanceMusicQueue(token), 800);
    }
  }

  private confirmDeleteMusicItem(item: ContentItem): void {
    new ConfirmDeleteModal(this.app, item.title, async () => {
      await this.plugin.deleteMusicPlaylistNote(item.file, item.playlistUrl);
      if (this.musicDetailItemPath === item.file.path) this.musicDetailItemPath = null;
      this.musicQueue = this.musicQueue.filter((entry) => (
        entry.audioPath ? entry.audioPath !== item.audioPath : entry.url !== item.playlistUrl
      ));
      new Notice(t("已删除：{name}（可在废纸篓恢复）", { name: item.title }));
      await this.refresh();
    }).open();
  }

  /** Floating player shared by YouTube, NetEase, B站, 夸克网盘 and uploaded local media. frameHeight null = 16:9 video. */
  private openPlayerDock(
    title: string,
    src: string,
    externalUrl: string | (() => string),
    frameHeight: number | null,
    queued = false,
    webview: BiliWebview | null = null,
    dockOptions: { onLogin?: () => void; loginLabel?: string; onReload?: () => void; media?: HTMLMediaElement | null; externalLabel?: string; onExternal?: () => void } = {},
  ): void {
    this.closeYouTubeDock();
    this.containerEl.addClass("cld-has-yt-dock");
    const dock = this.containerEl.createDiv({ cls: "cld-yt-dock" });
    const bar = dock.createDiv({ cls: "cld-yt-dock-bar", attr: { title: t("拖动可以移动播放器") } });
    setIcon(bar.createSpan({ cls: "cld-yt-dock-grip" }), "grip-vertical");
    const inQueue = queued && this.musicQueue.length > 1;
    bar.createSpan({ cls: "cld-yt-dock-title", text: inQueue ? `${this.musicQueueIndex + 1}/${this.musicQueue.length} · ${title}` : title });
    if (inQueue) {
      const prev = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("上一个") } });
      setIcon(prev, "skip-back");
      prev.addEventListener("click", () => this.playQueueAt(this.musicQueueIndex - 1));
      const next = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("下一个") } });
      setIcon(next, "skip-forward");
      next.addEventListener("click", () => this.playQueueAt(this.musicQueueIndex + 1));
    }
    const size = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button" } });
    const minimize = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button" } });
    let loginBtn: HTMLButtonElement | null = null;
    if (dockOptions.onLogin) {
      const loginLabel = dockOptions.loginLabel || t("登录 YouTube");
      loginBtn = bar.createEl("button", { cls: "cld-icon-button cld-yt-dock-login", attr: { type: "button", "aria-label": loginLabel, title: loginLabel } });
      setIcon(loginBtn, "log-in");
      loginBtn.addEventListener("click", () => dockOptions.onLogin?.());
    }
    const open = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": dockOptions.externalLabel || t("浏览器打开 ↗") } });
    setIcon(open, "external-link");
    open.addEventListener("click", () => {
      if (dockOptions.onExternal) dockOptions.onExternal();
      else void openExternalUrl(typeof externalUrl === "function" ? externalUrl() : externalUrl);
    });
    const close = bar.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("关闭播放器") } });
    setIcon(close, "x");
    close.addEventListener("click", () => {
      this.stopMusicQueue();
      this.closeYouTubeDock();
    });
    const media = dockOptions.media ?? null;
    if (media) {
      if (media instanceof HTMLAudioElement) {
        const wrap = dock.createDiv({ cls: "cld-yt-dock-frame cld-dock-audio-wrap" });
        media.addClass("cld-dock-audio");
        wrap.appendChild(media);
      } else {
        media.addClass("cld-yt-dock-frame", "cld-dock-video");
        dock.appendChild(media);
      }
    } else if (webview) {
      // A full web page (YouTube / B站 / 夸克网盘) instead of an embed iframe.
      webview.addClass("cld-yt-dock-frame");
      dock.appendChild(webview);
    }
    const frame = (media || webview) ? null : dock.createEl("iframe", {
      cls: "cld-yt-dock-frame",
      attr: {
        src,
        title,
        allow: "autoplay; encrypted-media; picture-in-picture",
        referrerpolicy: "strict-origin-when-cross-origin",
        allowfullscreen: "true",
      },
    });
    frame?.setAttribute("frameborder", "0");
    this.dockFrame = frame;
    this.dockWebview = webview;
    this.dockMedia = media;
    this.dockReload = dockOptions.onReload ?? null;
    this.dockLoginButton = loginBtn;
    if (queued && !frameHeight && frame) {
      // Ask the YouTube player to report state changes back to us.
      frame.addEventListener("load", () => {
        const target = frame.contentWindow;
        if (!target) return;
        target.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), "*");
        target.postMessage(JSON.stringify({ event: "command", func: "addEventListener", args: ["onStateChange"], id: 1, channel: "widget" }), "*");
      });
    }
    if (frameHeight) {
      dock.addClass("is-fixed-height");
      dock.style.setProperty("--cld-dock-frame-height", `${frameHeight}px`);
    }
    this.youTubeDock = dock;

    const applyState = () => {
      dock.toggleClass("is-minimized", this.youTubeDockMinimized);
      dock.toggleClass("is-large", this.youTubeDockLarge);
      setIcon(minimize, this.youTubeDockMinimized ? "chevron-up" : "minus");
      minimize.setAttribute("aria-label", this.youTubeDockMinimized ? t("展开播放器") : t("最小化"));
      setIcon(size, this.youTubeDockLarge ? "minimize-2" : "maximize-2");
      size.setAttribute("aria-label", this.youTubeDockLarge ? t("缩小") : t("放大"));
      size.toggleClass("is-hidden", this.youTubeDockMinimized);
      this.clampYouTubeDock();
    };
    // The video keeps playing while minimized: the iframe only collapses, it is never unloaded.
    minimize.addEventListener("click", () => { this.youTubeDockMinimized = !this.youTubeDockMinimized; applyState(); });
    size.addEventListener("click", () => { this.youTubeDockLarge = !this.youTubeDockLarge; applyState(); });
    bar.addEventListener("dblclick", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      this.youTubeDockMinimized = !this.youTubeDockMinimized;
      applyState();
    });

    bar.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
      event.preventDefault();
      const host = this.containerEl.getBoundingClientRect();
      const rect = dock.getBoundingClientRect();
      const offsetX = event.clientX - rect.left;
      const offsetY = event.clientY - rect.top;
      dock.addClass("is-dragging");
      bar.setPointerCapture(event.pointerId);
      const move = (moveEvent: PointerEvent) => {
        this.placeYouTubeDock(moveEvent.clientX - host.left - offsetX, moveEvent.clientY - host.top - offsetY);
      };
      const end = () => {
        dock.removeClass("is-dragging");
        bar.removeEventListener("pointermove", move);
        bar.removeEventListener("pointerup", end);
        bar.removeEventListener("pointercancel", end);
      };
      bar.addEventListener("pointermove", move);
      bar.addEventListener("pointerup", end);
      bar.addEventListener("pointercancel", end);
    });

    if (this.youTubeDockPosition) this.placeYouTubeDock(this.youTubeDockPosition.left, this.youTubeDockPosition.top);
    applyState();
  }

  /** Moves the dock, kept fully inside the dashboard pane. */
  private placeYouTubeDock(left: number, top: number): void {
    const dock = this.youTubeDock;
    if (!dock) return;
    const maxLeft = Math.max(0, this.containerEl.clientWidth - dock.offsetWidth);
    const maxTop = Math.max(0, this.containerEl.clientHeight - dock.offsetHeight);
    const x = Math.min(maxLeft, Math.max(0, left));
    const y = Math.min(maxTop, Math.max(0, top));
    dock.setCssStyles({ left: `${x}px`, top: `${y}px`, right: "auto", bottom: "auto" });
    this.youTubeDockPosition = { left: x, top: y };
  }

  private clampYouTubeDock(): void {
    if (this.youTubeDock?.hasClass("is-inline")) return;
    if (this.youTubeDockPosition) this.placeYouTubeDock(this.youTubeDockPosition.left, this.youTubeDockPosition.top);
  }

  private closeYouTubeDock(): void {
    if (this.dockMedia) {
      this.dockMedia.pause();
      this.dockMedia.removeAttribute("src");
      this.dockMedia.load();
      this.dockMedia = null;
    }
    this.dockFrame = null;
    this.dockWebview = null;
    this.dockReload = null;
    this.dockLoginButton = null;
    this.videoDock = null;
    this.youTubeDock?.remove();
    this.youTubeDock = null;
    this.containerEl.removeClass("cld-has-yt-dock");
  }

  private openMusicPlaylistNameEditor(item: ContentItem): void {
    new MusicPlaylistNameModal(this.app, item.title, async (title) => {
      await this.plugin.renameMusicPlaylistNote(item.file, title);
      new Notice(t("歌单名称已更新。"));
      await this.refresh();
    }).open();
  }

  private renderHomeBanner(main: HTMLElement, source: ContentSource | undefined, itemCount: number, podcast: boolean): void {
    const hero = main.createEl("section", { cls: "cld-hero cld-glass" });
    const pack = this.plugin.packs.active();
    const theme = pack ? pack.base : this.plugin.settings.theme;
    const banner = theme === "glass"
      ? this.plugin.packs.bannerFor(pack) || this.plugin.indexer.resolveResource(this.plugin.settings.bannerPath)
      : "";
    if (banner) {
      hero.addClass("has-image");
      hero.style.backgroundImage = `url("${banner.replace(/"/g, "%22")}")`;
    } else {
      hero.addClass("is-placeholder");
      const libraryArt = hero.createDiv({ cls: "cld-hero-library-art", attr: { "aria-hidden": "true" } });
      for (const className of ["cld-book-one", "cld-book-two", "cld-book-three", "cld-book-four"]) {
        libraryArt.createSpan({ cls: `cld-hero-book ${className}` });
      }
    }
    const heroCopy = hero.createDiv({ cls: "cld-hero-copy" });
    heroCopy.createEl("small", { text: podcast ? `${t("播客")} · ${t("{count} 项", { count: itemCount })}` : source ? `${t(SOURCE_KIND_LABELS[source.kind])} · ${t("{count} 项", { count: itemCount })}` : t("继续阅读 · 今天") });
    heroCopy.createEl("h2", { text: podcast ? source?.name || "Podcast" : source?.name || t(this.plugin.settings.dashboardTitle) });
    heroCopy.createEl("p", { text: source ? source.folder : t("书、播客、新闻和灵感，都在一个地方。") });
  }

  private async renderDailyInspiration(main: HTMLElement): Promise<void> {
    const sources = this.enabledSources().filter((source) => (
      source.id === ANNOTATION_SOURCE_ID
      || source.folder.replace(/\/$/, "") === "自己的思考"
      || source.folder.replace(/\/$/, "") === "创意库"
    ));
    const items = this.plugin.indexer.all(sources, 120).filter((item) => item.file.extension === "md");
    const groups = await Promise.all(items.map(async (item) => {
      const content = await this.app.vault.cachedRead(item.file);
      return extractInspirationSentences(content, item.source.id === ANNOTATION_SOURCE_ID)
        .map((text) => ({ text, item, annotation: item.source.id === ANNOTATION_SOURCE_ID }));
    }));
    const candidates = groups.flat();
    if (!candidates.length) return;
    const annotationCandidates = candidates.filter((entry) => entry.annotation);
    const weighted = annotationCandidates.length ? [...annotationCandidates, ...annotationCandidates, ...candidates] : candidates;
    const today = new Date();
    const dateKey = `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}`;
    const seed = [...dateKey].reduce((total, character) => total * 31 + character.charCodeAt(0), 7);
    const candidate = weighted[Math.abs(seed + this.inspirationOffset * 7919) % weighted.length];
    const { item, text } = candidate;
    const card = main.createEl("section", { cls: "cld-inspiration cld-glass" });
    const copy = card.createDiv({ cls: "cld-inspiration-copy" });
    copy.createEl("small", { text: `${t("今日启发")} · ${item.source.name}` });
    copy.createEl("strong", { text: `“${text}”` });
    copy.createEl("p", { text: t("来自《{title}》", { title: item.title.replace(/-(笔记|notes)$/, "") }) });
    const actions = card.createDiv({ cls: "cld-inspiration-actions" });
    const open = actions.createEl("button", { cls: "cld-text-button", text: t("打开"), attr: { type: "button" } });
    open.addEventListener("click", () => {
      void this.plugin.recordView(item.file);
      this.selected = item;
      this.detailOpen = true;
      void this.refresh();
    });
    const next = actions.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": t("换一条启发") } });
    setIcon(next, "refresh-cw");
    next.addEventListener("click", () => { this.inspirationOffset += 1; void this.refresh(); });
  }

  private currentInspirationHour(): string {
    const now = new Date();
    return `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}`;
  }

  private renderActivity(main: HTMLElement, items: ContentItem[]): void {
    const counts = new Map<string, number>();
    const updatedDays: number[] = [];
    for (const item of items) {
      const key = formatDate(item.modified);
      counts.set(key, (counts.get(key) || 0) + 1);
      const day = new Date(item.modified);
      day.setHours(0, 0, 0, 0);
      updatedDays.push(day.getTime());
    }
    if (!updatedDays.length) return;

    const activity = main.createEl("section", { cls: "cld-activity cld-glass" });
    const activityHead = activity.createDiv({ cls: "cld-section-head" });
    activityHead.createEl("strong", { text: t("内容更新") });
    const maxCount = Math.max(0, ...counts.values());
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(Math.min(...updatedDays));
    if (start.getTime() > today.getTime()) start.setTime(today.getTime());
    const dayMs = 24 * 60 * 60 * 1000;
    let totalDays = Math.floor((today.getTime() - start.getTime()) / dayMs) + 1;
    let weeks = Math.ceil(totalDays / 7);
    const availableWidth = Math.max(main.clientWidth, this.contentEl.clientWidth) - 74;
    const maxWeeks = Math.max(1, Math.floor(availableWidth / 18));
    if (weeks > maxWeeks) {
      weeks = maxWeeks;
      totalDays = weeks * 7;
      start.setTime(today.getTime() - (totalDays - 1) * dayMs);
    }
    const body = activity.createDiv({ cls: "cld-activity-grid-wrap" });
    const weekdays = body.createDiv({ cls: "cld-activity-weekdays" });
    for (let day = 0; day < 7; day += 1) {
      const date = new Date(start);
      date.setDate(start.getDate() + day);
      weekdays.createSpan({ text: new Intl.DateTimeFormat(dateLocale(), { weekday: "narrow" }).format(date) });
    }
    const grid = body.createDiv({ cls: "cld-activity-grid" });
    grid.style.setProperty("--cld-activity-columns", String(weeks));
    for (let week = 0; week < weeks; week += 1) {
      const column = grid.createDiv({ cls: "cld-activity-week" });
      for (let day = 0; day < 7; day += 1) {
        if (week * 7 + day >= totalDays) break;
        const date = new Date(start);
        date.setDate(start.getDate() + week * 7 + day);
        const key = formatDate(date.getTime());
        const count = counts.get(key) || 0;
        const level = count && maxCount ? Math.max(1, Math.ceil((count / maxCount) * 4)) : 0;
        column.createSpan({
          cls: `cld-activity-cell cld-activity-level-${level}`,
          attr: { title: `${key} · ${t("{count} 次更新", { count })}`, "aria-label": `${key}, ${t("{count} 次更新", { count })}` },
        });
      }
    }
  }

  private renderPodcastLibrary(main: HTMLElement, title: string, items: ContentItem[]): void {
    const visibleItems = this.searchQuery
      ? items.filter((item) => `${item.title} ${item.subtitle} ${item.excerpt}`.toLowerCase().includes(this.searchQuery.toLowerCase()))
      : items;
    const sectionHead = main.createDiv({ cls: "cld-section-head cld-podcast-section-head" });
    const heading = sectionHead.createDiv();
    heading.createEl("strong", { text: title });
    heading.createEl("p", { text: t("选择节目，右侧立即播放") });
    const tools = sectionHead.createDiv({ cls: "cld-podcast-list-tools" });
    tools.createEl("span", { text: this.searchQuery ? t("{count} 个结果", { count: visibleItems.length }) : t("{count} 集未听", { count: items.length }) });

    if (!visibleItems.length) {
      const empty = main.createDiv({ cls: "cld-empty cld-glass" });
      empty.createEl("h3", { text: t("这个栏目还没有节目") });
      empty.createEl("p", { text: t("可以选择包含 Markdown 节目笔记或音频文件的 Vault 文件夹。") });
      return;
    }

    const list = main.createDiv({ cls: "cld-episode-list cld-density-compact" });
    const active = this.selected && visibleItems.some((item) => item.id === this.selected?.id) ? this.selected : visibleItems[0];
    if (!this.selected || !visibleItems.some((item) => item.id === this.selected?.id)) this.selected = active;
    const currentPodcastId = this.autoplayItemId || this.audioItemId || active?.id || "";
    for (const item of visibleItems) {
      const isCurrent = currentPodcastId === item.id;
      const row = list.createEl("button", {
        cls: `cld-episode-row cld-glass${isCurrent ? " is-current" : ""}`,
        attr: { type: "button", "aria-pressed": String(isCurrent) },
      });
      const thumb = row.createSpan({ cls: "cld-episode-thumb" });
      const override = this.plugin.settings.coverOverrides[item.file.path] || "";
      const cover = this.plugin.indexer.resolveResource(override, item.file) || item.cover;
      if (cover) {
        thumb.addClass("has-image");
        thumb.style.backgroundImage = `url("${cover.replace(/"/g, "%22")}")`;
      } else thumb.createSpan({ text: initials(item.title) });
      const copy = row.createSpan({ cls: "cld-episode-copy" });
      copy.createEl("strong", { text: item.title });
      copy.createEl("small", { text: item.excerpt || item.subtitle });
      const tail = row.createSpan({ cls: "cld-episode-tail" });
      this.renderContentStatus(tail, item);
      const duration = tail.createSpan({ cls: "cld-episode-type", text: this.durationCache.get(item.id) || "--m" });
      if (!this.durationCache.has(item.id)) void this.hydrateDuration(duration, item);
      row.addEventListener("click", () => {
        void this.plugin.recordView(item.file);
        this.selected = item;
        this.autoplayItemId = item.id;
        this.detailOpen = Platform.isMobile || this.contentEl.clientWidth <= 760;
        void this.refresh();
      });
      row.addEventListener("contextmenu", (event) => this.showItemMenu(event, item));
    }
  }

  private async hydrateDuration(element: HTMLElement, item: ContentItem): Promise<void> {
    const url = await this.resolveAudio(item);
    if (!url || !element.isConnected) return;
    const probe = new Audio();
    probe.preload = "metadata";
    probe.addEventListener("loadedmetadata", () => {
      const label = formatCompactDuration(probe.duration);
      this.durationCache.set(item.id, label);
      if (element.isConnected) element.textContent = label;
      probe.src = "";
    }, { once: true });
    probe.addEventListener("error", () => { probe.src = ""; }, { once: true });
    probe.src = url;
  }

  private metric(parent: HTMLElement, id: string, label: string, value: string, progress: number): void {
    const card = parent.createDiv({ cls: "cld-metric cld-glass", attr: { "data-metric": id } });
    const head = card.createDiv();
    head.createSpan({ text: label });
    head.createEl("strong", { text: value });
    const track = card.createDiv({ cls: "cld-track" });
    track.createSpan().style.width = `${progress}%`;
  }

  private renderContentCard(parent: HTMLElement, item: ContentItem): void {
    const button = parent.createEl("button", {
      cls: `cld-content-card cld-glass cld-kind-${item.kind}${this.selected?.id === item.id ? " is-selected" : ""}`,
      attr: { type: "button", "aria-label": `${item.title}，${this.plugin.indexer.kindLabel(item.kind)}` },
    });
    const titleRow = button.createDiv({ cls: "cld-card-title-row cld-card-title-top" });
    titleRow.createEl("strong", { text: item.title });
    this.renderContentStatus(titleRow, item);
    const override = this.plugin.settings.coverOverrides[item.file.path] || "";
    const coverUrl = this.plugin.indexer.resolveResource(override, item.file) || item.cover;
    if (coverUrl) {
      const cover = button.createDiv({ cls: "cld-card-cover" });
      cover.addClass("has-image");
      cover.style.backgroundImage = `url("${coverUrl.replace(/"/g, "%22")}")`;
    }
    if ((item.kind === "podcast" || item.kind === "podlink" || item.kind === "video") && coverUrl) {
      const cover = button.querySelector<HTMLElement>(".cld-card-cover");
      if (!cover) return;
      cover.addClass("has-podcast-badge");
      const badge = cover.createDiv({ cls: "cld-podcast-card-badge" });
      const badgeIcon = badge.createSpan();
      setIcon(badgeIcon, "play");
      badge.createSpan({ text: item.kind === "video" ? this.videoCardLabel(item) : t("播客") });
    }
    if (item.externalUrl && coverUrl && item.kind !== "podlink" && item.kind !== "video") {
      const cover = button.querySelector<HTMLElement>(".cld-card-cover");
      if (!cover) return;
      const host = cover.createEl("small", { cls: "cld-web-host", text: webHost(item.externalUrl) });
      setIcon(host.createSpan(), "external-link");
      void this.hydrateWebCard(cover, item.externalUrl, coverUrl);
    }
    if (item.progress > 0 && coverUrl) {
      const cover = button.querySelector<HTMLElement>(".cld-card-cover");
      if (!cover) return;
      const progress = cover.createDiv({ cls: "cld-cover-progress" });
      progress.createSpan().style.width = `${item.progress}%`;
    }
    if (item.kind === "podlink" || item.kind === "video") {
      // A span, not a button: the whole card is already a button.
      const removeLabel = item.kind === "video" ? t("删除这个视频") : t("删除这一期");
      const remove = button.createSpan({ cls: "cld-card-delete", attr: { role: "button", tabindex: "0", "aria-label": removeLabel, title: removeLabel } });
      setIcon(remove, "trash-2");
      const onRemove = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        if (item.kind === "video") this.confirmDeleteVideo(item);
        else this.confirmDeletePodcastEpisode(item);
      };
      remove.addEventListener("click", onRemove);
      remove.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") onRemove(event); });
    }
    const copy = button.createDiv({ cls: "cld-card-copy" });
    if (!coverUrl) {
      const excerpt = copy.createEl("p", { cls: "cld-card-excerpt cld-card-excerpt-inline", text: this.cardExcerptFallback(item) });
      void this.hydrateCardExcerpt(excerpt, item);
    }
    copy.createEl("small", { text: this.contentMeta(item) });
    button.addEventListener("click", () => {
      void this.plugin.recordView(item.file);
      this.selected = item;
      this.detailOpen = true;
      void this.refresh();
    });
    button.addEventListener("contextmenu", (event) => this.showItemMenu(event, item));
  }

  /** "B站 · 32:10" on a video card. */
  private videoCardLabel(item: ContentItem): string {
    const frontmatter = (this.app.metadataCache.getFileCache(item.file)?.frontmatter ?? {}) as Record<string, unknown>;
    const platform = (frontmatter.platform === "youtube" || frontmatter.platform === "bilibili" || frontmatter.platform === "quark" || frontmatter.platform === "douyin" || frontmatter.platform === "xiaohongshu" || frontmatter.platform === "local") ? t(VIDEO_PLATFORM_LABELS[frontmatter.platform]) : t("视频");
    const duration = typeof frontmatter.duration === "string" ? frontmatter.duration : "";
    return duration ? `${platform} · ${duration}` : platform;
  }

  private cardExcerptFallback(item: ContentItem): string {
    const excerpt = item.excerpt.trim();
    if (excerpt && excerpt !== item.source.name && excerpt !== item.subtitle) return excerpt;
    return item.title;
  }

  private contentMeta(item: ContentItem): string {
    const date = this.youtubeGeneratedDate(item);
    if (date) return t("生成于 {date}", { date });
    const details = item.progress ? `${Math.round(item.progress)}% · ${item.subtitle}` : item.subtitle;
    return item.file.extension === "md" ? `${formatDate(item.created)} · ${details}` : details;
  }

  private youtubeGeneratedDate(item: ContentItem): string {
    return item.source.folder.split("/").pop()?.trim().toLowerCase() === "youtube podcast"
      ? formatDate(item.created)
      : "";
  }

  private async hydrateCardExcerpt(element: HTMLElement, item: ContentItem): Promise<void> {
    const note = item.file.extension === "md" ? item.file : this.getMatchedNote(item);
    if (!note) return;
    try {
      const content = await this.app.vault.cachedRead(note);
      const excerpt = this.cardExcerptFromContent(content, item);
      if (excerpt && element.isConnected) element.textContent = excerpt;
    } catch {
      // Keep the frontmatter/title fallback when an iCloud file is temporarily unavailable.
    }
  }

  private cardExcerptFromContent(content: string, item: ContentItem): string {
    const isGithubBrief = item.source.folder.toLowerCase().includes("github trending");
    if (isGithubBrief) {
      const match = content.match(/\*\*中文简介：\*\*\s*([^<\n]+)(?:<br>)?\s*\*\*适用场景：\*\*\s*([^<\n]+)/);
      if (match) return `${match[1].trim()} ${t("适用：")}${match[2].trim()}`.slice(0, 180);
    }
    return extractInspirationSentences(content, false)[0] || "";
  }

  private renderContentStatus(parent: HTMLElement, item: ContentItem): HTMLElement {
    const status = parent.createSpan({ cls: "cld-content-status" });
    status.dataset.contentPath = item.file.path;
    this.paintContentStatus(status, item);
    return status;
  }

  private paintContentStatus(element: HTMLElement, item: ContentItem, liveProgress?: number): void {
    element.empty();
    for (const className of ["is-unread", "is-in-progress", "is-complete"]) element.removeClass(className);
    const saved = this.plugin.contentProgress(item.file);
    const progress = liveProgress ?? saved?.progress ?? 0;
    const state = progress >= 90 || saved?.state === "complete"
      ? "complete"
      : progress > 0 || saved?.state === "in-progress" ? "in-progress" : "unread";
    element.addClass(`is-${state}`);
        if (state === "complete") {
      const doneLabel = isWatching(item) ? t("已看完") : isListening(item) ? t("已听完") : t("已读完");
      element.setAttr("aria-label", doneLabel);
      element.setAttr("title", doneLabel);
      setIcon(element, "check");
      return;
    }
    element.createSpan({ cls: "cld-status-dot" });
    if (state === "in-progress" && item.kind === "podcast") {
      element.createSpan({ cls: "cld-status-progress", text: `${Math.max(1, Math.round(progress))}%` });
    }
    const label = state === "in-progress"
      ? isWatching(item) ? t("观看中") : isListening(item) ? t("收听中") : t("阅读中")
      : isWatching(item) ? t("未看") : isListening(item) ? t("未听") : t("未读");
    element.setAttr("aria-label", label);
    element.setAttr("title", label);
  }

  private updateRenderedStatus(item: ContentItem, liveProgress?: number): void {
    const elements = this.contentEl.querySelectorAll<HTMLElement>(".cld-content-status");
    elements.forEach((element) => {
      if (element.dataset.contentPath === item.file.path) this.paintContentStatus(element, item, liveProgress);
    });
  }

  private showItemMenu(event: MouseEvent, item: ContentItem): void {
    event.preventDefault();
    const menu = new Menu();
    const progress = this.plugin.contentProgress(item.file);
    const completeLabel = isWatching(item) ? t("标记为已看完") : isListening(item) ? t("标记为已听完") : t("标记为已读");
    const resetLabel = isWatching(item) ? t("重新设为未看") : isListening(item) ? t("重新设为未听") : t("重新设为未读");
    if (progress?.state !== "complete") {
      menu.addItem((entry) => entry.setTitle(completeLabel).setIcon("check").onClick(async () => {
        await this.plugin.markContentComplete(item.file);
        this.updateRenderedStatus(item);
      }));
    }
    if (progress) {
      menu.addItem((entry) => entry.setTitle(resetLabel).setIcon("rotate-ccw").onClick(async () => {
        await this.plugin.resetContentProgress(item.file);
        this.updateRenderedStatus(item, 0);
      }));
    }
    menu.addItem((entry) => entry.setTitle("Open source note").setIcon("file-text").onClick(() => void this.openFile(item.file)));
    if (item.kind === "podlink") {
      menu.addItem((entry) => entry.setTitle(t("删除这一期")).setIcon("trash-2").onClick(() => this.confirmDeletePodcastEpisode(item)));
    }
    if (item.kind === "video") {
      menu.addItem((entry) => entry.setTitle(t("删除这个视频")).setIcon("trash-2").onClick(() => this.confirmDeleteVideo(item)));
    }
    if (item.externalUrl) menu.addItem((entry) => entry.setTitle("Open original link").setIcon("external-link").onClick(() => window.open(item.externalUrl, "_blank")));
    menu.addItem((entry) => entry.setTitle("Set cover path").setIcon("image-plus").onClick(() => {
      const next = window.prompt("Vault image path or https URL", this.plugin.settings.coverOverrides[item.file.path] || "");
      if (next !== null) void this.plugin.setCoverOverride(item, next);
    }));
    menu.addItem((entry) => entry.setTitle("Import cover image").setIcon("upload").onClick(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/webp,image/gif";
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const path = await this.plugin.importImage(file, "Covers");
          await this.plugin.setCoverOverride(item, path);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : t("图片导入失败。"));
        }
      }, { once: true });
      input.click();
    }));
    menu.showAtMouseEvent(event);
  }

  private async renderDetail(main: HTMLElement, item: ContentItem): Promise<void> {
    this.contentEl.scrollTop = 0;
    const detail = main.createEl("section", { cls: "cld-detail cld-glass" });
    const toolbar = detail.createDiv({ cls: "cld-detail-toolbar" });
    const back = toolbar.createEl("button", { cls: "cld-text-button", attr: { type: "button" } });
    const backIcon = back.createSpan();
    setIcon(backIcon, "arrow-left");
    const chapterIndex = bookIndexForChapter(this.app, item.file);
    back.createSpan({ text: this.articleReturnItem ? t("返回播客列表") : chapterIndex ? t("返回目录") : t("返回") });
    back.addEventListener("click", () => {
      if (this.articleReturnItem) {
        this.returnToPodcastList();
        return;
      }
      if (chapterIndex) {
        this.openReadingItem(this.plugin.indexer.itemForFile(chapterIndex, item.source));
        return;
      }
      this.detailOpen = false;
      this.destroyAudio();
      void this.refresh();
    });
    const toolbarEnd = toolbar.createDiv({ cls: "cld-detail-toolbar-end" });
    toolbarEnd.createSpan({ cls: "cld-kind-badge", text: this.plugin.indexer.kindLabel(item.kind) });
    this.aiToggleButton(toolbarEnd);
    if (["epub", "txt"].includes(item.file.extension.toLowerCase())) this.renderBookPending(detail, item);
    else if (item.kind === "podcast" || item.file.extension !== "md") await this.renderPodcastDetail(detail, item);
    else await this.renderReadingDetail(detail, item);
  }

  private async renderReadingDetail(parent: HTMLElement, item: ContentItem): Promise<void> {
    const content = await this.app.vault.cachedRead(item.file);
    await this.plugin.startContent(item.file);
    const isAnnotation = item.source.id === ANNOTATION_SOURCE_ID;
    const originalPath = isAnnotation ? annotationOriginalPath(content) : "";
    const audioUrl = await this.resolveAudio(item);
    const continuingPodcast = Boolean(this.articleReturnItem && this.audio);
    if (continuingPodcast) this.renderContinuedPodcastPlayer(parent, this.articleReturnItem!);
    else if (audioUrl) this.renderReadingAudioPlayer(parent, item, audioUrl);
    else if (item.kind === "podlink") this.renderPodcastEmbed(parent, item);
    else if (item.kind === "video") this.renderVideoPoster(parent, item);
    const grid = parent.createDiv({ cls: "cld-reader-grid" });
    const header = grid.createEl("header", { cls: "cld-reader-header" });
    const headerCopy = header.createDiv();
    const generatedDate = this.youtubeGeneratedDate(item);
    headerCopy.createEl("small", { text: generatedDate ? `${item.source.name} · ${t("生成于 {date}", { date: generatedDate })}` : `${item.source.name} · ${t("创建于 {date}", { date: formatDate(item.created) })}` });
    headerCopy.createEl("h1", { text: item.title });
    const headerActions = header.createDiv({ cls: "cld-reader-header-actions" });
    const readState = headerActions.createEl("button", { cls: "cld-text-button cld-read-state-button", attr: { type: "button" } });
    this.updateReadStateButton(readState, item);
    readState.addEventListener("click", async () => {
      if (this.plugin.contentProgress(item.file)?.state === "complete") {
        await this.plugin.resetContentProgress(item.file);
        readState.dataset.suppressAutoComplete = "true";
      } else {
        await this.plugin.markContentComplete(item.file);
        readState.dataset.suppressAutoComplete = "false";
      }
      this.updateReadStateButton(readState, item);
      this.updateRenderedStatus(item);
    });
    const open = headerActions.createEl("button", { cls: "cld-text-button", text: t("在 Obsidian 中打开"), attr: { type: "button" } });
    open.addEventListener("click", () => void this.openFile(item.file));
    const edit = headerActions.createEl("button", { cls: "cld-text-button cld-edit-note-button", text: t("编辑笔记"), attr: { type: "button" } });
    edit.addEventListener("click", () => this.startInlineNoteEdit(grid, item, content));
    if (originalPath) {
      const originalArticle = headerActions.createEl("button", { cls: "cld-text-button", text: t("阅读原文章"), attr: { type: "button" } });
      originalArticle.addEventListener("click", () => this.openArticlePath(originalPath));
    }
    const bookIndex = isBookIndex(this.app, item.file);
    const bookChapter = bookIndexForChapter(this.app, item.file) !== null;
    if (bookIndex) {
      const chapters = bookChapters(this.app, item.file);
      const lastRead = chapters
        .filter((chapter) => this.plugin.viewedAt(chapter) > 0)
        .sort((a, b) => this.plugin.viewedAt(b) - this.plugin.viewedAt(a))[0];
      const target = lastRead ?? chapters[0];
      if (target) {
        const read = headerActions.createEl("button", { cls: "cld-primary-button cld-book-read-button", text: lastRead ? t("继续阅读") : t("开始阅读"), attr: { type: "button" } });
        read.addEventListener("click", () => this.openReadingItem(this.plugin.indexer.itemForFile(target, item.source)));
      }
    } else if (item.kind === "book" && !bookChapter) {
      const weave = headerActions.createEl("button", { cls: "cld-text-button", text: t("打开 Weave 阅读器"), attr: { type: "button" } });
      weave.addEventListener("click", () => this.executeCommand("weave-epub-reader:open-active-epub-reader"));
    }
    if (item.externalUrl) {
      const original = headerActions.createEl("button", { cls: "cld-text-button", text: item.kind === "podlink" || item.kind === "video" ? t("在平台中打开 ↗") : t("打开原始网页"), attr: { type: "button" } });
      original.addEventListener("click", () => window.open(item.externalUrl, "_blank"));
    }
    if (item.kind === "podlink") {
      const remove = headerActions.createEl("button", { cls: "cld-text-button cld-danger-button", text: t("删除这一期"), attr: { type: "button" } });
      remove.addEventListener("click", () => this.confirmDeletePodcastEpisode(item));
    }
    if (item.kind === "video") {
      const remove = headerActions.createEl("button", { cls: "cld-text-button cld-danger-button", text: t("删除这个视频"), attr: { type: "button" } });
      remove.addEventListener("click", () => this.confirmDeleteVideo(item));
    }
    if (!this.articleReturnItem) this.renderReadingNavigation(headerActions, item);
    const article = grid.createEl("article", { cls: "cld-reading-page markdown-rendered" });
    await MarkdownRenderer.render(this.app, content, article, item.file.path, this);
    if (bookIndex || bookChapter) this.linkBookNotes(article, item);
    if (item.kind === "podlink" && audioUrl && !continuingPodcast) this.linkShowNoteTimestamps(article);
    if (item.kind === "video") this.linkShowNoteTimestamps(article, (seconds) => this.playVideoInDock(item, seconds));
    await this.applyAnnotationHighlights(article, item);
    article.setAttr("tabindex", "0");
    this.setupReadingCompletion(item, readState);
    if (!this.articleReturnItem) {
      const bottomNavigation = grid.createDiv({ cls: "cld-reading-navigation-bottom" });
      this.renderReadingNavigation(bottomNavigation, item);
    }
    this.renderRelatedLinks(grid, content, item);
    const notes = grid.createEl("aside", { cls: "cld-note-panel" });
    if (isAnnotation) {
      notes.createEl("small", { text: t("批注来源") });
      notes.createEl("p", { text: originalPath || t("这条批注没有记录来源文章。") });
      if (originalPath) {
        const originalArticle = notes.createEl("button", { cls: "cld-primary-button", text: t("阅读原文章"), attr: { type: "button" } });
        originalArticle.addEventListener("click", () => this.openArticlePath(originalPath));
      }
      return;
    }
    notes.createEl("small", { text: t("阅读批注") });
    notes.createEl("p", { text: t("选中文字后可直接收藏摘录，或带入这里继续写笔记。") });
    const quote = notes.createEl("textarea", { cls: "cld-textarea", attr: { rows: "3", placeholder: t("粘贴摘录或原文…"), "aria-label": t("摘录原文") } });
    const thought = notes.createEl("textarea", { cls: "cld-textarea", attr: { rows: "5", placeholder: t("写下你的批注…"), "aria-label": t("阅读批注") } });
    const save = notes.createEl("button", { cls: "cld-primary-button", text: t("保存到批注笔记"), attr: { type: "button" } });
    const saved = notes.createDiv({ cls: "cld-saved-notes" });
    await this.renderSavedAnnotations(saved, item, article);
    save.addEventListener("click", async () => {
      save.disabled = true;
      try {
        const file = await this.plugin.appendAnnotation(item, thought.value, quote.value);
        if (!file) {
          new Notice(t("请先写下批注或摘录。"));
          return;
        }
        thought.value = "";
        quote.value = "";
        await this.renderSavedAnnotations(saved, item, article);
        await this.applyAnnotationHighlights(article, item);
        new Notice(t("已保存到 {path}", { path: file.path }));
      } catch (error) {
        new Notice(error instanceof Error ? t("保存失败：{message}", { message: error.message }) : t("保存失败，请重试。"));
      } finally {
        save.disabled = false;
      }
    });

    const selectionToolbar = this.contentEl.createDiv({ cls: "cld-selection-toolbar cld-glass" });
    selectionToolbar.hidden = true;
    let selectedQuote = "";
    const collect = selectionToolbar.createEl("button", { cls: "cld-selection-action", attr: { type: "button" } });
    const collectIcon = collect.createSpan();
    setIcon(collectIcon, "star");
    collect.createSpan({ text: t("收藏摘录") });
    const annotate = selectionToolbar.createEl("button", { cls: "cld-selection-action", attr: { type: "button" } });
    const annotateIcon = annotate.createSpan();
    setIcon(annotateIcon, "notebook-pen");
    annotate.createSpan({ text: t("写笔记") });
    for (const button of [collect, annotate]) {
      button.addEventListener("mousedown", (event) => event.preventDefault());
    }
    const clearSelection = () => {
      selectionToolbar.hidden = true;
      article.ownerDocument.getSelection()?.removeAllRanges();
    };
    collect.addEventListener("click", async () => {
      if (!selectedQuote) return;
      const file = await this.plugin.appendAnnotation(item, "", selectedQuote);
      if (file) {
        await this.renderSavedAnnotations(saved, item, article);
        await this.applyAnnotationHighlights(article, item);
        new Notice(t("摘录已收藏到 {path}", { path: file.path }));
      }
      clearSelection();
    });
    annotate.addEventListener("click", () => {
      quote.value = selectedQuote;
      selectionToolbar.hidden = true;
      thought.focus();
      thought.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    const updateSelectionToolbar = () => {
      const selection = article.ownerDocument.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) {
        selectionToolbar.hidden = true;
        return;
      }
      const range = selection.getRangeAt(0);
      if (!article.contains(range.commonAncestorContainer)) {
        selectionToolbar.hidden = true;
        return;
      }
      selectedQuote = selection.toString().trim();
      if (!selectedQuote) {
        selectionToolbar.hidden = true;
        return;
      }
      const rect = range.getBoundingClientRect();
      const width = 210;
      const left = Math.max(12, Math.min(article.ownerDocument.defaultView!.innerWidth - width - 12, rect.left + rect.width / 2 - width / 2));
      selectionToolbar.style.left = `${left}px`;
      selectionToolbar.style.top = `${Math.min(article.ownerDocument.defaultView!.innerHeight - 58, rect.bottom + 10)}px`;
      selectionToolbar.hidden = false;
    };
    const selectionDocument = article.ownerDocument;
    const onSelectionChange = () => window.requestAnimationFrame(updateSelectionToolbar);
    selectionDocument.addEventListener("selectionchange", onSelectionChange);
    article.addEventListener("pointerup", onSelectionChange);
    article.addEventListener("keyup", onSelectionChange);
    const previousCleanup = this.readingScrollCleanup;
    this.readingScrollCleanup = () => {
      previousCleanup?.();
      selectionDocument.removeEventListener("selectionchange", onSelectionChange);
      article.removeEventListener("pointerup", onSelectionChange);
      article.removeEventListener("keyup", onSelectionChange);
    };
  }

  private startInlineNoteEdit(grid: HTMLElement, item: ContentItem, content: string): void {
    const article = grid.querySelector<HTMLElement>(".cld-reading-page");
    if (!article) return;
    const editor = grid.ownerDocument.createElement("section");
    editor.className = "cld-inline-note-editor cld-glass";
    const heading = editor.createEl("div", { cls: "cld-inline-note-editor-heading" });
    heading.createEl("strong", { text: t("编辑笔记") });
    heading.createEl("small", { text: item.file.path });
    const textarea = editor.createEl("textarea", {
      cls: "cld-note-source-editor",
      attr: { "aria-label": t("Markdown 笔记内容"), spellcheck: "false" },
    });
    textarea.value = content;
    const actions = editor.createDiv({ cls: "cld-inline-note-editor-actions" });
    const cancel = actions.createEl("button", { cls: "cld-text-button", text: t("取消"), attr: { type: "button" } });
    const save = actions.createEl("button", { cls: "cld-primary-button", text: t("保存笔记"), attr: { type: "button" } });
    article.replaceWith(editor);
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    cancel.addEventListener("click", () => {
      editor.replaceWith(article);
    });
    save.addEventListener("click", async () => {
      save.disabled = true;
      cancel.disabled = true;
      try {
        await this.app.vault.modify(item.file, textarea.value);
        new Notice(t("笔记已保存。"));
        this.detailOpen = true;
        this.selected = this.plugin.indexer.itemForFile(item.file, item.source);
        await this.refresh();
      } catch (error) {
        new Notice(error instanceof Error ? t("保存失败：{message}", { message: error.message }) : t("保存失败，请重试。"));
        save.disabled = false;
        cancel.disabled = false;
      }
    });
  }

  /** Links inside an imported book (the table of contents) open in the dashboard reader. */
  private linkBookNotes(article: HTMLElement, item: ContentItem): void {
    const resolve = (link: Element): TFile | null => {
      const href = (link.getAttribute("data-href") ?? link.getAttribute("href") ?? "").split("#")[0];
      const file = href ? this.app.metadataCache.getFirstLinkpathDest(href, item.file.path) : null;
      return file instanceof TFile && file.extension === "md" ? file : null;
    };
    for (const link of Array.from(article.querySelectorAll("a.internal-link"))) {
      const file = resolve(link);
      if (file && this.plugin.contentProgress(file)?.state === "complete") link.addClass("cld-chapter-done");
    }
    article.addEventListener("click", (event) => {
      const link = event.target instanceof Element ? event.target.closest("a.internal-link") : null;
      const file = link ? resolve(link) : null;
      if (!file) return;
      event.preventDefault();
      event.stopPropagation();
      this.openReadingItem(this.plugin.indexer.itemForFile(file, item.source));
    }, true);
  }

  /** An .epub / .txt sitting in the shelf folder: offer to turn it into readable chapters. */
  private renderBookPending(parent: HTMLElement, item: ContentItem): void {
    const box = parent.createDiv({ cls: "cld-epub-pending" });
    box.createEl("h1", { text: item.title });
    box.createEl("p", { text: t("这本书还没有转换成可阅读的章节。转换后会在书架里生成一个同名文件夹，原文件不会被改动。") });
    const convert = box.createEl("button", { cls: "cld-primary-button", text: t("转换并开始阅读"), attr: { type: "button" } });
    convert.addEventListener("click", async () => {
      convert.disabled = true;
      const folder = item.file.parent?.path && item.file.parent.path !== "/" ? item.file.parent.path : item.source.folder;
      const done = await this.runBookImport(item.source, await this.app.vault.readBinary(item.file), item.file.extension, item.file.basename, folder, item.file.path);
      if (!done) convert.disabled = false;
    });
  }

  private pickBooks(source: ContentSource): void {
    const input = this.contentEl.ownerDocument.createElement("input");
    input.type = "file";
    input.accept = ".epub,.txt,application/epub+zip,text/plain";
    input.multiple = true;
    input.addEventListener("change", async () => {
      for (const file of Array.from(input.files ?? [])) {
        const extension = file.name.match(/\.([^.]+)$/)?.[1]?.toLowerCase() ?? "";
        if (extension !== "epub" && extension !== "txt") {
          new Notice(t("暂时只支持 EPUB 和 TXT：{name}", { name: file.name }));
          continue;
        }
        await this.runBookImport(source, await file.arrayBuffer(), extension, file.name.replace(/\.[^.]+$/, ""), source.folder);
      }
    }, { once: true });
    input.click();
  }

  private async runBookImport(source: ContentSource, data: ArrayBuffer, extension: string, name: string, folder: string, vaultPath = ""): Promise<boolean> {
    const progress = new Notice(t("正在导入《{title}》…", { title: name }), 0);
    try {
      const result = await importBook(this.app, data, extension, folder, name, vaultPath, {
        contents: t("目录"),
        section: (index) => t("第 {n} 节", { n: index }),
        opening: t("开篇"),
      });
      new Notice(t("已导入《{title}》，共 {count} 章", { title: result.title, count: result.chapters }));
      this.openReadingItem(this.plugin.indexer.itemForFile(result.index, source));
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "DRM") new Notice(t("这本书有 DRM 加密，无法导入。"));
      else if (/not a zip|not an EPUB|empty EPUB/.test(message)) new Notice(t("这不是有效的 EPUB 文件。"));
      else if (/empty TXT/.test(message)) new Notice(t("这个 TXT 文件是空的。"));
      else new Notice(t("导入失败：{message}", { message }));
      return false;
    } finally {
      progress.hide();
    }
  }

  private renderReadingNavigation(parent: HTMLElement, item: ContentItem): void {
    const bookIndex = bookIndexForChapter(this.app, item.file);
    if (bookIndex) {
      const chapters = bookChapters(this.app, bookIndex);
      const at = chapters.findIndex((chapter) => chapter.path === item.file.path);
      if (at < 0) return;
      const previous = parent.createEl("button", { cls: "cld-text-button", text: t("← 上一章"), attr: { type: "button" } });
      const next = parent.createEl("button", { cls: "cld-text-button", text: t("下一章 →"), attr: { type: "button" } });
      previous.disabled = at === 0;
      next.disabled = at === chapters.length - 1;
      previous.addEventListener("click", () => this.openReadingItem(this.plugin.indexer.itemForFile(chapters[at - 1], item.source)));
      next.addEventListener("click", () => this.openReadingItem(this.plugin.indexer.itemForFile(chapters[at + 1], item.source)));
      return;
    }
    const queue = this.plugin.indexer
      .list(item.source, 240)
      .filter((entry) => entry.file.extension === "md" && entry.kind !== "podcast")
      .sort((a, b) => b.created - a.created);
    const index = queue.findIndex((entry) => entry.id === item.id);
    if (index < 0 || queue.length < 2) return;
    const previous = parent.createEl("button", { cls: "cld-text-button", text: t("← 上一篇"), attr: { type: "button" } });
    const next = parent.createEl("button", { cls: "cld-text-button", text: t("下一篇 →"), attr: { type: "button" } });
    previous.disabled = index === 0;
    next.disabled = index === queue.length - 1;
    previous.addEventListener("click", () => this.openReadingItem(queue[index - 1]));
    next.addEventListener("click", () => this.openReadingItem(queue[index + 1]));
  }

  private openReadingItem(item: ContentItem | undefined): void {
    if (!item) return;
    void this.plugin.recordView(item.file);
    this.selected = item;
    this.detailOpen = true;
    void this.refresh();
  }

  private updateReadStateButton(button: HTMLButtonElement, item: ContentItem): void {
    const complete = this.plugin.contentProgress(item.file)?.state === "complete";
    button.empty();
    const icon = button.createSpan();
    setIcon(icon, complete ? "check" : "circle-check");
    button.createSpan({ text: complete ? t("已读 · 设为未读") : t("标记已读") });
  }

  private setupReadingCompletion(item: ContentItem, button: HTMLButtonElement): void {
    const scroller = this.contentEl;
    let userScrolled = false;
    let completed = this.plugin.contentProgress(item.file)?.state === "complete";
    const onScroll = () => {
      if (completed) return;
      if (button.dataset.suppressAutoComplete === "true") return;
      if (scroller.scrollTop > 24) userScrolled = true;
      const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (!userScrolled || remaining > 120) return;
      completed = true;
      void this.plugin.markContentComplete(item.file).then(() => {
        this.updateReadStateButton(button, item);
        this.updateRenderedStatus(item);
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    this.readingScrollCleanup = () => scroller.removeEventListener("scroll", onScroll);
  }

  private async hydrateWebCard(cover: HTMLElement, url: string, hasCover: string): Promise<void> {
    const preview = await this.plugin.getWebPreview(url);
    if (!cover.isConnected) return;
    if (!hasCover && preview.image) {
      cover.addClass("has-image");
      cover.addClass("cld-web-preview-image");
      cover.style.backgroundImage = `linear-gradient(180deg, transparent 36%, color-mix(in srgb, #000 68%, transparent)), url("${preview.image.replace(/"/g, "%22")}")`;
    }
    const fallbackTitle = cover.querySelector(":scope > strong");
    if (fallbackTitle && preview.title && preview.title !== preview.host) fallbackTitle.textContent = preview.title.slice(0, 80);
  }

  private renderRelatedLinks(parent: HTMLElement, content: string, item: ContentItem): void {
    const links = extractWebLinks(content);
    if (item.externalUrl && !links.some((entry) => entry.url === item.externalUrl)) links.unshift({ label: item.title, url: item.externalUrl });
    if (!links.length) return;
    const section = parent.createEl("section", { cls: "cld-related-links" });
    section.createEl("strong", { text: t("相关链接") });
    const list = section.createDiv({ cls: "cld-related-link-list" });
    for (const entry of links.slice(0, 3)) {
      const card = list.createEl("button", { cls: "cld-related-link-card cld-glass", attr: { type: "button" } });
      const image = card.createDiv({ cls: "cld-related-link-image" });
      const copy = card.createDiv({ cls: "cld-related-link-copy" });
      copy.createEl("small", { text: webHost(entry.url) });
      const title = copy.createEl("strong", { text: entry.label || webHost(entry.url) });
      const description = copy.createEl("p", { text: t("打开原始网页") });
      card.addEventListener("click", () => window.open(entry.url, "_blank"));
      void this.plugin.getWebPreview(entry.url).then((preview) => {
        if (!card.isConnected) return;
        if (preview.image) image.style.backgroundImage = `url("${preview.image.replace(/"/g, "%22")}")`;
        else setIcon(image.createSpan(), "globe-2");
        if (preview.title && preview.title !== preview.host) title.textContent = preview.title;
        if (preview.description) description.textContent = preview.description;
      });
    }
  }

  private async renderSavedAnnotations(parent: HTMLElement, item: ContentItem, article?: HTMLElement): Promise<void> {
    parent.empty();
    const file = this.plugin.annotationFile(item);
    if (!file) {
      parent.createEl("small", { text: t("保存后会在这里显示，重新打开文章也不会消失。") });
      return;
    }
    const head = parent.createDiv({ cls: "cld-saved-notes-head" });
    head.createEl("strong", { text: t("已保存笔记") });
    const open = head.createEl("button", { cls: "cld-text-button", text: t("在 Obsidian 中打开"), attr: { type: "button" } });
    open.addEventListener("click", () => void this.openFile(file));
    const annotations = storedAnnotationsFor(await this.app.vault.cachedRead(file), item.file.path);
    if (!annotations.length) {
      parent.createEl("small", { text: t("保存后会在这里显示，重新打开文章也不会消失。") });
      return;
    }
    const list = parent.createDiv({ cls: "cld-saved-annotation-list" });
    for (const annotation of annotations) {
      const card = list.createDiv({ cls: "cld-saved-annotation" });
      if (annotation.quote && article) {
        card.addClass("is-locatable");
        card.setAttr("role", "button");
        card.setAttr("tabindex", "0");
        card.setAttr("aria-label", t("定位到文章原文"));
        const locate = () => this.scrollToAnnotation(article, annotation);
        card.addEventListener("click", locate);
        card.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            locate();
          }
        });
      }
      card.createEl("small", { text: annotation.heading.replace(/^##\s*/, "") });
      if (annotation.quote) card.createEl("blockquote", { text: annotation.quote });
      if (annotation.note) card.createEl("p", { text: annotation.note });
      if (!annotation.note && !annotation.quote) card.createEl("p", { text: t("空白批注") });
      const actions = card.createDiv({ cls: "cld-saved-annotation-actions" });
      const edit = actions.createEl("button", { cls: "cld-text-button", text: t("编辑"), attr: { type: "button" } });
      edit.addEventListener("click", (event) => {
        event.stopPropagation();
        new AnnotationEditModal(this.app, annotation, async (quote, note) => {
        await this.updateStoredAnnotation(item, annotation, quote, note);
        await this.refresh();
        }).open();
      });
      const remove = actions.createEl("button", { cls: "cld-text-button cld-annotation-delete", text: t("删除"), attr: { type: "button" } });
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        new AnnotationDeleteModal(this.app, async () => {
        await this.deleteStoredAnnotation(item, annotation);
        await this.refresh();
        }).open();
      });
    }
  }

  private scrollToAnnotation(article: HTMLElement, annotation: StoredAnnotation): void {
    const selector = `.cld-annotation-highlight[data-cld-annotation-key="${annotation.start}"]`;
    const highlights = Array.from(article.querySelectorAll<HTMLElement>(selector));
    const target = highlights[0];
    if (!target) {
      new Notice(t("这条摘录暂时没有匹配到文章原文。"), 3200);
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    for (const highlight of highlights) highlight.addClass("is-locating");
    window.setTimeout(() => {
      for (const highlight of highlights) highlight.removeClass("is-locating");
    }, 1600);
  }

  private async updateStoredAnnotation(item: ContentItem, annotation: StoredAnnotation, quote: string, note: string): Promise<void> {
    if (!quote.trim() && !note.trim()) throw new Error(t("批注和摘录不能同时为空。"));
    const file = this.plugin.annotationFile(item);
    if (!file) throw new Error(t("没有找到批注笔记。"));
    await this.app.vault.process(file, (content) => {
      const replacement = annotationBlock(annotation, quote, note);
      return `${content.slice(0, annotation.start)}${replacement}${content.slice(annotation.end)}`;
    });
  }

  private async deleteStoredAnnotation(item: ContentItem, annotation: StoredAnnotation): Promise<void> {
    const file = this.plugin.annotationFile(item);
    if (!file) throw new Error(t("没有找到批注笔记。"));
    await this.app.vault.process(file, (content) => `${content.slice(0, annotation.start)}${content.slice(annotation.end)}`.replace(/\n{3,}/g, "\n\n"));
  }

  private async applyAnnotationHighlights(article: HTMLElement, item: ContentItem): Promise<void> {
    const file = this.plugin.annotationFile(item);
    if (!file) return;
    const annotations = storedAnnotationsFor(await this.app.vault.cachedRead(file), item.file.path);
    const merged = new Map<string, StoredAnnotation>();
    for (const annotation of annotations) {
      const current = merged.get(annotation.quote);
      if (!current) merged.set(annotation.quote, { ...annotation });
      else if (annotation.note && !current.note.includes(annotation.note)) current.note = [current.note, annotation.note].filter(Boolean).join("\n\n");
    }
    for (const annotation of merged.values()) this.highlightQuote(article, annotation);
  }

  private highlightQuote(article: HTMLElement, annotation: StoredAnnotation): void {
    const quote = annotation.quote.trim();
    if (!quote) return;
    const target = normalizedTextOffsets(quote);
    if (!target.text) return;
    const indexed = indexedArticleText(article);
    const index = indexed.text.indexOf(target.text);
    if (index < 0) return;
    const segments = new Map<Text, { start: number; end: number }>();
    for (const position of indexed.positions.slice(index, index + target.text.length)) {
      const existing = segments.get(position.node);
      if (existing) {
        existing.start = Math.min(existing.start, position.offset);
        existing.end = Math.max(existing.end, position.offset + 1);
      } else {
        segments.set(position.node, { start: position.offset, end: position.offset + 1 });
      }
    }
    const ranges = [...segments.entries()];
    for (let segmentIndex = ranges.length - 1; segmentIndex >= 0; segmentIndex -= 1) {
      const [node, segment] = ranges[segmentIndex];
      if (!node.isConnected || node.parentElement?.closest(".cld-annotation-highlight")) continue;
      const range = article.ownerDocument.createRange();
      range.setStart(node, segment.start);
      range.setEnd(node, segment.end);
      const highlight = article.ownerDocument.createElement("span");
      highlight.className = "cld-annotation-highlight";
      highlight.dataset.cldAnnotation = annotation.note || t("已收藏摘录");
      highlight.dataset.cldAnnotationKey = String(annotation.start);
      highlight.setAttribute("tabindex", "0");
      highlight.setAttribute("aria-label", t("批注：{note}", { note: annotation.note || t("已收藏摘录") }));
      range.surroundContents(highlight);
    }
  }

  private renderReadingAudioPlayer(parent: HTMLElement, item: ContentItem, audioUrl: string): void {
    const player = parent.createDiv({ cls: "cld-reading-audio cld-glass" });
    const label = player.createDiv();
    label.createEl("small", { text: item.kind === "podlink" ? item.subtitle || t("播客") : t("关联音频") });
    label.createEl("strong", { text: item.title });
    const controls = player.createDiv({ cls: "cld-reading-audio-controls", attr: { "aria-label": t("文章关联音频播放器") } });
    const play = controls.createEl("button", {
      cls: "cld-reading-audio-play",
      attr: { type: "button", "aria-label": t("播放") },
    });
    setIcon(play, "play");
    const timeline = controls.createEl("input", {
      cls: "cld-audio-range",
      attr: { type: "range", min: "0", max: "1000", value: "0", "aria-label": t("播放进度") },
    });
    const time = controls.createEl("time", { cls: "cld-reading-audio-time", text: "0:00 / 0:00" });
    const audio = new Audio(audioUrl);
    audio.preload = "metadata";
    this.readingAudio = audio;
    const updateTimeline = () => {
      const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      const progress = duration > 0 ? Math.round((audio.currentTime / duration) * 1000) : 0;
      timeline.value = String(progress);
      timeline.style.setProperty("--cld-audio-progress", `${progress / 10}%`);
      time.textContent = `${formatTime(audio.currentTime)} / ${formatTime(duration)}`;
    };
    const updatePlayButton = () => {
      setIcon(play, audio.paused ? "play" : "pause");
      play.setAttr("aria-label", audio.paused ? t("播放") : t("暂停"));
      play.toggleClass("is-playing", !audio.paused);
    };
    audio.addEventListener("play", () => {
      if (this.audio && this.audio !== audio) this.audio.pause();
      this.audio = audio;
      this.audioItemId = item.id;
      this.playing = true;
      this.beginAudioProgress(item);
      updatePlayButton();
    });
    audio.addEventListener("loadedmetadata", updateTimeline);
    audio.addEventListener("timeupdate", () => {
      updateTimeline();
      this.trackAudioProgress(item, audio);
    });
    audio.addEventListener("ended", () => {
      this.completeAudioProgress(item);
      updateTimeline();
      updatePlayButton();
    });
    audio.addEventListener("pause", () => {
      if (this.audio === audio) this.playing = false;
      updatePlayButton();
    });
    play.addEventListener("click", async () => {
      if (audio.paused) {
        try {
          await audio.play();
        } catch {
          new Notice(t("系统阻止了播放，请再点击一次播放键。"), 3500);
        }
      } else {
        audio.pause();
      }
    });
    timeline.addEventListener("input", () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = (Number(timeline.value) / 1000) * audio.duration;
        updateTimeline();
      }
    });
  }

  /** Platform player for podcast links without a direct audio file (Spotify). */
  private renderPodcastEmbed(parent: HTMLElement, item: ContentItem): void {
    const src = spotifyEmbedUrl(item.externalUrl);
    const box = parent.createDiv({ cls: "cld-podcast-embed cld-glass" });
    if (!src) {
      box.createEl("p", { text: t("这一期没有找到可播放的音频。") });
      const open = box.createEl("button", { cls: "cld-text-button", text: t("在平台中打开 ↗"), attr: { type: "button" } });
      open.addEventListener("click", () => window.open(item.externalUrl, "_blank"));
      return;
    }
    const frame = box.createEl("iframe", {
      attr: {
        src,
        title: item.title,
        height: "152",
        allow: "autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture",
        loading: "lazy",
      },
    });
    frame.setAttribute("frameborder", "0");
  }

  /** Turns "05:30" / "1:02:03" in show notes into buttons that jump the player there. */
  private linkShowNoteTimestamps(article: HTMLElement, onSeek?: (seconds: number) => void): void {
    // No lookbehind: iOS before 16.4 can't parse it, which would stop the whole plugin from loading.
    const pattern = /(^|[^\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/g;
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest("a, code, pre, button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      pattern.lastIndex = 0;
      if (pattern.test(node.data)) nodes.push(node);
    }
    for (const node of nodes) {
      const fragment = document.createDocumentFragment();
      let last = 0;
      for (const match of node.data.matchAll(pattern)) {
        const time = match[2];
        const index = (match.index ?? 0) + match[1].length;
        fragment.append(node.data.slice(last, index));
        const stamp = createEl("button", { cls: "cld-timestamp", text: time, attr: { type: "button", title: t("跳到 {time} 播放", { time }) } });
        const seconds = timestampSeconds(time);
        stamp.addEventListener("click", () => {
          if (onSeek) onSeek(seconds);
          else void this.seekReadingAudio(seconds);
        });
        fragment.append(stamp);
        last = index + time.length;
      }
      fragment.append(node.data.slice(last));
      node.replaceWith(fragment);
    }
  }

  private async seekReadingAudio(seconds: number): Promise<void> {
    const audio = this.readingAudio;
    if (!audio) return;
    const jump = () => { audio.currentTime = seconds; };
    if (audio.readyState >= 1) jump();
    else audio.addEventListener("loadedmetadata", jump, { once: true });
    try {
      await audio.play();
    } catch {
      new Notice(t("系统阻止了播放，请再点击一次播放键。"), 3500);
    }
  }

  private renderContinuedPodcastPlayer(parent: HTMLElement, item: ContentItem): void {
    const audio = this.audio;
    if (!audio || this.audioItemId !== item.id) {
      this.articleReturnItem = null;
      return;
    }
    const shouldAutoplay = this.autoplayItemId === item.id;
    this.autoplayItemId = null;
    const player = parent.createEl("section", {
      cls: "cld-continued-podcast cld-glass",
      attr: { "aria-label": t("继续播放播客") },
    });
    const copy = player.createDiv({ cls: "cld-continued-podcast-copy" });
    copy.createEl("small", { text: t("正在阅读原文 · 播客继续播放") });
    copy.createEl("strong", { text: item.title });
    const transport = player.createDiv({ cls: "cld-continued-podcast-transport" });
    const timeline = transport.createEl("input", {
      cls: "cld-audio-range",
      attr: { type: "range", min: "0", max: "1000", value: "0", "aria-label": t("播客播放进度") },
    });
    const timecodes = transport.createDiv({ cls: "cld-player-timecodes" });
    const currentTime = timecodes.createEl("time", { text: formatTime(audio.currentTime) });
    const duration = timecodes.createEl("time", { text: formatTime(audio.duration) });
    const actions = player.createDiv({ cls: "cld-continued-podcast-actions" });
    const controls = actions.createDiv({ cls: "cld-continued-podcast-controls" });
    const previous = this.iconButton(controls, "skip-back", t("上一条"));
    const play = controls.createEl("button", {
      cls: "cld-play-button",
      attr: { type: "button", "aria-label": audio.paused ? t("继续播放") : t("暂停") },
    });
    setIcon(play, audio.paused ? "play" : "pause");
    const next = this.iconButton(controls, "skip-forward", t("下一条"));
    const speed = actions.createEl("button", {
      cls: "cld-speed-control",
      text: `${audio.playbackRate}×`,
      attr: { type: "button", "aria-label": t("播放速度") },
    });
    const updateTimeline = () => {
      const total = Number.isFinite(audio.duration) ? audio.duration : 0;
      timeline.value = total > 0 ? String(Math.round((audio.currentTime / total) * 1000)) : "0";
      currentTime.textContent = formatTime(audio.currentTime);
      duration.textContent = formatTime(total);
    };
    updateTimeline();
    audio.onloadedmetadata = updateTimeline;
    audio.ontimeupdate = () => {
      updateTimeline();
      this.trackAudioProgress(item, audio);
    };
    audio.onended = () => {
      this.completeAudioProgress(item);
      if (!this.playAfterEnd(item)) {
        this.playing = false;
        setIcon(play, "play");
        play.setAttr("aria-label", t("继续播放"));
      }
    };
    previous.addEventListener("click", () => void this.playAdjacentArticle(item, -1));
    next.addEventListener("click", () => void this.playAdjacentArticle(item, 1));
    play.addEventListener("click", async () => {
      if (audio.paused) {
        try {
          await audio.play();
          this.beginAudioProgress(item);
          this.playing = true;
          setIcon(play, "pause");
          play.setAttr("aria-label", t("暂停"));
        } catch {
          new Notice(t("系统阻止了自动播放，请再点击一次播放键。"), 3500);
        }
      } else {
        audio.pause();
        this.playing = false;
        setIcon(play, "play");
        play.setAttr("aria-label", t("继续播放"));
      }
    });
    timeline.addEventListener("input", () => {
      if (audio.duration) audio.currentTime = (Number(timeline.value) / 1000) * audio.duration;
    });
    const speeds = [1, 1.25, 1.5, 2];
    speed.addEventListener("click", () => {
      const currentIndex = Math.max(0, speeds.findIndex((value) => value === audio.playbackRate));
      const nextSpeed = speeds[(currentIndex + 1) % speeds.length];
      audio.playbackRate = nextSpeed;
      speed.textContent = `${nextSpeed}×`;
    });
    if (shouldAutoplay) {
      void audio.play().then(() => {
        this.beginAudioProgress(item);
        this.playing = true;
        setIcon(play, "pause");
        play.setAttr("aria-label", t("暂停"));
      }).catch(() => {
        this.playing = false;
        setIcon(play, "play");
      });
    }
  }

  private beginAudioProgress(item: ContentItem): void {
    const saved = this.plugin.contentProgress(item.file);
    if (!saved) void this.plugin.startContent(item.file);
    this.updateRenderedStatus(item, saved?.progress || 1);
  }

  private trackAudioProgress(item: ContentItem, audio: HTMLAudioElement): void {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const progress = Math.max(1, Math.min(100, (audio.currentTime / audio.duration) * 100));
    void this.plugin.setContentProgress(item.file, progress, progress >= 90);
    this.updateRenderedStatus(item, progress);
    const button = this.contentEl.querySelector<HTMLButtonElement>(".cld-listen-state-button");
    if (button && progress >= 90) this.updateListenStateButton(button, item);
  }

  private completeAudioProgress(item: ContentItem): void {
    void this.plugin.markContentComplete(item.file);
    this.updateRenderedStatus(item, 100);
    const button = this.contentEl.querySelector<HTMLButtonElement>(".cld-listen-state-button");
    if (button) this.updateListenStateButton(button, item);
  }

  private updateListenStateButton(button: HTMLButtonElement, item: ContentItem): void {
    const complete = this.plugin.contentProgress(item.file)?.state === "complete";
    button.empty();
    const icon = button.createSpan();
    setIcon(icon, complete ? "check" : "circle-check");
    button.createSpan({ text: complete ? t("已听完 · 设为未听") : t("标记已听完") });
  }

  private async renderPodcastDetail(parent: HTMLElement, item: ContentItem): Promise<void> {
    const playerCard = parent.createDiv({ cls: "cld-podcast-player" });
    const header = playerCard.createDiv({ cls: "cld-podcast-header" });
    const visual = header.createDiv({ cls: "cld-podcast-artwork" });
    const override = this.plugin.settings.coverOverrides[item.file.path] || "";
    const cover = this.plugin.indexer.resolveResource(override, item.file) || item.cover;
    if (cover) {
      visual.addClass("has-image");
      visual.style.backgroundImage = `url("${cover.replace(/"/g, "%22")}")`;
    }
    else {
      const wave = visual.createDiv({ cls: "cld-podcast-wave", attr: { "aria-hidden": "true" } });
      for (const height of [24, 48, 72, 44, 64, 32, 54]) {
        wave.createSpan().style.height = `${height}%`;
      }
    }
    const copy = header.createDiv({ cls: "cld-podcast-copy" });
    copy.createEl("small", { text: `${item.subtitle} · ${this.plugin.indexer.kindLabel(item.kind)} · ${formatDate(item.created)}` });
    copy.createEl("h2", { text: item.title });
    if (item.excerpt && item.excerpt !== item.subtitle) copy.createEl("p", { text: item.excerpt });
    const audioUrl = await this.resolveAudio(item);
    const consoleEl = playerCard.createDiv({ cls: "cld-player-console" });
    const timeline = consoleEl.createEl("input", { cls: "cld-audio-range", attr: { type: "range", min: "0", max: "1000", value: "0", "aria-label": t("播放进度") } });
    const timelineRow = consoleEl.createDiv({ cls: "cld-player-timecodes" });
    const currentTime = timelineRow.createEl("time", { text: "00:00" });
    const duration = timelineRow.createEl("time", { text: "00:00" });
    const controls = consoleEl.createDiv({ cls: "cld-player-controls" });
    const previous = this.iconButton(controls, "skip-back", t("上一条"));
    const play = controls.createEl("button", { cls: "cld-play-button", attr: { type: "button", "aria-label": t("播放") } });
    setIcon(play, "play");
    const next = this.iconButton(controls, "skip-forward", t("下一条"));
    const options = consoleEl.createDiv({ cls: "cld-player-options" });
    this.createPlaybackModeSelect(options);
    const speed = options.createEl("button", { cls: "cld-speed-control", text: "1×", attr: { type: "button", "aria-label": t("播放速度") } });
    if (audioUrl) {
      const shouldAutoplay = this.autoplayItemId === item.id;
      this.autoplayItemId = null;
      const wasPlaying = this.audioItemId === item.id && Boolean(this.audio && !this.audio.paused);
      this.audio = this.prepareAudio(item, audioUrl, shouldAutoplay);
      this.audio.onloadedmetadata = () => {
        duration.textContent = formatTime(this.audio?.duration ?? 0);
      };
      this.audio.ontimeupdate = () => {
        if (!this.audio?.duration) return;
        timeline.value = String(Math.round((this.audio.currentTime / this.audio.duration) * 1000));
        currentTime.textContent = formatTime(this.audio.currentTime);
        this.trackAudioProgress(item, this.audio);
        this.renderMiniPlayer(item);
      };
      this.audio.onended = () => {
        this.completeAudioProgress(item);
        if (!this.playAfterEnd(item)) {
          this.playing = false;
          setIcon(play, "play");
        }
      };
      previous.addEventListener("click", () => this.playAdjacent(item, -1, true));
      next.addEventListener("click", () => this.playAdjacent(item, 1, true));
      play.addEventListener("click", async () => {
        if (!this.audio) return;
        if (this.audio.paused) {
          await this.audio.play();
          this.beginAudioProgress(item);
          this.playing = true;
          setIcon(play, "pause");
        } else {
          this.audio.pause();
          this.playing = false;
          setIcon(play, "play");
        }
      });
      timeline.addEventListener("input", () => {
        if (this.audio?.duration) this.audio.currentTime = (Number(timeline.value) / 1000) * this.audio.duration;
      });
      const speeds = [1, 1.25, 1.5, 2];
      let speedIndex = 0;
      speed.addEventListener("click", () => {
        speedIndex = (speedIndex + 1) % speeds.length;
        if (this.audio) this.audio.playbackRate = speeds[speedIndex];
        speed.textContent = `${speeds[speedIndex]}×`;
      });
      if (shouldAutoplay) {
        void this.audio.play().then(() => {
          this.beginAudioProgress(item);
          this.playing = true;
          setIcon(play, "pause");
        }).catch(() => {
          this.playing = false;
          setIcon(play, "play");
        });
      } else if (wasPlaying) {
        this.playing = true;
        setIcon(play, "pause");
      }
    } else {
      this.destroyAudio();
      this.autoplayItemId = null;
      play.addEventListener("click", () => this.executeCommand("vaultcast:open-player"));
      timeline.disabled = true;
      consoleEl.createEl("small", { cls: "cld-player-status", text: t("没有检测到本地音频；播放按钮将打开 VaultCast。") });
    }
    const actions = playerCard.createDiv({ cls: "cld-detail-actions" });
    const listened = actions.createEl("button", { cls: "cld-text-button cld-listen-state-button", attr: { type: "button" } });
    this.updateListenStateButton(listened, item);
    listened.addEventListener("click", async () => {
      if (this.plugin.contentProgress(item.file)?.state === "complete") {
        await this.plugin.resetContentProgress(item.file);
      } else {
        await this.plugin.markContentComplete(item.file);
      }
      this.updateListenStateButton(listened, item);
      this.updateRenderedStatus(item);
    });
    const source = actions.createEl("button", { cls: "cld-text-button", text: item.file.extension === "md" ? t("打开节目笔记") : t("打开音频文件"), attr: { type: "button" } });
    source.addEventListener("click", () => void this.openFile(item.file));
    if (item.externalUrl) {
      const link = actions.createEl("button", { cls: "cld-text-button", text: t("打开原始链接"), attr: { type: "button" } });
      link.addEventListener("click", () => window.open(item.externalUrl, "_blank"));
    }
    if (this.getMatchedNote(item)) {
      const article = actions.createEl("button", { cls: "cld-text-button", text: t("阅读对应文章"), attr: { type: "button" } });
      article.addEventListener("click", () => this.openMatchedArticle(item));
    }
    const moment = parent.createDiv({ cls: "cld-moment cld-glass" });
    moment.createEl("strong", { text: t("记录此刻") });
    const thought = moment.createEl("textarea", { cls: "cld-textarea", attr: { rows: "4", placeholder: t("记录现在想到的内容…"), "aria-label": t("此刻的想法") } });
    const save = moment.createEl("button", { cls: "cld-primary-button", text: t("保存想法"), attr: { type: "button" } });
    save.addEventListener("click", async () => {
      const time = formatTime(this.audio?.currentTime ?? 0);
      const file = await this.plugin.appendAnnotation(item, thought.value, "", time);
      if (!file) {
        new Notice(t("请先写下想法。"));
        return;
      }
      thought.value = "";
      new Notice(t("已保存到 {path}", { path: file.path }));
    });

  }

  private async renderPodcastInspector(layout: HTMLElement): Promise<void> {
    const aside = layout.createEl("aside", { cls: "cld-inspector cld-side-player cld-glass", attr: { "aria-label": t("当前播放节目") } });
    const item = this.selected || this.currentItems()[0];
    if (!item) {
      aside.createEl("small", { text: t("当前播放") });
      aside.createEl("h3", { text: t("选择一集节目") });
      return;
    }

    const artwork = aside.createDiv({ cls: "cld-side-player-cover" });
    const override = this.plugin.settings.coverOverrides[item.file.path] || "";
    const cover = this.plugin.indexer.resolveResource(override, item.file) || item.cover;
    if (cover) {
      artwork.addClass("has-image");
      artwork.style.backgroundImage = `url("${cover.replace(/"/g, "%22")}")`;
    } else {
      artwork.createSpan({ cls: "cld-side-player-initials", text: initials(item.title) });
    }

    const copy = aside.createDiv({ cls: "cld-side-player-copy" });
    copy.createEl("small", { text: `${item.subtitle} · ${t("当前节目")}` });
    copy.createEl("h3", { text: item.title });
    this.renderContentStatus(copy, item);
    if (item.excerpt && item.excerpt !== item.subtitle) copy.createEl("p", { text: item.excerpt });

    const timeline = aside.createEl("input", { cls: "cld-audio-range", attr: { type: "range", min: "0", max: "1000", value: "0", "aria-label": t("播放进度") } });
    const timelineRow = aside.createDiv({ cls: "cld-player-timecodes" });
    const current = timelineRow.createEl("time", { text: "00:00" });
    const total = timelineRow.createEl("time", { text: "00:00" });
    const controls = aside.createDiv({ cls: "cld-side-player-controls" });
    const previous = this.iconButton(controls, "skip-back", t("上一条"));
    const play = controls.createEl("button", { cls: "cld-play-button", attr: { type: "button", "aria-label": t("播放") } });
    setIcon(play, "play");
    const next = this.iconButton(controls, "skip-forward", t("下一条"));
    const options = aside.createDiv({ cls: "cld-player-options" });
    this.createPlaybackModeSelect(options);
    const speed = options.createEl("button", { cls: "cld-speed-control", text: "1×", attr: { type: "button", "aria-label": t("播放速度") } });

    const audioUrl = await this.resolveAudio(item);
    if (audioUrl) {
      const shouldAutoplay = this.autoplayItemId === item.id;
      this.autoplayItemId = null;
      const wasPlaying = this.audioItemId === item.id && Boolean(this.audio && !this.audio.paused);
      this.audio = this.prepareAudio(item, audioUrl, shouldAutoplay);
      this.audio.onloadedmetadata = () => { total.textContent = formatTime(this.audio?.duration ?? 0); };
      this.audio.ontimeupdate = () => {
        if (!this.audio?.duration) return;
        current.textContent = formatTime(this.audio.currentTime);
        timeline.value = String(Math.round((this.audio.currentTime / this.audio.duration) * 1000));
        this.trackAudioProgress(item, this.audio);
        this.renderMiniPlayer(item);
      };
      this.audio.onended = () => {
        this.completeAudioProgress(item);
        if (!this.playAfterEnd(item)) {
          this.playing = false;
          setIcon(play, "play");
        }
      };
      previous.addEventListener("click", () => this.playAdjacent(item, -1, true));
      next.addEventListener("click", () => this.playAdjacent(item, 1, true));
      play.addEventListener("click", async () => {
        if (!this.audio) return;
        if (this.audio.paused) {
          await this.audio.play();
          this.beginAudioProgress(item);
          this.playing = true;
          setIcon(play, "pause");
        } else {
          this.audio.pause();
          this.playing = false;
          setIcon(play, "play");
        }
      });
      timeline.addEventListener("input", () => {
        if (this.audio?.duration) this.audio.currentTime = (Number(timeline.value) / 1000) * this.audio.duration;
      });
      const speeds = [1, 1.25, 1.5, 2];
      let speedIndex = 0;
      speed.addEventListener("click", () => {
        speedIndex = (speedIndex + 1) % speeds.length;
        if (this.audio) this.audio.playbackRate = speeds[speedIndex];
        speed.textContent = `${speeds[speedIndex]}×`;
      });
      if (shouldAutoplay) {
        void this.audio.play().then(() => {
          this.beginAudioProgress(item);
          this.playing = true;
          setIcon(play, "pause");
        }).catch(() => {
          this.playing = false;
          setIcon(play, "play");
          new Notice(t("系统阻止了自动播放，请点击一次右侧播放键。"), 3500);
        });
      } else if (wasPlaying) {
        this.playing = true;
        setIcon(play, "pause");
        this.renderMiniPlayer(item);
      }
    } else {
      this.destroyAudio();
      const shouldOpenFallback = this.autoplayItemId === item.id;
      this.autoplayItemId = null;
      timeline.disabled = true;
      play.addEventListener("click", () => this.executeCommand("vaultcast:open-player"));
      aside.createEl("small", { cls: "cld-player-status", text: t("未检测到本地音频") });
      if (shouldOpenFallback) this.executeCommand("vaultcast:open-player");
    }

    const matchedNote = this.getMatchedNote(item);
    if (matchedNote) {
      const article = aside.createEl("button", { cls: "cld-primary-button cld-open-article", text: t("阅读对应文章"), attr: { type: "button" } });
      article.addEventListener("click", () => this.openMatchedArticle(item));
    }
  }

  private renderInspector(layout: HTMLElement): void {
    const aside = layout.createEl("aside", { cls: "cld-inspector cld-glass", attr: { "aria-label": t("内容详情") } });
    const item = this.selected || this.currentItems()[0];
    if (!item) {
      aside.createEl("small", { text: t("内容详情") });
      aside.createEl("h3", { text: t("选择一项内容") });
      aside.createEl("p", { text: t("封面、进度和下一步操作会显示在这里。") });
      return;
    }
    const preview = aside.createDiv({ cls: `cld-inspector-cover cld-kind-${item.kind}` });
    const cover = this.plugin.indexer.resolveResource(this.plugin.settings.coverOverrides[item.file.path] || "", item.file) || item.cover;
    if (cover) preview.style.backgroundImage = `url("${cover.replace(/"/g, "%22")}")`;
    else {
      const icon = preview.createSpan();
      setIcon(icon, item.source.icon || "file-text");
    }
    aside.createEl("small", { text: this.plugin.indexer.kindLabel(item.kind) });
    aside.createEl("h3", { text: item.title });
    aside.createEl("p", { text: item.subtitle });
    const savedProgress = this.plugin.contentProgress(item.file)?.progress ?? item.progress;
    const head = aside.createDiv({ cls: "cld-progress-head" });
    head.createSpan({ text: t("进度") });
    head.createEl("strong", { text: `${Math.round(savedProgress)}%` });
    const track = aside.createDiv({ cls: "cld-track" });
    track.createSpan().style.width = `${savedProgress}%`;
    const open = aside.createEl("button", { cls: "cld-primary-button", text: item.kind === "podcast" ? t("打开播放器") : t("继续阅读"), attr: { type: "button" } });
    open.addEventListener("click", () => {
      this.selected = item;
      this.detailOpen = true;
      void this.refresh();
    });
  }

  private renderMiniPlayer(item: ContentItem): void {
    const host = this.contentEl.querySelector<HTMLElement>(".cld-layout-area") ?? this.contentEl.querySelector<HTMLElement>(".cld-root");
    const existing = host?.querySelector<HTMLElement>(".cld-mini-player");
    if (!host || this.detailOpen) {
      existing?.remove();
      return;
    }
    if (!this.audio || !this.playing) {
      existing?.remove();
      return;
    }
    const dock = existing || host.createDiv({ cls: "cld-mini-player cld-glass" });
    dock.empty();
    const copy = dock.createDiv();
    copy.createEl("small", { text: `${t("正在播放")} · ${formatTime(this.audio.currentTime)}` });
    copy.createEl("strong", { text: item.title });
    const button = dock.createEl("button", { cls: "cld-play-button", attr: { type: "button", "aria-label": t("暂停") } });
    setIcon(button, "pause");
    button.addEventListener("click", () => {
      this.audio?.pause();
      this.playing = false;
      dock.remove();
    });
  }

  private async resolveAudio(item: ContentItem): Promise<string> {
    const direct = this.plugin.indexer.resolveResource(item.audioPath, item.file);
    if (direct) return direct;
    if (item.file.extension !== "md") return this.app.vault.getResourcePath(item.file);
    const content = await this.app.vault.cachedRead(item.file);
    const wikiLink = content.match(/!?\[\[([^\]]+\.(?:mp3|m4a|wav|flac|aac|ogg|opus))(?:\|[^\]]+)?\]\]/i);
    if (wikiLink) return this.plugin.indexer.resolveResource(wikiLink[1], item.file);
    const markdownLink = content.match(/\[[^\]]*\]\(([^)]+\.(?:mp3|m4a|wav|flac|aac|ogg|opus)(?:\?[^)]*)?)\)/i);
    return markdownLink ? this.plugin.indexer.resolveResource(markdownLink[1], item.file) : "";
  }

  private executeCommand(id: string): void {
    const host = this.app as unknown as CommandHost;
    if (!host.commands?.executeCommandById(id)) new Notice(t("对应插件或命令当前不可用。"));
  }

  private async openFile(file: TFile): Promise<void> {
    void this.plugin.recordView(file);
    await this.app.workspace.getLeaf(Platform.isMobile ? false : "tab").openFile(file);
  }

  private iconButton(parent: HTMLElement, iconName: string, label: string): HTMLButtonElement {
    const button = parent.createEl("button", { cls: "cld-icon-button", attr: { type: "button", "aria-label": label } });
    setIcon(button, iconName);
    return button;
  }

  private createPlaybackModeSelect(parent: HTMLElement): HTMLSelectElement {
    const select = parent.createEl("select", {
      cls: "cld-playback-mode",
      attr: { "aria-label": t("播放模式") },
    });
    for (const [value, label] of [
      ["sequential", t("顺序播放")],
      ["list-loop", t("列表循环")],
      ["single-loop", t("单曲循环")],
      ["shuffle", t("随机播放")],
    ] as const) select.createEl("option", { value, text: label });
    select.value = this.plugin.settings.playbackMode;
    select.addEventListener("change", async () => {
      this.plugin.settings.playbackMode = select.value as typeof this.plugin.settings.playbackMode;
      await this.plugin.saveSettings(false);
    });
    return select;
  }

  private playAfterEnd(item: ContentItem): boolean {
    if (this.plugin.settings.playbackMode === "single-loop") {
      if (!this.audio) return false;
      this.audio.currentTime = 0;
      void this.audio.play();
      this.playing = true;
      return true;
    }
    if (this.plugin.settings.playbackMode === "shuffle") return this.playRandom(item);
    return this.playAdjacent(item, 1, this.plugin.settings.playbackMode === "list-loop");
  }

  private playRandom(item: ContentItem): boolean {
    const queue = this.currentItems().filter((entry) => entry.kind === "podcast");
    const choices = queue.filter((entry) => entry.id !== item.id);
    const target = choices[Math.floor(Math.random() * choices.length)];
    if (!target) return false;
    this.articleReturnItem = null;
    this.selected = target;
    void this.plugin.recordView(target.file);
    this.autoplayItemId = target.id;
    void this.refresh();
    return true;
  }

  private getMatchedNote(item: ContentItem): TFile | null {
    if (!item.notePath) return null;
    const file = this.app.vault.getAbstractFileByPath(item.notePath);
    return file instanceof TFile ? file : null;
  }

  private openMatchedArticle(item: ContentItem): void {
    const note = this.getMatchedNote(item);
    if (!note) {
      new Notice(t("没有找到与这条音频对应的文章。"));
      return;
    }
    this.openArticleFile(note, item);
  }

  private openArticlePath(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) this.openArticleFile(file);
    else new Notice(t("原文章已经移动或不存在。"));
  }

  private openArticleFile(note: TFile, returnPodcast: ContentItem | null = null): void {
    void this.plugin.recordView(note);
    const source = this.sourceForNote(note);
    if (!source) {
      void this.openFile(note);
      return;
    }
    if (returnPodcast && this.audio && this.audioItemId === returnPodcast.id) {
      this.articleReturnItem = returnPodcast;
    } else {
      this.destroyAudio();
    }
    this.selected = this.plugin.indexer.itemForFile(note, source);
    this.autoplayItemId = null;
    this.detailOpen = true;
    void this.refresh();
  }

  private sourceForNote(note: TFile): ContentSource | undefined {
    return this.enabledSources()
      .filter((entry) => entry.id !== ANNOTATION_SOURCE_ID)
      .filter((entry) => entry.kind !== "podcast")
      .filter((entry) => note.path === entry.folder || note.path.startsWith(`${entry.folder.replace(/\/$/, "")}/`))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
  }

  private returnToPodcastList(): void {
    const podcast = this.articleReturnItem;
    if (!podcast) return;
    this.articleReturnItem = null;
    this.selected = podcast;
    this.activeSourceId = podcast.source.id;
    this.detailOpen = false;
    void this.refresh();
  }

  private playAdjacent(item: ContentItem, direction: -1 | 1, wrap: boolean): boolean {
    const queue = this.currentItems().filter((entry) => entry.kind === "podcast");
    if (!queue.length) return false;
    const currentIndex = queue.findIndex((entry) => entry.id === item.id);
    if (currentIndex < 0) return false;
    let nextIndex = currentIndex + direction;
    if (nextIndex < 0 || nextIndex >= queue.length) {
      if (!wrap) return false;
      nextIndex = nextIndex < 0 ? queue.length - 1 : 0;
    }
    const target = queue[nextIndex];
    if (!target || target.id === item.id && queue.length === 1 && !wrap) return false;
    this.articleReturnItem = null;
    this.selected = target;
    void this.plugin.recordView(target.file);
    this.autoplayItemId = target.id;
    void this.refresh();
    return true;
  }

  private async playAdjacentArticle(item: ContentItem, direction: -1 | 1): Promise<void> {
    const queue = this.currentItems().filter((entry) => entry.kind === "podcast");
    const currentIndex = queue.findIndex((entry) => entry.id === item.id);
    if (currentIndex < 0) return;
    for (let offset = 1; offset < queue.length; offset += 1) {
      const index = (currentIndex + direction * offset + queue.length) % queue.length;
      const target = queue[index];
      const note = this.getMatchedNote(target);
      const source = note ? this.sourceForNote(note) : undefined;
      const audioUrl = await this.resolveAudio(target);
      if (!note || !source || !audioUrl) continue;
      this.audio = this.prepareAudio(target, audioUrl, true);
      this.articleReturnItem = target;
      this.selected = this.plugin.indexer.itemForFile(note, source);
      this.autoplayItemId = target.id;
      this.detailOpen = true;
      void this.plugin.recordView(target.file);
      void this.plugin.recordView(note);
      void this.refresh();
      return;
    }
    new Notice(t("没有找到带对应原文的上一条或下一条节目。"));
  }

  private destroyAudio(): void {
    if (!this.audio) return;
    this.audio.pause();
    this.audio.onloadedmetadata = null;
    this.audio.ontimeupdate = null;
    this.audio.onended = null;
    this.audio.src = "";
    this.audio = null;
    this.audioItemId = null;
    this.articleReturnItem = null;
    this.playing = false;
    this.contentEl.querySelector(".cld-mini-player")?.remove();
  }

  private prepareAudio(item: ContentItem, url: string, continuePlayback: boolean): HTMLAudioElement {
    const sameItem = this.audioItemId === item.id;
    const canReuse = Boolean(this.audio && (sameItem || continuePlayback));
    if (!canReuse) {
      this.destroyAudio();
      this.audio = new Audio(url);
    } else if (!sameItem && this.audio) {
      this.audio.onloadedmetadata = null;
      this.audio.ontimeupdate = null;
      this.audio.onended = null;
      this.audio.src = url;
      this.audio.load();
    }
    this.audioItemId = item.id;
    return this.audio!;
  }
}

async function openMusicApp(url: string): Promise<void> {
  let resolvedUrl = url;
  if (isQqMusicUrl(url) && !/(?:playlist|gedan)[/:]\d+|[?&]id=\d+/i.test(url)) {
    try {
      const response = await requestUrl({
        url,
        method: "GET",
        headers: {
          Accept: "text/html",
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15",
        },
      });
      const canonical = response.text.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)/i)?.[1]
        || response.text.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)/i)?.[1]
        || "";
      if (canonical) resolvedUrl = canonical.replace(/&amp;/g, "&");
    } catch {
      // Keep the original share URL if QQ blocks the metadata request.
    }
  }
  const songId = resolvedUrl.match(/[#/?&]song[/?&]?id=(\d+)/i)?.[1] || (resolvedUrl.includes("#/song") ? resolvedUrl.match(/[?&]id=(\d+)/i)?.[1] : "");
  let qqSongMid = isQqMusicUrl(resolvedUrl)
    ? resolvedUrl.match(/songDetail[/:]([0-9A-Za-z]+)/i)?.[1] || resolvedUrl.match(/[?&]songmid=([0-9A-Za-z]+)/i)?.[1]
    : "";
  if (qqSongMid && /^\d+$/.test(qqSongMid)) {
    try {
      const songResponse = await requestUrl({
        url: `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songid=${qqSongMid}&format=json`,
        headers: { Accept: "application/json", Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0" },
      });
      const songPayload = JSON.parse(songResponse.text) as { data?: Array<{ mid?: string }> };
      qqSongMid = songPayload.data?.[0]?.mid || qqSongMid;
    } catch {
      // Keep the original value and let the platform decide how to handle it.
    }
  }
  const programId = resolvedUrl.match(/[#/?&]program[/?&]?id=(\d+)/i)?.[1];
  const radioId = resolvedUrl.match(/[#/?&](?:djradio|dj)[/?&]?id=(\d+)/i)?.[1];
  const netEasePlaylistId = !songId
    ? resolvedUrl.match(/[#/?&]playlist[/?&]?id=(\d+)/i)?.[1] || resolvedUrl.match(/playlist[/:](\d+)/i)?.[1]
    : "";
  const qqPlaylistId = !songId && isQqMusicUrl(resolvedUrl)
    ? resolvedUrl.match(/(?:playlist|gedan)[/:](\d+)/i)?.[1] || resolvedUrl.match(/[?&](?:id|playlistid|dissid)=(\d+)/i)?.[1]
    : "";
  const qqAlbumId = !songId && isQqMusicUrl(resolvedUrl)
    ? resolvedUrl.match(/albumDetail[/:](\d+)/i)?.[1] || resolvedUrl.match(/[?&]albumId=(\d+)/i)?.[1]
    : "";
  const qqScheme = Platform.isMobile ? "qqmusic" : "qqmusicmac";
  const deepLink = songId
    ? `orpheus://song/${songId}`
    : qqSongMid
      ? `${qqScheme}://qq.com/media/playSonglist?p=${encodeURIComponent(JSON.stringify({ action: "play", song: [{ songmid: qqSongMid }] }))}`
    : programId
      ? `orpheus://program/${programId}`
      : radioId
        ? `orpheus://radio/${radioId}`
    : netEasePlaylistId
      ? `orpheus://playlist/${netEasePlaylistId}`
      : qqAlbumId
        ? `${qqScheme}://qq.com/ui/album?p=${encodeURIComponent(JSON.stringify({ id: qqAlbumId }))}`
      : qqPlaylistId
        ? `${qqScheme}://qq.com/ui/gedan?p=${encodeURIComponent(JSON.stringify({ id: qqPlaylistId }))}`
        : "";
  const appPath = Platform.isMobile ? "" : isQqMusicUrl(resolvedUrl) ? "/Applications/QQMusic.app" : "/Applications/NeteaseMusic.app";
  if (deepLink) {
    try {
      await openExternalUrl(deepLink, appPath);
      return;
    } catch {
      // If macOS rejects the custom scheme, fall back to the original link.
    }
  }
  await openExternalUrl(url);
}

function openExternalUrl(url: string, _appPath = ""): Promise<void> {
  if (Platform.isMobile) {
    window.location.href = url;
    return Promise.resolve();
  }
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch {
    return Promise.reject(new Error(t("无法打开外部链接")));
  }
  return Promise.resolve();
}

function relativeTime(time: number): string {
  if (!time) return t("尚未");
  const minutes = Math.round((Date.now() - time) / 60_000);
  if (minutes < 1) return t("刚刚");
  if (minutes < 60) return t("{count} 分钟前", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("{count} 小时前", { count: hours });
  return t("{count} 天前", { count: Math.round(hours / 24) });
}

function isListening(item: ContentItem): boolean {
  return item.kind === "podcast" || item.kind === "podlink";
}

function isWatching(item: ContentItem): boolean {
  return item.kind === "video";
}

function isSupportedMusicUrl(url: string): boolean {
  return /^https?:\/\/(?:www\.)?(?:music\.163\.com|y\.qq\.com|i\.y\.qq\.com|c6\.y\.qq\.com)\//i.test(url) || isYouTubeUrl(url);
}

function isQqMusicUrl(url: string): boolean {
  return /(?:^|\/)(?:y\.qq\.com|i\.y\.qq\.com|c6\.y\.qq\.com)\//i.test(url);
}

function musicPlatformLabel(url: string): string {
  if (isYouTubeUrl(url)) return "YouTube";
  return isQqMusicUrl(url) ? t("QQ音乐") : t("网易云音乐");
}

function isNetEaseProgramUrl(url: string): boolean {
  return /music\.163\.com\/(?:dj|djradio)(?:[/?#]|$)/i.test(url);
}

class NoteTitleModal extends Modal {
  constructor(
    app: App,
    private sourceName: string,
    private onSubmitTitle: (title: string) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("新建笔记") });
    contentEl.createEl("p", { text: t("保存到：{name}", { name: this.sourceName }) });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const input = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("输入笔记标题"), autocomplete: "off", "aria-label": t("笔记标题") },
    });
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const create = actions.createEl("button", { cls: "mod-cta", text: t("创建"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) {
        new Notice(t("请输入笔记标题。"));
        input.focus();
        return;
      }
      create.disabled = true;
      try {
        await this.onSubmitTitle(title);
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("创建失败：{message}", { message: error.message }) : t("创建失败，请重试。"));
        create.disabled = false;
      }
    });
    window.setTimeout(() => input.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class AnnotationEditModal extends Modal {
  constructor(
    app: App,
    private annotation: StoredAnnotation,
    private onSubmit: (quote: string, note: string) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("编辑批注") });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    form.createEl("label", { text: t("摘录原文") });
    const quote = form.createEl("textarea", { cls: "cld-textarea", attr: { rows: "4", "aria-label": t("摘录原文") } });
    quote.value = this.annotation.quote;
    form.createEl("label", { text: t("批注内容") });
    const note = form.createEl("textarea", { cls: "cld-textarea", attr: { rows: "6", "aria-label": t("批注内容") } });
    note.value = this.annotation.note;
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const save = actions.createEl("button", { cls: "mod-cta", text: t("保存修改"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        await this.onSubmit(quote.value, note.value);
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("保存失败：{message}", { message: error.message }) : t("保存失败，请重试。"));
        save.disabled = false;
      }
    });
    window.setTimeout(() => note.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class AnnotationDeleteModal extends Modal {
  constructor(app: App, private onConfirm: () => Promise<void>) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("删除这条批注？") });
    contentEl.createEl("p", { text: t("删除后文章高亮和这条批注会一并移除。") });
    const actions = contentEl.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const remove = actions.createEl("button", { cls: "mod-warning", text: t("删除"), attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        await this.onConfirm();
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("删除失败：{message}", { message: error.message }) : t("删除失败，请重试。"));
        remove.disabled = false;
      }
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class PodcastLinkModal extends Modal {
  constructor(
    app: App,
    private sourceName: string,
    private onSubmitLink: (link: string, follow: boolean) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("添加播客") });
    contentEl.createEl("p", { text: `${t("保存到：{name}", { name: this.sourceName })} · ${t("粘贴单集分享链接即可")}` });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const input = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("Apple 播客 / 小宇宙 / Spotify 链接"), autocomplete: "off", "aria-label": t("播客链接") },
    });
    // Only show links can be followed; the option appears once one is pasted.
    const followRow = form.createEl("label", { cls: "cld-follow-option" });
    const follow = followRow.createEl("input", { attr: { type: "checkbox" } });
    follow.checked = true;
    followRow.createSpan({ text: t("关注这个节目，以后有新的一期自动拉取") });
    followRow.hide();
    input.addEventListener("input", () => followRow.toggle(isPodcastShowLink(input.value)));
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const create = actions.createEl("button", { cls: "mod-cta", text: t("添加"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const link = extractPodcastUrl(input.value);
      if (!podcastPlatform(link)) {
        new Notice(t("请粘贴 Apple 播客、小宇宙或 Spotify 的分享链接。"));
        input.focus();
        return;
      }
      create.disabled = true;
      create.setText(t("获取中…"));
      try {
        await this.onSubmitLink(link, isPodcastShowLink(link) && follow.checked);
        this.close();
      } catch (error) {
        console.warn("[Content Library] Podcast link failed", error);
        new Notice(t("没能读取这个链接，请确认是单集或节目的公开分享链接。"), 6000);
        create.disabled = false;
        create.setText(t("添加"));
      }
    });
    window.setTimeout(() => input.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

type BiliWebview = HTMLElement & {
  executeJavaScript(code: string): Promise<unknown>;
  insertCSS(css: string): Promise<string>;
  reload?(): void;
};

function biliPageUrl(bvid: string, part: number, start: number): string {
  const params = new URLSearchParams();
  if (part > 1) params.set("p", String(part));
  if (start > 0) params.set("t", String(Math.floor(start)));
  const query = params.toString();
  return `https://www.bilibili.com/video/${bvid}/${query ? `?${query}` : ""}`;
}

/** Only B站's player is shown: it is pinned over the whole page and everything else hidden. */
const BILI_PLAYER_CSS = `
html, body { overflow: hidden !important; background: #000 !important; }
#bilibili-player, .bpx-player-container, #playerWrap, .player-wrap {
  position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
  max-width: none !important; max-height: none !important; margin: 0 !important; z-index: 2147483000 !important;
}
.bpx-player-container .bpx-player-sending-area, .bili-header, #biliMainHeader, .fixed-sidenav-storage,
.bili-mini-mask, .login-tip, .vip-login-tip { display: none !important; }
`;

/**
 * Pages in the player that try to open a new window (window.open, target="_blank") would be sent
 * to the system browser by Obsidian; open them in the player instead.
 */
const KEEP_INSIDE_SCRIPT = `(() => {
  if (window.__cldKeepInside) return;
  window.__cldKeepInside = true;
  window.open = function (url) {
    if (url) location.href = new URL(String(url), location.href).href;
    return window;
  };
  document.addEventListener("click", (event) => {
    const link = event.target && event.target.closest ? event.target.closest("a[target]") : null;
    if (link && link.href && link.target !== "_self") {
      event.preventDefault();
      location.href = link.href;
    }
  }, true);
})()`;

/** Seeks the page's active <video> (waiting up to ~15 s for it to appear) and plays. */
function webSeekScript(seconds: number): string {
  const sec = Math.floor(seconds);
  return `(() => {
    let tries = 0;
    const pickVideo = () => {
      const videos = Array.from(document.querySelectorAll("video"));
      if (!videos.length) return null;
      return videos.slice().sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const scoreA = (a.readyState >= 1 ? 1e9 : 0) + ra.width * ra.height;
        const scoreB = (b.readyState >= 1 ? 1e9 : 0) + rb.width * rb.height;
        return scoreB - scoreA;
      })[0];
    };
    const go = () => {
      const p = document.getElementById("movie_player");
      if (p && typeof p.seekTo === "function") {
        p.seekTo(${sec}, true);
        if (typeof p.playVideo === "function") p.playVideo();
        return;
      }
      const v = pickVideo();
      if (v && v.readyState >= 1) { v.currentTime = ${sec}; v.play(); return; }
      if (v && !v.dataset.cldSeek) { v.dataset.cldSeek = "1"; v.addEventListener("loadedmetadata", () => { v.currentTime = ${sec}; v.play(); }, { once: true }); }
      if (++tries < 60) setTimeout(go, 250);
    };
    go();
  })()`;
}

/**
 * Quark's page layout is not public, so instead of hiding known parts this finds the box that
 * holds the <video> and its controls and pins it over the whole page. Re-checked while the page loads.
 */
const QUARK_FOCUS_SCRIPT = `(() => {
  if (window.__cldFocus) return;
  // Only the video player page; never the login or file list pages.
  if (!/#\\/video\\//.test(location.href)) return;
  window.__cldFocus = true;
  const style = document.createElement("style");
  style.textContent = "html,body{overflow:hidden!important;background:#000!important}" +
    ".cld-focus-player{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;margin:0!important;z-index:2147483000!important;background:#000!important}" +
    ".cld-focus-player video{width:100%!important;height:100%!important;object-fit:contain!important}";
  document.head.appendChild(style);
  const pick = () => {
    const video = document.querySelector("video");
    if (!video) return null;
    const box = video.getBoundingClientRect();
    let el = video;
    // Climb while the parent is still about the video's own size (the player shell with its controls).
    while (el.parentElement && el.parentElement !== document.body) {
      const r = el.parentElement.getBoundingClientRect();
      if (r.width > box.width * 1.15 || r.height > box.height * 1.35) break;
      el = el.parentElement;
    }
    return el;
  };
  let current = null;
  const apply = () => {
    const el = pick();
    if (!el || el === current) return;
    if (current) current.classList.remove("cld-focus-player");
    el.classList.add("cld-focus-player");
    current = el;
  };
  apply();
  new MutationObserver(apply).observe(document.documentElement, { childList: true, subtree: true });
})()`;

/** File name of the video shown on Quark's player page (e.g. "Lecture 3.mp4"), without the extension. */
const QUARK_TITLE_SCRIPT = `(() => {
  const pattern = /\\.(mp4|mkv|mov|avi|flv|wmv|m4v|webm|ts|rmvb|3gp)$/i;
  const nodes = Array.from(document.querySelectorAll("h1,h2,h3,div,span,p"));
  for (const node of nodes) {
    if (node.children.length) continue;
    const text = (node.textContent || "").trim();
    if (text.length < 200 && pattern.test(text)) return text.replace(pattern, "");
  }
  const title = (document.title || "").replace(/[-|｜_]?\\s*夸克网盘.*$/, "").trim();
  return pattern.test(title) ? title.replace(pattern, "") : "";
})()`;

/** Quark moves to the file list (/list) once signed in. */
function isQuarkLoggedInUrl(url: string): boolean {
  return /pan\.quark\.cn\/list/i.test(url);
}

/** True when Quark is showing its login screen instead of the drive (not signed in inside Obsidian). */
const QUARK_LOGIN_CHECK_SCRIPT = `(() => {
  const text = document.body ? document.body.innerText || "" : "";
  return /扫码登录|手机登录|请使用夸克网盘\\s*APP|登录表示您已阅读/.test(text) && !document.querySelector("video[src], video source");
})()`;

function createQuarkWebview(url: string, autoplay: boolean, onReady: (view: BiliWebview) => void, onLoginNeeded: () => void): BiliWebview {
  const webview = document.createElement("webview") as BiliWebview;
  webview.setAttribute("src", url);
  let first = true;
  webview.addEventListener("dom-ready", () => {
    void webview.executeJavaScript(KEEP_INSIDE_SCRIPT).catch(() => undefined);
    const autoplayNow = first && !autoplay;
    first = false;
    // The page builds itself after loading; give it a moment before deciding what it shows.
    window.setTimeout(() => {
      void (webview.executeJavaScript(QUARK_LOGIN_CHECK_SCRIPT) as Promise<boolean>).then((needsLogin) => {
        if (needsLogin) {
          onLoginNeeded();
          return;
        }
        void webview.executeJavaScript(QUARK_FOCUS_SCRIPT).catch(() => undefined);
        if (autoplayNow) void webview.executeJavaScript(BILI_PAUSE_SCRIPT).catch(() => undefined);
        window.setTimeout(() => onReady(webview), 800);
      }).catch(() => onReady(webview));
    }, 1200);
  });
  return webview;
}

/** Stops B站's own autoplay once, when the note is only being opened (not a timestamp click). */
const BILI_PAUSE_SCRIPT = `(() => {
  let tries = 0;
  const timer = setInterval(() => {
    const v = document.querySelector("video");
    tries += 1;
    if (v && !v.paused) { v.pause(); clearInterval(timer); }
    if (tries > 40) clearInterval(timer);
  }, 250);
})()`;

function createBiliWebview(bvid: string, part: number, start: number, autoplay: boolean, onReady: () => void): BiliWebview {
  const webview = document.createElement("webview") as BiliWebview;
  webview.setAttribute("src", biliPageUrl(bvid, part, start));
  let first = true;
  webview.addEventListener("dom-ready", () => {
    void webview.executeJavaScript(KEEP_INSIDE_SCRIPT).catch(() => undefined);
    void webview.insertCSS(BILI_PLAYER_CSS).catch(() => undefined);
    if (first && !autoplay) void webview.executeJavaScript(BILI_PAUSE_SCRIPT).catch(() => undefined);
    first = false;
    onReady();
  });
  return webview;
}

/**
 * Focuses only the video player on 抖音 / 小红书 pages once a real <video> stream is active.
 * If a login or captcha gate is blocking playback, leaves the page visible so the user can interact.
 */
function shortVideoControlScript(platform: "douyin" | "xiaohongshu", pauseOnce: boolean): string {
  return `(() => {
    if (window.__cldSvInit) return;
    window.__cldSvInit = true;
    const platform = ${JSON.stringify(platform)};
    const pauseOnce = ${JSON.stringify(pauseOnce)};

    const style = document.createElement("style");
    style.textContent =
      "html.cld-sv-focused, html.cld-sv-focused body { overflow: hidden !important; background: #000 !important; }" +
      ".cld-sv-ancestor { transform: none !important; contain: none !important; filter: none !important; overflow: visible !important; }" +
      ".cld-sv-player { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; " +
      "max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border-radius: 0 !important; " +
      "z-index: 2147483000 !important; background: #000 !important; }" +
      ".cld-sv-player video { width: 100% !important; height: 100% !important; object-fit: contain !important; }" +
      "html.cld-sv-focused.cld-sv-douyin header, html.cld-sv-focused.cld-sv-douyin #douyin-header, " +
      "html.cld-sv-focused.cld-sv-douyin #douyin-navigation, html.cld-sv-focused.cld-sv-douyin [data-e2e='douyin-header'] { display: none !important; }";
    (document.head || document.documentElement).appendChild(style);

    const hasBlocker = () => {
      const captchaSel = "#captcha_container, .captcha_verify_container, [id*='captcha'], [class*='captcha-verify']";
      const isVisibleBox = (el) => {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0.05 && rect.width > 160 && rect.height > 160;
      };
      if (Array.from(document.querySelectorAll(captchaSel)).some(isVisibleBox)) return true;
      const modalSel = "#login-pannel, [id*='login-pannel'], .reds-modal, [role='dialog']";
      return Array.from(document.querySelectorAll(modalSel)).some((el) => (
        isVisibleBox(el) && /扫码登录|验证码|安全验证|登录后即可|手机登录/.test(el.innerText || "")
      ));
    };

    // Clicking an in-page "登录" button opens our full-size login window instead of getting trapped inside the small dock.
    document.addEventListener("click", (event) => {
      const target = event.target && event.target.closest ? event.target.closest("a, button, [role='button']") : null;
      if (!target) return;
      const label = (target.textContent || "").trim();
      const href = target.getAttribute("href") || "";
      if (/^(?:立即)?登录(?:\/注册)?$/.test(label) || /passport\.|\/login/i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        console.log("__cld_sv_open_login");
      }
    }, true);

    const pickVideo = () => {
      const videos = Array.from(document.querySelectorAll("video")).filter((v) => {
        const r = v.getBoundingClientRect();
        return (v.readyState >= 1 || v.videoWidth > 0 || v.currentSrc) && r.width > 80 && r.height > 80;
      });
      if (!videos.length) return null;
      return videos.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const scoreA = (!a.paused ? 1e9 : 0) + (a.readyState >= 2 ? 1e8 : 0) + ra.width * ra.height;
        const scoreB = (!b.paused ? 1e9 : 0) + (b.readyState >= 2 ? 1e8 : 0) + rb.width * rb.height;
        return scoreB - scoreA;
      })[0];
    };

    const pickShell = (video) => {
      if (platform === "douyin") {
        const xg = video.closest(".xgplayer");
        if (xg) return xg;
      }
      const box = video.getBoundingClientRect();
      let el = video;
      while (el.parentElement && el.parentElement !== document.body) {
        const r = el.parentElement.getBoundingClientRect();
        if (r.width > box.width * 1.25 || r.height > box.height * 1.4) break;
        el = el.parentElement;
      }
      return el;
    };

    let currentShell = null;
    let ancestors = [];
    let reportedAspect = false;
    let reportedTitle = false;
    let pausedOnce = !pauseOnce;

    const cleanPageTitle = () => {
      const raw = (document.title || "").trim();
      const cleaned = platform === "douyin"
        ? raw.replace(/\\s*[-–|｜_]\\s*抖音.*$/, "").trim()
        : raw.replace(/\\s*[-–|｜_]\\s*小红书.*$/, "").trim();
      if (!cleaned || cleaned.length < 2) return "";
      if (/^(抖音|小红书|记录美好生活|你的生活兴趣社区|登录|验证)/.test(cleaned)) return "";
      return cleaned.slice(0, 120);
    };

    const clearAncestors = () => {
      for (const node of ancestors) node.classList.remove("cld-sv-ancestor");
      ancestors = [];
    };

    const unfocus = () => {
      if (currentShell) currentShell.classList.remove("cld-sv-player");
      currentShell = null;
      clearAncestors();
      document.documentElement.classList.remove("cld-sv-focused", "cld-sv-douyin");
    };

    const sync = () => {
      const video = pickVideo();
      if (!video || hasBlocker()) {
        unfocus();
        return;
      }
      if (!pausedOnce && !video.paused) {
        video.pause();
        pausedOnce = true;
      }
      if (!reportedAspect && video.videoWidth > 0 && video.videoHeight > 0) {
        reportedAspect = true;
        console.log("__cld_sv_aspect:" + (video.videoWidth / video.videoHeight).toFixed(4));
      }
      if (!reportedTitle) {
        const t = cleanPageTitle();
        if (t) {
          reportedTitle = true;
          console.log("__cld_sv_title:" + t);
        }
      }
      if (video.readyState >= 2 || video.videoWidth > 0) {
        const shell = pickShell(video);
        if (shell && shell !== currentShell) {
          if (currentShell) currentShell.classList.remove("cld-sv-player");
          clearAncestors();
          let p = shell.parentElement;
          while (p && p !== document.documentElement) {
            p.classList.add("cld-sv-ancestor");
            ancestors.push(p);
            p = p.parentElement;
          }
          shell.classList.add("cld-sv-player");
          currentShell = shell;
          document.documentElement.classList.add("cld-sv-focused");
          if (platform === "douyin") document.documentElement.classList.add("cld-sv-douyin");
          setTimeout(() => window.dispatchEvent(new Event("resize")), 80);
        }
      }
    };

    let ticks = 0;
    const loop = () => {
      ticks += 1;
      sync();
      if (ticks < 45) setTimeout(loop, ticks < 15 ? 350 : 1000);
    };
    loop();
    new MutationObserver(sync).observe(document.documentElement, { childList: true, subtree: true });
  })()`;
}

type ShortVideoWebviewOptions = {
  platform: "douyin" | "xiaohongshu";
  url: string;
  autoplay: boolean;
  onReady?: (view: BiliWebview) => void;
  onAspect?: (aspect: number) => void;
  onTitle?: (title: string) => void;
  onRequestLogin?: () => void;
};

function createShortVideoWebview(options: ShortVideoWebviewOptions): BiliWebview {
  const webview = document.createElement("webview") as BiliWebview;
  webview.setAttribute("src", options.url);
  let first = true;
  webview.addEventListener("dom-ready", () => {
    void webview.executeJavaScript(KEEP_INSIDE_SCRIPT).catch(() => undefined);
    void webview.executeJavaScript(shortVideoControlScript(options.platform, first && !options.autoplay)).catch(() => undefined);
    first = false;
    options.onReady?.(webview);
  });
  webview.addEventListener("console-message", (event) => {
    const message = (event as Event & { message?: string }).message || "";
    if (message === "__cld_sv_open_login") {
      options.onRequestLogin?.();
    } else if (message.startsWith("__cld_sv_aspect:")) {
      const aspect = Number(message.slice("__cld_sv_aspect:".length));
      if (Number.isFinite(aspect) && aspect > 0) options.onAspect?.(aspect);
    } else if (message.startsWith("__cld_sv_title:")) {
      const title = message.slice("__cld_sv_title:".length).trim();
      if (title) options.onTitle?.(title);
    }
  });
  return webview;
}

/**
 * Standard reduced desktop Chrome UA matching Obsidian's own Chromium major version,
 * without Obsidian/Electron tokens.
 */
function cleanChromeUserAgent(): string {
  const versions = (window as unknown as { process?: { versions?: Record<string, string | undefined> } }).process?.versions;
  const major = versions?.chrome?.match(/^\d+/)?.[0] || "134";
  if (Platform.isWin) {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  if (Platform.isLinux) {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Dedicated Electron session for YouTube so Obsidian's defaultSession Google UA hook never interferes. */
const YT_PARTITION = "persist:cld-youtube";

const YOUTUBE_LOGIN_URL =
  "https://accounts.google.com/AccountChooser?service=youtube&continue="
  + encodeURIComponent("https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=https%3A%2F%2Fwww.youtube.com%2F");

function isYouTubeLoggedInUrl(url: string): boolean {
  return /^https:\/\/(?:www\.|m\.|music\.)?youtube\.com\/(?!signin|account_login)/i.test(url);
}

/** Only YouTube's player is shown on /watch: pinned full-bleed with page chrome hidden. */
const YT_PLAYER_CSS = `
html, body {
  overflow: hidden !important;
  background: #000 !important;
  margin: 0 !important;
  padding: 0 !important;
}
#masthead-container, ytd-masthead, #secondary, #below, #comments, #related,
tp-yt-app-drawer, #guide, ytd-mini-guide-renderer, ytd-merch-shelf-renderer,
#chat, ytd-live-chat-frame {
  display: none !important;
}
ytd-app, #page-manager, ytd-watch-flexy, #columns, #primary, #primary-inner,
#player, #player-container-outer, #player-container-inner, #player-container,
#full-bleed-container, #player-full-bleed-container, ytd-player, #container.ytd-player {
  margin: 0 !important;
  padding: 0 !important;
  min-width: 0 !important;
  transform: none !important;
  contain: none !important;
  filter: none !important;
}
#movie_player {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: none !important;
  max-height: none !important;
  margin: 0 !important;
  z-index: 2147483000 !important;
  background: #000 !important;
}
#movie_player .html5-video-container {
  width: 100% !important;
  height: 100% !important;
}
#movie_player video.html5-main-video {
  width: 100% !important;
  height: 100% !important;
  left: 0 !important;
  top: 0 !important;
  object-fit: contain !important;
}
#movie_player .ytp-miniplayer-button, #movie_player .ytp-size-button {
  display: none !important;
}
html.cld-yt-has-error #error-screen {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  margin: 0 !important;
  z-index: 2147483001 !important;
  background: #0f0f0f !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  padding: 12px !important;
  box-sizing: border-box !important;
  overflow: auto !important;
}
`;

function youTubeControlScript(mode: "loop" | "queue" | "video", pauseOnce: boolean, autoplay: boolean): string {
  return `(() => {
    const mode = ${JSON.stringify(mode)};
    const pauseOnce = ${JSON.stringify(pauseOnce)};
    const autoplay = ${JSON.stringify(autoplay)};
    const css = ${JSON.stringify(YT_PLAYER_CSS)};

    const onWatch = () => /^\\/watch$/i.test(location.pathname);
    const ensureStyle = () => {
      const existing = document.getElementById("cld-yt-style");
      if (onWatch()) {
        if (!existing) {
          const style = document.createElement("style");
          style.id = "cld-yt-style";
          style.textContent = css;
          (document.head || document.documentElement).appendChild(style);
        }
      } else if (existing) {
        existing.remove();
      }
    };
    ensureStyle();

    if (window.__cldYtInit) return;
    window.__cldYtInit = true;

    const syncSize = () => {
      ensureStyle();
      window.dispatchEvent(new Event("resize"));
      const p = document.getElementById("movie_player");
      if (p && typeof p.setSize === "function") {
        try { p.setSize(); } catch {}
      }
    };
    let resizeTimer = 0;
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(syncSize, 80);
      }).observe(document.documentElement);
    }
    setTimeout(syncSize, 350);
    setTimeout(syncSize, 1200);
    document.addEventListener("yt-navigate-finish", () => setTimeout(syncSize, 200));

    // Clicking "Sign in" inside YouTube's error screen opens our full-size login window.
    document.addEventListener("click", (event) => {
      const target = event.target && event.target.closest ? event.target.closest("a, button") : null;
      if (!target) return;
      const href = target.getAttribute("href") || target.href || "";
      const inError = Boolean(target.closest("#error-screen, .ytp-error, yt-playability-error-supported-renderers"));
      const looksLikeSignIn = /accounts\\.google\\.com|\\/signin|ServiceLogin/i.test(href)
        || (inError && /sign\\s*in|登录/i.test(target.textContent || ""));
      if (looksLikeSignIn) {
        event.preventDefault();
        event.stopPropagation();
        console.log("__cld_yt_open_login");
      }
    }, true);

    const isAd = () => {
      const p = document.getElementById("movie_player");
      return Boolean(p && (p.classList.contains("ad-showing") || p.classList.contains("ad-interrupting")));
    };
    const hasPlaylist = () => /[?&]list=/.test(location.search);

    let pausedOnce = !pauseOnce;
    let startedOnce = !autoplay;
    let reportedLogin = false;
    let reportedEnded = false;
    let boundVideo = null;

    const bindVideo = (v) => {
      if (!v || v === boundVideo) return;
      boundVideo = v;
      v.addEventListener("timeupdate", () => {
        if (v.currentTime < 2) reportedEnded = false;
        if (mode === "loop" && !hasPlaylist() && !isAd() && !v.paused && Number.isFinite(v.duration) && v.duration > 1 && v.duration - v.currentTime <= 0.35) {
          v.currentTime = 0;
          v.play().catch(() => {});
        }
      });
      v.addEventListener("ended", () => {
        if (isAd()) return;
        if (mode === "loop" && !hasPlaylist()) {
          v.currentTime = 0;
          v.play().catch(() => {});
          return;
        }
        if (mode === "queue" && !reportedEnded && (!Number.isFinite(v.duration) || v.duration <= 0 || v.currentTime >= v.duration - 2)) {
          reportedEnded = true;
          console.log("__cld_yt_ended");
        }
      });
    };

    let checks = 0;
    const tick = () => {
      checks += 1;
      ensureStyle();
      const v = document.querySelector("video.html5-main-video") || document.querySelector("video");
      if (v) {
        bindVideo(v);
        if (!startedOnce && (!v.paused || v.currentTime > 0)) startedOnce = true;
        if (!pausedOnce && !v.paused) {
          v.pause();
          pausedOnce = true;
        } else if (!startedOnce && v.readyState >= 2 && v.paused && v.currentTime === 0) {
          startedOnce = true;
          const p = document.getElementById("movie_player");
          if (p && typeof p.playVideo === "function") {
            try { p.playVideo(); } catch {}
          } else {
            v.play().catch(() => {});
          }
        }
      }
      if ((mode === "loop" && !hasPlaylist()) || mode === "queue") {
        const autoBtn = document.querySelector('.ytp-autonav-toggle-button[aria-checked="true"]');
        if (autoBtn) autoBtn.click();
      }
      const hasStream = Boolean(v && (v.readyState >= 2 || v.currentTime > 0));
      const errScreen = document.getElementById("error-screen");
      const screenHidden = Boolean(errScreen && (errScreen.hidden || getComputedStyle(errScreen).display === "none"));
      const errNode = (!screenHidden && errScreen && errScreen.querySelector("yt-playability-error-supported-renderers, #reason"))
        || document.querySelector(".ytp-error-content-wrap");
      const errText = errNode && getComputedStyle(errNode).display !== "none"
        ? (errNode.innerText || "").trim()
        : "";
      if (!hasStream && errText) {
        document.documentElement.classList.add("cld-yt-has-error");
        if (!reportedLogin && /sign in to confirm|not a bot|confirm your age|登录以确认|不是机器人|请登录/i.test(errText)) {
          reportedLogin = true;
          console.log("__cld_yt_login_needed");
        }
      } else if (hasStream) {
        document.documentElement.classList.remove("cld-yt-has-error");
      }
      if (checks < 45) setTimeout(tick, checks < 15 ? 300 : 1000);
    };
    tick();
  })()`;
}

type YouTubeWebviewOptions = {
  url: string;
  autoplay: boolean;
  mode: "loop" | "queue" | "video";
  onReady?: () => void;
  onEnded?: () => void;
  onLoginNeeded?: () => void;
  onRequestLogin?: () => void;
};

function createYouTubeWebview(options: YouTubeWebviewOptions): BiliWebview {
  const webview = document.createElement("webview") as BiliWebview;
  const yt = youTubeSession();
  if (yt?.partition) webview.setAttribute("partition", yt.partition);
  webview.setAttribute("useragent", cleanChromeUserAgent());
  webview.setAttribute("src", options.url);
  let first = true;
  webview.addEventListener("dom-ready", () => {
    void webview.executeJavaScript(KEEP_INSIDE_SCRIPT).catch(() => undefined);
    void webview.executeJavaScript(youTubeControlScript(options.mode, first && !options.autoplay, options.autoplay)).catch(() => undefined);
    first = false;
    options.onReady?.();
  });
  webview.addEventListener("console-message", (event) => {
    const message = (event as Event & { message?: string }).message || "";
    if (message === "__cld_yt_ended") options.onEnded?.();
    else if (message === "__cld_yt_login_needed") options.onLoginNeeded?.();
    else if (message === "__cld_yt_open_login") options.onRequestLogin?.();
  });
  return webview;
}

/**
 * Bilibili login inside Obsidian. The page runs in a <webview> on Obsidian's own session, so the
 * login cookie is the one the embedded player sends; it then offers 720P/1080P instead of 360P.
 */
type ElectronCookie = {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate?: number;
};
type ElectronSession = {
  setUserAgent?(userAgent: string): void;
  cookies: {
    set(details: ElectronCookie): Promise<void>;
    get(filter: { domain?: string; url?: string }): Promise<Array<{ name: string; value: string; domain?: string; path?: string; secure?: boolean }>>;
    remove(url: string, name: string): Promise<void>;
  };
  flushStorageData?(): void;
};
type ElectronWindow = {
  loadURL(url: string, options?: { userAgent?: string }): Promise<void>;
  on(event: "closed", listener: () => void): void;
  close(): void;
  show?(): void;
  focus?(): void;
  isDestroyed(): boolean;
  webContents: {
    getURL(): string;
    session?: ElectronSession;
    setUserAgent?(userAgent: string): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" | "allow" }): void;
  };
};
type ElectronRemote = {
  BrowserWindow: new (options: Record<string, unknown>) => ElectronWindow;
  getCurrentWindow(): unknown;
  session?: {
    defaultSession?: ElectronSession;
    fromPartition?(partition: string): ElectronSession;
  };
};

function electronRemote(): ElectronRemote | null {
  try {
    const load = (window as unknown as { require?: (id: string) => unknown }).require;
    if (!load) return null;
    const electron = load("electron") as { remote?: ElectronRemote } | undefined;
    if (electron?.remote?.BrowserWindow) return electron.remote;
    const remote = load("@electron/remote") as ElectronRemote | undefined;
    return remote?.BrowserWindow ? remote : null;
  } catch {
    return null;
  }
}

/** Returns the Electron session + partition used by our YouTube webviews and cookie importer. */
function youTubeSession(): { session: ElectronSession; partition: string } | null {
  const remote = electronRemote();
  if (!remote) return null;
  try {
    if (remote.session?.fromPartition) {
      const ses = remote.session.fromPartition(YT_PARTITION);
      if (ses?.cookies) {
        ses.setUserAgent?.(cleanChromeUserAgent());
        return { session: ses, partition: YT_PARTITION };
      }
    }
    const fallback = (remote.getCurrentWindow() as { webContents?: { session?: ElectronSession } } | null)?.webContents?.session
      || remote.session?.defaultSession;
    if (fallback?.cookies) return { session: fallback, partition: "" };
  } catch (error) {
    console.warn("[Content Library] YouTube session lookup failed", error);
  }
  return null;
}

/** Installs user-exported YouTube cookies into the YouTube webview's persistent Electron session. */
async function importYouTubeCookies(cookies: ParsedYouTubeCookie[]): Promise<number> {
  const yt = youTubeSession();
  if (!yt) throw new Error(t("当前环境无法写入 Obsidian 会话 Cookie，请确认在桌面版 Obsidian 中使用。"));
  const defaultExpiry = Math.floor(Date.now() / 1000) + 180 * 24 * 3600;
  let saved = 0;
  for (const cookie of cookies) {
    const isGoogle = Boolean(cookie.domain && /google\.com$/i.test(cookie.domain));
    const url = isGoogle ? "https://www.google.com" : "https://www.youtube.com";
    const isHostOnly = cookie.name.startsWith("__Host-");
    const isThirdParty = /^__Secure-3P/i.test(cookie.name);
    const details: ElectronCookie = {
      url,
      name: cookie.name,
      value: cookie.value,
      path: isHostOnly ? "/" : (cookie.path || "/"),
      secure: cookie.secure !== false || cookie.name.startsWith("__Secure-") || isHostOnly,
      httpOnly: false,
      sameSite: isThirdParty ? "no_restriction" : "lax",
      expirationDate: cookie.expirationDate && cookie.expirationDate > Date.now() / 1000 ? cookie.expirationDate : defaultExpiry,
    };
    if (!isHostOnly) details.domain = cookie.domain || ".youtube.com";
    try {
      await yt.session.cookies.set(details);
      saved += 1;
    } catch (error) {
      console.warn("[Content Library] Failed to set YouTube cookie", cookie.name, error);
    }
  }
  yt.session.flushStorageData?.();
  return saved;
}

async function clearYouTubeCookies(): Promise<void> {
  const yt = youTubeSession();
  if (!yt) return;
  for (const domain of ["youtube.com", "google.com"]) {
    try {
      const existing = await yt.session.cookies.get({ domain });
      for (const cookie of existing) {
        const host = (cookie.domain || domain).replace(/^\./, "");
        const scheme = cookie.secure ? "https" : "http";
        await yt.session.cookies.remove(`${scheme}://${host}${cookie.path || "/"}`, cookie.name).catch(() => undefined);
      }
    } catch {
      // Ignore removal errors on individual domains.
    }
  }
  yt.session.flushStorageData?.();
}

/**
 * Opens a site's login page in its own full-size window, centred on screen. It shares Obsidian's
 * session (or an isolated partition when requested), so the login is what the players use.
 * Closes itself once `loggedIn(url)` is true. Falls back to an in-app window where unavailable.
 */
function openSiteLogin(
  app: App,
  heading: string,
  loginUrl: string,
  loggedIn: (url: string) => boolean,
  onDone: () => void,
  options: { userAgent?: string; description?: string; partition?: string } = {},
): void {
  const remote = electronRemote();
  if (!remote) {
    new SiteLoginModal(app, heading, loginUrl, onDone, options).open();
    return;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };
  try {
    const webPreferences: Record<string, unknown> = { contextIsolation: true, nodeIntegration: false };
    if (options.partition) webPreferences.partition = options.partition;
    const win = new remote.BrowserWindow({
      width: 1180,
      height: 780,
      center: true,
      title: heading,
      parent: remote.getCurrentWindow(),
      autoHideMenuBar: true,
      webPreferences,
    });
    if (options.userAgent) win.webContents.setUserAgent?.(options.userAgent);
    const loadOpts = options.userAgent ? { userAgent: options.userAgent } : undefined;
    // Keep everything in this window (Obsidian would send new windows to the browser).
    win.webContents.setWindowOpenHandler(({ url }) => {
      void win.loadURL(url, loadOpts);
      return { action: "deny" };
    });
    const check = () => {
      if (win.isDestroyed()) return;
      if (loggedIn(win.webContents.getURL())) {
        new Notice(t("登录成功"));
        window.setTimeout(() => { if (!win.isDestroyed()) win.close(); }, 600);
      }
    };
    win.webContents.on("did-navigate", check);
    win.webContents.on("did-navigate-in-page", check);
    win.on("closed", finish);
    win.show?.();
    win.focus?.();
    void win.loadURL(loginUrl, loadOpts).catch((error) => {
      console.warn("[Content Library] Login window loadURL failed, using in-app modal", error);
      if (!win.isDestroyed()) win.close();
      if (!finished) new SiteLoginModal(app, heading, loginUrl, onDone, options).open();
    });
  } catch (error) {
    console.warn("[Content Library] Login window failed, using the in-app one", error);
    if (!finished) new SiteLoginModal(app, heading, loginUrl, onDone, options).open();
  }
}

class YouTubeLoginModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private onImported: () => void,
    private onCancelled: () => void,
    private onDirectLogin: () => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("登录 YouTube") });
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text: t("Google 会拦截内嵌窗口直接输入密码登录，最稳妥的方法是直接复用你浏览器里已经登录好的 YouTube 会话（仅保存在本机 Obsidian 中）："),
    });
    const steps = contentEl.createEl("ol", { cls: "cld-yt-login-steps" });
    steps.createEl("li", { text: t("在 Chrome / Safari / Edge 里打开已登录的 youtube.com。") });
    steps.createEl("li", {
      text: t("按 Cmd + Option + I（Windows 按 F12）打开开发者工具 → 点“网络 / Network”→ 顶部筛选项点“Doc / 文档”→ 刷新页面 → 点开第一条 www.youtube.com 请求。"),
    });
    steps.createEl("li", {
      text: t("在右侧 Headers → Request Headers 里找到 cookie 这一行，右键点“复制值 / Copy value”（或右键该请求点 Copy as cURL），粘贴到下面后点“导入并刷新播放器”。"),
    });

    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const textarea = form.createEl("textarea", {
      cls: "cld-yt-cookie-input",
      attr: {
        rows: "5",
        placeholder: t("粘贴 Copy as cURL、Cookie 请求头，或 cookies.txt 内容…"),
        spellcheck: "false",
        "aria-label": t("YouTube Cookie"),
      },
    });
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const openBrowser = actions.createEl("button", { text: t("打开 YouTube ↗"), attr: { type: "button" } });
    openBrowser.addEventListener("click", () => void openExternalUrl("https://www.youtube.com/"));
    const direct = actions.createEl("button", { text: t("尝试直接登录"), attr: { type: "button", title: t("在独立会话窗口中尝试直接登录 Google") } });
    direct.addEventListener("click", () => {
      this.settled = true;
      this.close();
      this.onDirectLogin();
    });
    const clear = actions.createEl("button", { cls: "mod-warning", text: t("清除登录"), attr: { type: "button" } });
    clear.addEventListener("click", async () => {
      await clearYouTubeCookies();
      new Notice(t("已清除 Obsidian 里保存的 YouTube 登录状态。"));
      this.settled = true;
      this.close();
      this.onImported();
    });
    const submit = actions.createEl("button", { cls: "mod-cta", text: t("导入并刷新播放器"), attr: { type: "submit" } });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const { cookies: parsed, curlHadNoCookie } = parseYouTubeCookiesDetailed(textarea.value);
      if (!parsed.length) {
        new Notice(
          curlHadNoCookie
            ? t("你复制的这条 cURL 里不包含 Cookie（可能选了静态资源/缓存请求，或 Safari 不会在 cURL 里带 Cookie）。请在 Network 顶部点“Doc”筛选并刷新 youtube.com，点开 www.youtube.com 请求 → Headers → Request Headers → 找到 cookie 这一行复制它的值。")
            : t("没能识别出 Cookie，请确认复制的是 www.youtube.com 请求里的 cookie 值、Copy as cURL 或 cookies.txt。"),
          8000,
        );
        textarea.focus();
        return;
      }
      if (!hasYouTubeAuthCookie(parsed)) {
        new Notice(t("没有找到 YouTube 登录凭证（如 SAPISID / LOGIN_INFO）。请确认浏览器里已登录 YouTube 后再复制。"), 7000);
        textarea.focus();
        return;
      }
      submit.disabled = true;
      submit.setText(t("导入中…"));
      try {
        const count = await importYouTubeCookies(parsed);
        if (!count) throw new Error(t("写入 Cookie 失败，请重试。"));
        new Notice(t("已导入 YouTube 登录状态（{count} 条 Cookie），正在刷新播放器…", { count }));
        this.settled = true;
        this.close();
        this.onImported();
      } catch (error) {
        new Notice(error instanceof Error ? error.message : t("导入失败，请重试。"), 6000);
        submit.disabled = false;
        submit.setText(t("导入并刷新播放器"));
      }
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.settled) this.onCancelled();
  }
}

class SiteLoginModal extends Modal {
  constructor(
    app: App,
    private heading: string,
    private loginUrl: string,
    private onDone: () => void,
    private options: { userAgent?: string; description?: string; partition?: string } = {},
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("cld-bili-login-modal");
    contentEl.createEl("h2", { text: this.heading });
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text: this.options.description || t("登录后点“完成”，播放器会重新加载，之后就可以在播放器右下角选清晰度。登录只保存在这台电脑的 Obsidian 里。"),
    });
    const webview = document.createElement("webview");
    webview.addClass("cld-bili-login-view");
    if (this.options.partition) webview.setAttribute("partition", this.options.partition);
    if (this.options.userAgent) webview.setAttribute("useragent", this.options.userAgent);
    webview.setAttribute("src", this.loginUrl);
    webview.setAttribute("allowpopups", "");
    contentEl.appendChild(webview);
    // Login pages are laid out for a wide desktop window: zoom out to fit so nothing is cut off.
    webview.addEventListener("dom-ready", () => {
      const zoom = Math.max(0.6, Math.min(1, webview.clientWidth / 1280, webview.clientHeight / 760));
      (webview as unknown as { setZoomFactor(factor: number): void }).setZoomFactor(zoom);
    });
    const actions = contentEl.createDiv({ cls: "cld-note-modal-actions" });
    const done = actions.createEl("button", { cls: "mod-cta", text: t("完成"), attr: { type: "button" } });
    done.addEventListener("click", () => this.close());
  }

  override onClose(): void {
    this.contentEl.empty();
    this.onDone();
  }
}

class VideoLinkModal extends Modal {
  constructor(
    app: App,
    private sourceName: string,
    private onSubmitLink: (link: string, title: string) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("添加视频") });
    contentEl.createEl("p", { text: `${t("保存到：{name}", { name: this.sourceName })} · ${t("可以直接粘贴 App 里复制的分享文字")}` });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const input = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("YouTube / B站 / 抖音 / 小红书 / 夸克网盘链接，或 BV 号"), autocomplete: "off", "aria-label": t("视频链接") },
    });
    // 夸克网盘 / 抖音 / 小红书 may not expose public metadata: name can be typed or read from share text / player.
    const quarkHint = form.createEl("p", { cls: "setting-item-description", text: t("夸克网盘：在网页版打开视频，复制地址栏的链接（pan.quark.cn/list#/video/…）。") });
    const titleInput = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("视频名称（可不填，会自动从分享文字或播放页读取）"), autocomplete: "off", "aria-label": t("视频名称") },
    });
    quarkHint.hide();
    titleInput.hide();
    input.addEventListener("input", () => {
      const platform = videoPlatform(extractVideoUrl(input.value));
      quarkHint.toggle(platform === "quark");
      titleInput.toggle(platform === "quark" || platform === "douyin" || platform === "xiaohongshu");
    });
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const create = actions.createEl("button", { cls: "mod-cta", text: t("添加"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const raw = input.value.trim();
      const link = extractVideoUrl(raw);
      const platform = videoPlatform(link);
      if (!platform) {
        new Notice(t("请粘贴 YouTube、B站、抖音、小红书或夸克网盘的视频链接。"));
        input.focus();
        return;
      }
      if (platform === "quark" && !quarkVideoId(link)) {
        new Notice(t("请在夸克网盘网页版打开视频后，复制地址栏里带 #/video/ 的链接。"), 6000);
        input.focus();
        return;
      }
      create.disabled = true;
      create.setText(t("获取中…"));
      try {
        const wantsTitle = platform === "quark" || platform === "douyin" || platform === "xiaohongshu";
        await this.onSubmitLink(raw, wantsTitle ? titleInput.value : "");
        this.close();
      } catch (error) {
        console.warn("[Content Library] Video link failed", error);
        new Notice(t("没能读取这个视频，请确认链接是公开视频，并检查网络。"), 6000);
        create.disabled = false;
        create.setText(t("添加"));
      }
    });
    window.setTimeout(() => input.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class MusicPlaylistModal extends Modal {
  constructor(
    app: App,
    private sourceName: string,
    private onSubmitUrl: (url: string, title: string) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("添加音乐") });
    contentEl.createEl("p", { text: `${t("保存到：{name}", { name: this.sourceName })} · ${t("粘贴分享链接即可")}` });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const input = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("网易云 / QQ 音乐 / YouTube 的单曲、歌单或专辑链接"), autocomplete: "off", "aria-label": t("音乐链接") },
    });
    const titleInput = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", placeholder: t("自定义名称（可选）"), autocomplete: "off", "aria-label": t("歌单名称") },
    });
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const create = actions.createEl("button", { cls: "mod-cta", text: t("添加"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const url = normalizeMusicLink(input.value);
      if (!isSupportedMusicUrl(url) && !isMusicShortLink(url)) {
        new Notice(t("请粘贴网易云、QQ 音乐或 YouTube 的分享链接。"));
        input.focus();
        return;
      }
      create.disabled = true;
      try {
        await this.onSubmitUrl(url, titleInput.value.trim());
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("添加失败：{message}", { message: error.message }) : t("添加失败，请重试。"));
        create.disabled = false;
      }
    });
    window.setTimeout(() => input.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  constructor(
    app: App,
    private heading: string,
    private message: string,
    private confirmLabel: string,
    private onConfirm: () => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: this.heading });
    contentEl.createEl("p", { text: this.message });
    const actions = contentEl.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const confirm = actions.createEl("button", { cls: "mod-warning", text: this.confirmLabel, attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      try {
        await this.onConfirm();
        this.close();
      } catch {
        confirm.disabled = false;
      }
    });
    window.setTimeout(() => cancel.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class ConfirmDeleteModal extends Modal {
  constructor(
    app: App,
    private itemTitle: string,
    private onConfirm: () => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("删除“{name}”？", { name: this.itemTitle }) });
    contentEl.createEl("p", { text: t("这条收藏的笔记会移到废纸篓，需要时可以从废纸篓恢复。") });
    const actions = contentEl.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const confirm = actions.createEl("button", { cls: "mod-warning", text: t("删除"), attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      try {
        await this.onConfirm();
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("删除失败：{message}", { message: error.message }) : t("删除失败，请重试。"));
        confirm.disabled = false;
      }
    });
    window.setTimeout(() => cancel.focus(), 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class MusicPlaylistNameModal extends Modal {
  constructor(
    app: App,
    private currentTitle: string,
    private onSubmitTitle: (title: string) => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("cld-note-modal");
    contentEl.createEl("h2", { text: t("编辑歌单名称") });
    const form = contentEl.createEl("form", { cls: "cld-note-modal-form" });
    const input = form.createEl("input", {
      cls: "cld-note-title-input",
      attr: { type: "text", value: this.currentTitle, autocomplete: "off", "aria-label": t("歌单名称") },
    });
    const actions = form.createDiv({ cls: "cld-note-modal-actions" });
    const cancel = actions.createEl("button", { text: t("取消"), attr: { type: "button" } });
    const save = actions.createEl("button", { cls: "mod-cta", text: t("保存"), attr: { type: "submit" } });
    cancel.addEventListener("click", () => this.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const title = input.value.trim();
      if (!title) {
        new Notice(t("名称不能为空。"));
        input.focus();
        return;
      }
      save.disabled = true;
      try {
        await this.onSubmitTitle(title);
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? t("保存失败：{message}", { message: error.message }) : t("保存失败，请重试。"));
        save.disabled = false;
      }
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

function storedAnnotationsFor(content: string, sourcePath: string): StoredAnnotation[] {
  const sources = SOURCE_LABELS.map((label) => `${label}[[${sourcePath}]]`);
  const annotations: StoredAnnotation[] = [];
  const headings = [...content.matchAll(/^##\s[^\n]*$/gm)];
  for (let index = 0; index < headings.length; index += 1) {
    const match = headings[index];
    if (match.index === undefined) continue;
    const start = match.index;
    const end = headings[index + 1]?.index ?? content.length;
    const block = content.slice(start, end);
    if (!sources.some((source) => block.includes(source))) continue;
    const lines = block.trimEnd().split(/\r?\n/);
    const heading = lines.shift() || t("## 批注");
    const sourceLine = lines.find((line) => SOURCE_LABELS.some((label) => line.startsWith(label))) || `${sourceLabel()}[[${sourcePath}]]`;
    const timeLine = lines.find((line) => TIME_LABELS.some((label) => line.startsWith(label))) || "";
    const quoteStart = lines.findIndex((line) => /^>\s?/.test(line));
    let quoteEnd = quoteStart;
    while (quoteStart >= 0 && quoteEnd < lines.length && /^>\s?/.test(lines[quoteEnd])) quoteEnd += 1;
    const quote = quoteStart >= 0 ? lines.slice(quoteStart, quoteEnd).map((line) => line.replace(/^>\s?/, "")).join("\n").trim() : "";
    const noteStart = quoteStart >= 0 ? quoteEnd : 0;
    const note = lines.slice(noteStart)
      .filter((line) => !/^\s*(?:(?:来源|时间)：|(?:Source|Time):\s)/.test(line))
      .join("\n")
      .trim();
    annotations.push({
      quote,
      note,
      heading,
      sourceLine,
      timeLine,
      start,
      end,
    });
  }
  return annotations;
}

function annotationBlock(annotation: StoredAnnotation, quote: string, note: string): string {
  const quotation = quote.trim() ? `\n\n> ${quote.trim().replace(/\n+/g, "\n> ")}` : "";
  const text = note.trim() ? `\n\n${note.trim()}` : "";
  return `${annotation.heading}\n\n${annotation.sourceLine}${annotation.timeLine ? `\n${annotation.timeLine}` : ""}${quotation}${text}\n\n`;
}

function normalizedTextOffsets(value: string): { text: string; offsets: number[] } {
  let text = "";
  const offsets: number[] = [];
  let previousWasWhitespace = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (/\s/.test(character)) {
      if (!previousWasWhitespace) {
        text += " ";
        offsets.push(index);
      }
      previousWasWhitespace = true;
    } else {
      text += character;
      offsets.push(index);
      previousWasWhitespace = false;
    }
  }
  const leading = text.match(/^\s+/)?.[0].length || 0;
  const trailing = text.match(/\s+$/)?.[0].length || 0;
  return {
    text: text.slice(leading, trailing ? -trailing : undefined),
    offsets: offsets.slice(leading, trailing ? -trailing : undefined),
  };
}

function indexedArticleText(article: HTMLElement): { text: string; positions: Array<{ node: Text; offset: number }> } {
  let text = "";
  const positions: Array<{ node: Text; offset: number }> = [];
  let previousWasWhitespace = false;
  const walker = article.ownerDocument.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    if (node.parentElement?.closest(".cld-annotation-highlight")) continue;
    for (let offset = 0; offset < node.data.length; offset += 1) {
      const character = node.data[offset];
      if (/\s/.test(character)) {
        if (!previousWasWhitespace) {
          text += " ";
          positions.push({ node, offset });
        }
        previousWasWhitespace = true;
      } else {
        text += character;
        positions.push({ node, offset });
        previousWasWhitespace = false;
      }
    }
  }
  const leading = text.match(/^\s+/)?.[0].length || 0;
  const trailing = text.match(/\s+$/)?.[0].length || 0;
  return {
    text: text.slice(leading, trailing ? -trailing : undefined),
    positions: positions.slice(leading, trailing ? -trailing : undefined),
  };
}

function annotationOriginalPath(content: string): string {
  const match = content.match(/(?:来源：|Source:\s*)\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/);
  return match?.[1]?.trim() || "";
}

function extractInspirationSentences(content: string, annotation: boolean): string[] {
  const body = content
    .replace(/^---\s*[\s\S]*?\n---\s*/m, "")
    .replace(/```[\s\S]*?```/g, "");
  const sentences: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed) || /^\|/.test(trimmed)) continue;
    if (annotation && /^>/.test(trimmed)) continue;
    if (/^(来源|时间|日期|原文链接|音频|播客音频|Source|Time|Date|Audio)\s*[：:]/.test(trimmed)) continue;
    const clean = trimmed
      .replace(/^\s*(?:[-*+] |\d+[.)]\s+)/, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/!\[\[[^\]]+\]\]/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, path: string, alias: string | undefined) => alias || path.split("/").pop() || path)
      .replace(/https?:\/\/\S+/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    const chunks = clean.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [];
    for (const chunk of chunks) {
      const sentence = chunk.trim();
      const length = [...sentence].length;
      if (length < 12 || length > 140 || !/[\p{L}\p{N}]/u.test(sentence) || seen.has(sentence)) continue;
      seen.add(sentence);
      sentences.push(sentence);
    }
  }
  return sentences;
}

function formatTime(value: number): string {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function formatDate(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function initials(value: string): string {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "♪";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0] ?? ""}${words[1][0] ?? ""}`.toUpperCase();
}

function formatCompactDuration(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "--m";
  const minutes = Math.round(value / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function formatUsage(minutes: number): string {
  if (minutes < 60) return t("{count} 分钟", { count: minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t("{hours}小时{minutes}分", { hours, minutes: rest }) : t("{hours}小时", { hours });
}

function greetingForHour(hour: number): string {
  if (hour < 6) return t("凌晨好");
  if (hour < 12) return t("早上好");
  if (hour < 14) return t("中午好");
  if (hour < 18) return t("下午好");
  return t("晚上好");
}

function webHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return t("网页链接"); }
}

function extractWebLinks(content: string): Array<{ label: string; url: string }> {
  const entries: Array<{ label: string; url: string }> = [];
  const seen = new Set<string>();
  const add = (label: string, rawUrl: string) => {
    const url = rawUrl.replace(/[)>\],，。；;]+$/, "");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    entries.push({ label: label.trim().replace(/[*_`]/g, "").slice(0, 100), url });
  };
  for (const match of content.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) add(match[1], match[2]);
  for (const match of content.matchAll(/https?:\/\/[^\s<]+/g)) add("", match[0]);
  return entries;
}
