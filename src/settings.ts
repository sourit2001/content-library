import {
  App,
  ButtonComponent,
  PluginSettingTab,
  Setting,
  SliderComponent,
  TFolder,
} from "obsidian";
import type ContentLibraryDashboardPlugin from "./main";
import { setLanguage, t, type LanguagePreference } from "./i18n";
import { renderSupportPanel } from "./support";
import { packDescription, packName } from "./packs";
import { PRO_CHECKOUT_URL, PRO_PORTAL_URL, ProError, checkProLicense, deactivateProDevice, proEnabled } from "./pro";
import {
  SOURCE_KIND_LABELS,
  SOURCE_GROUP_LABELS,
  THEME_LABELS,
  type ContentSource,
} from "./types";

export class ContentLibrarySettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: ContentLibraryDashboardPlugin) {
    super(app, plugin);
  }

  /** Content Library Pro: license key, its status, and links to subscribe or manage the subscription. */
  private renderProSection(containerEl: HTMLElement): void {
    new Setting(containerEl).setName("Pro").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: t("Pro 和免费版功能相同，区别是 AI 由我们提供，不用自己申请和配置 API Key。在 AI 对话里选择“Pro”即可使用。使用 Pro 时，对话内容会经由我们的服务器发给 DeepSeek 处理，服务器不保存内容。"),
    });
    const keySetting = new Setting(containerEl).setName("License Key");
    const describe = (text: string) => keySetting.setDesc(text);
    const explain = (error: unknown): string => {
      const code = error instanceof ProError ? error.code : "";
      if (code === "invalid_key" || code === "missing_key") return t("License Key 无效，请检查是否复制完整。");
      if (code === "inactive") return t("这个 Pro 订阅已经到期或取消。");
      if (code === "device_limit") return t("这个 License 已经在最多数量的设备上激活。请先在其他设备的设置里移除它。");
      return t("暂时无法连接 Pro 服务，请稍后再试。");
    };
    const verify = async () => {
      const key = this.plugin.settings.proLicenseKey;
      if (!key) {
        describe(t("订阅后会得到一个 License Key，粘贴到这里。"));
        return;
      }
      describe(t("正在验证…"));
      try {
        const info = await checkProLicense(key);
        describe(t("已激活 · 设备 {devices}/{max} · 本月已用 {used}/{limit} 次", {
          devices: info.devices, max: info.maxDevices, used: info.requests, limit: info.requestLimit,
        }));
      } catch (error) {
        describe(explain(error));
      }
    };
    keySetting
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("CLP-XXXXX-XXXXX-XXXXX-XXXXX")
          .setValue(this.plugin.settings.proLicenseKey)
          .onChange(async (value) => {
            this.plugin.settings.proLicenseKey = value.trim();
            await this.plugin.saveSettings(false);
          });
      })
      .addButton((button) => button.setButtonText(t("验证")).onClick(() => void verify()))
      .addButton((button) => button.setButtonText(t("从这台设备移除")).onClick(async () => {
        const key = this.plugin.settings.proLicenseKey;
        if (!key) return;
        await deactivateProDevice(key);
        this.plugin.settings.proLicenseKey = "";
        if (this.plugin.settings.aiProvider === "pro") this.plugin.settings.aiProvider = "claude";
        await this.plugin.saveSettings();
        this.display();
      }));
    void verify();
    if (PRO_CHECKOUT_URL || PRO_PORTAL_URL) {
      const links = new Setting(containerEl).setName(t("订阅"));
      if (PRO_CHECKOUT_URL) links.addButton((button) => button.setCta().setButtonText(t("订阅 Pro")).onClick(() => window.open(PRO_CHECKOUT_URL, "_blank")));
      if (PRO_PORTAL_URL) links.addButton((button) => button.setButtonText(t("管理订阅")).onClick(() => window.open(PRO_PORTAL_URL, "_blank")));
    }
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("cld-settings");
    new Setting(containerEl).setName(t("内容图书馆")).setHeading();
    renderSupportPanel(containerEl);
    containerEl.createEl("p", {
      text: t("不需要预先创建固定文件夹。选择 Vault 里已有的文件夹即可；显示名称可以和实际路径不同。"),
    });

    new Setting(containerEl)
      .setName("语言 / Language")
      .setDesc(t("界面语言。“自动”会跟随 Obsidian 的语言设置。"))
      .addDropdown((dropdown) => {
        dropdown.addOption("auto", t("自动（跟随 Obsidian）"));
        dropdown.addOption("zh", "简体中文");
        dropdown.addOption("en", "English");
        dropdown.setValue(this.plugin.settings.language);
        dropdown.onChange(async (value) => {
          this.plugin.settings.language = value as LanguagePreference;
          setLanguage(this.plugin.settings.language);
          await this.plugin.saveSettings();
          this.display();
        });
      });

    new Setting(containerEl).setName(t("外观")).setHeading();

    new Setting(containerEl)
      .setName(t("标题"))
      .addText((text) => text
        .setValue(t(this.plugin.settings.dashboardTitle))
        .onChange(async (value) => {
          this.plugin.settings.dashboardTitle = value.trim() || t("内容图书馆");
          await this.plugin.saveSettings();
        }));

    const activePack = this.plugin.packs.active();
    new Setting(containerEl)
      .setName(t("素材包"))
      .setDesc(activePack
        ? t("正在使用「{name}」。素材包会替换配色、桌面背景和横幅。", { name: packName(activePack) })
        : t("一键更换配色、桌面背景和横幅。素材从 GitHub 下载并保存在插件目录中。"))
      .addButton((button) => button
        .setButtonText(t("浏览素材包"))
        .setCta()
        .onClick(() => this.plugin.openPackStore()));

    for (const pack of this.plugin.packs.installed()) {
      const isActive = pack.id === this.plugin.settings.activePackId;
      new Setting(containerEl)
        .setClass("cld-installed-pack")
        .setName(packName(pack))
        .setDesc(`${packDescription(pack)}${pack.author ? ` · ${pack.author}` : ""}`)
        .addButton((button) => button
          .setButtonText(isActive ? t("使用中") : t("使用"))
          .setDisabled(isActive)
          .onClick(async () => {
            await this.plugin.packs.apply(pack.id);
            this.display();
          }))
        .addExtraButton((button) => button
          .setIcon("trash-2")
          .setTooltip(t("删除素材包"))
          .onClick(async () => {
            await this.plugin.packs.uninstall(pack.id);
            this.display();
          }));
    }

    new Setting(containerEl)
      .setName(t("内置颜色"))
      .setDesc(activePack ? t("选择内置颜色会停用当前素材包。") : "")
      .addDropdown((dropdown) => {
        for (const [value, label] of Object.entries(THEME_LABELS)) dropdown.addOption(value, t(label));
        dropdown.setValue(this.plugin.settings.theme).onChange(async (value) => {
          if (!(await this.plugin.packs.useBuiltin(value as keyof typeof THEME_LABELS))) this.plugin.openPackStore();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName(t("明暗模式"))
      .setDesc(t("选择跟随系统，或固定使用白天 / 夜间模式。"))
      .addDropdown((dropdown) => {
        dropdown.addOption("system", t("跟随系统"));
        dropdown.addOption("light", t("白天模式"));
        dropdown.addOption("dark", t("夜间模式"));
        dropdown.setValue(this.plugin.settings.themeMode).onChange(async (value) => {
          this.plugin.settings.themeMode = value as "system" | "light" | "dark";
          await this.plugin.saveSettings();
        });
      });

    let glassSave = 0;
    const setGlass = (value: number) => {
      this.plugin.settings.glassTransparency = value;
      this.plugin.updateGlass();
      window.clearTimeout(glassSave);
      glassSave = window.setTimeout(() => void this.plugin.saveSettings(false), 300);
    };
    let glassSlider: SliderComponent | null = null;
    new Setting(containerEl)
      .setName(t("玻璃透明度"))
      .setDesc(t("数值越大，卡片和侧栏越透明，背景图越清晰。0 是主题原本的效果；调得太高时，文字可能不易看清。"))
      .addSlider((slider) => {
        glassSlider = slider;
        slider
          .setLimits(0, 100, 5)
          .setInstant(true)
          .setDynamicTooltip()
          .setValue(this.plugin.settings.glassTransparency)
          .onChange(setGlass);
      })
      .addExtraButton((button) => button
        .setIcon("rotate-ccw")
        .setTooltip(t("恢复默认"))
        .onClick(() => {
          glassSlider?.setValue(0);
          setGlass(0);
        }));

    new Setting(containerEl)
      .setName(t("批注高亮颜色"))
      .setDesc(t("文章内已保存摘录的高亮颜色。"))
      .addDropdown((dropdown) => {
        dropdown.addOption("yellow", t("亮黄色"));
        dropdown.addOption("orange", t("橙色"));
        dropdown.addOption("blue", t("蓝色"));
        dropdown.addOption("pink", t("粉色"));
        dropdown.setValue(this.plugin.settings.annotationHighlight).onChange(async (value) => {
          this.plugin.settings.annotationHighlight = value as "yellow" | "orange" | "blue" | "pink";
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t("横幅图片"))
      .setDesc(t("可填写 Vault 内图片路径或网络图片地址，也可以直接导入。素材包自带横幅时优先使用素材包横幅；没有图片时使用内置玻璃占位图。"))
      .addText((text) => text
        .setPlaceholder("Card Dashboard Assets/banner.jpg")
        .setValue(this.plugin.settings.bannerPath)
        .onChange(async (value) => {
          this.plugin.settings.bannerPath = value.trim();
          await this.plugin.saveSettings();
        }))
      .addButton((button) => button.setButtonText(t("导入图片")).onClick(() => {
        chooseImage(async (file) => {
          try {
            this.plugin.settings.bannerPath = await this.plugin.importImage(file, "Banners");
            await this.plugin.saveSettings();
            this.display();
          } catch (error) {
            console.error("[Content Library] Banner import failed", error);
          }
        });
      }));

    new Setting(containerEl)
      .setName(t("批注保存位置"))
      .setDesc(t("阅读批注和音频笔记会保存到这里；文件夹会在第一次保存时创建，也可以改成你自己的路径。"))
      .addText((text) => text
        .setValue(this.plugin.settings.annotationFolder)
        .onChange(async (value) => {
          this.plugin.settings.annotationFolder = value.trim() || "Dashboard Notes";
          await this.plugin.saveSettings(false);
        }));

    if (proEnabled()) this.renderProSection(containerEl);

    new Setting(containerEl).setName(t("AI 对话")).setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: t("右侧边栏的 AI 对话。Claude、Codex、Grok 调用你电脑上已登录的官方命令行工具，用的是它们自己的账号和额度，插件不会读取或保存你的登录信息。DeepSeek 需要填自己的 API Key。"),
    });
    new Setting(containerEl)
      .setName(t("对话保存位置"))
      .setDesc(t("每段对话会保存成一篇 Markdown 笔记。"))
      .addText((text) => text
        .setValue(this.plugin.settings.aiChatFolder)
        .onChange(async (value) => {
          this.plugin.settings.aiChatFolder = value.trim() || "AI 对话";
          await this.plugin.saveSettings(false);
        }));
    new Setting(containerEl)
      .setName(t("代理地址（可选）"))
      .setDesc(t("Claude Code 不会自动走 VPN。留空时插件会自动读取系统代理；连不上（比如报 403）时，填你 VPN 软件里显示的本地代理地址（格式是 http://127.0.0.1:端口号）。"))
      .addText((text) => text
        .setPlaceholder(t("自动"))
        .setValue(this.plugin.settings.aiProxy)
        .onChange(async (value) => {
          this.plugin.settings.aiProxy = value.trim();
          await this.plugin.saveSettings(false);
        }));
    for (const [id, label] of [["claude", "Claude Code"], ["codex", "Codex CLI"], ["grok", "Grok CLI"]] as const) {
      new Setting(containerEl)
        .setName(t("{name} 路径（可选）", { name: label }))
        .setDesc(t("一般会自动找到。检测不到时填完整路径，比如在终端运行 which {cli} 得到的结果。", { cli: id }))
        .addText((text) => text
          .setPlaceholder(id === "claude" ? "~/.local/bin/claude" : `/opt/homebrew/bin/${id}`)
          .setValue(this.plugin.settings.aiCliPaths[id] ?? "")
          .onChange(async (value) => {
            this.plugin.settings.aiCliPaths[id] = value.trim().replace(/^~(?=\/)/, (globalThis as unknown as { process?: { env: { HOME?: string } } }).process?.env.HOME ?? "~");
            await this.plugin.saveSettings(false);
          }));
      new Setting(containerEl)
        .setName(t("{name} 模型（可选）", { name: label }))
        .setDesc(t("留空就用 {cli} 自己的默认模型。如果报错说账号不支持某个模型，在这里填一个你的套餐能用的。", { cli: id }))
        .addText((text) => text
          .setPlaceholder(t("默认"))
          .setValue(this.plugin.settings.aiCliModels[id] ?? "")
          .onChange(async (value) => {
            this.plugin.settings.aiCliModels[id] = value.trim();
            await this.plugin.saveSettings(false);
          }));
    }
    new Setting(containerEl)
      .setName("DeepSeek API Key")
      .setDesc(t("在 platform.deepseek.com 创建。Key 只保存在这个库的插件设置里。"))
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("sk-...")
          .setValue(this.plugin.settings.deepseekApiKey)
          .onChange(async (value) => {
            this.plugin.settings.deepseekApiKey = value.trim();
            await this.plugin.saveSettings(false);
          });
      });
    new Setting(containerEl)
      .setName(t("DeepSeek 模型"))
      .addDropdown((dropdown) => {
        dropdown.addOption("deepseek-chat", t("deepseek-chat（日常对话）"));
        dropdown.addOption("deepseek-reasoner", t("deepseek-reasoner（深度思考）"));
        dropdown.setValue(this.plugin.settings.deepseekModel);
        dropdown.onChange(async (value) => {
          this.plugin.settings.deepseekModel = value;
          await this.plugin.saveSettings(false);
        });
      });

    const sourceHeader = containerEl.createDiv({ cls: "cld-settings-heading" });
    new Setting(sourceHeader).setName(t("我的文件夹")).setHeading();
    new ButtonComponent(sourceHeader)
      .setButtonText(t("添加文件夹"))
      .setIcon("folder-plus")
      .onClick(async () => {
        this.plugin.settings.sources.push({
          id: `source-${Date.now()}`,
          name: t("新文件夹"),
          folder: "",
          kind: "generic",
          group: "ideas",
          icon: "folder",
          coverPath: "",
          enabled: true,
        });
        await this.plugin.saveSettings(false);
        this.display();
      });

    sourceHeader.createEl("p", {
      cls: "setting-item-description",
      text: t("这里只管理你选择的文件夹，不再自动添加默认栏目。"),
    });

    for (const source of this.plugin.settings.sources) this.renderSource(containerEl, source);

    if (!this.plugin.settings.sources.length) {
      containerEl.createDiv({
        cls: "cld-settings-empty",
        text: t("还没有文件夹。点击上面的“添加文件夹”开始。"),
      });
    }
  }

  private renderSource(container: HTMLElement, source: ContentSource): void {
    const stats = this.plugin.indexer.sourceStats(source.folder);
    const detectedLabel = stats.playlists > 0
      ? t("{count} 个歌单", { count: stats.playlists }) + (stats.notes > stats.playlists ? ` · ${t("{count} 篇笔记", { count: stats.notes - stats.playlists })}` : "")
      : stats.audio > 0
      ? t("{count} 个音频", { count: stats.audio }) + (stats.notes ? ` · ${t("{count} 篇笔记", { count: stats.notes })}` : "")
      : `${t("{count} 篇笔记", { count: stats.notes })} · ${t(SOURCE_KIND_LABELS[source.kind])}`;
    const card = container.createDiv({ cls: "cld-source-setting" });
    const title = card.createDiv({ cls: "cld-source-setting-title" });
    const copy = title.createDiv({ cls: "cld-source-setting-copy" });
    copy.createEl("strong", { text: source.name || t("未命名文件夹") });
    copy.createEl("small", {
      text: source.folder ? `${source.folder} · ${detectedLabel}` : t("请选择一个文件夹"),
    });
    const controls = title.createDiv({ cls: "cld-source-setting-controls" });
    const visible = controls.createEl("input", {
      attr: { type: "checkbox", "aria-label": t("显示在 Dashboard") },
    });
    visible.checked = source.enabled;
    visible.addEventListener("change", async () => {
      source.enabled = visible.checked;
      await this.plugin.saveSettings();
    });
    const body = card.createDiv({ cls: "cld-source-setting-body" });
    body.hidden = true;
    new ButtonComponent(controls).setButtonText(t("编辑")).onClick(() => {
      body.hidden = !body.hidden;
    });
    new ButtonComponent(controls).setIcon("trash-2").setTooltip(t("删除")).onClick(async () => {
      this.plugin.settings.sources = this.plugin.settings.sources.filter((entry) => entry.id !== source.id);
      await this.plugin.saveSettings(false);
      this.display();
    });

    new Setting(body).setName(t("显示名称")).setDesc(t("这是 Dashboard 上显示的名称，不会修改 Vault 中的实际文件夹名称。")).addText((text) => text
      .setValue(source.name)
      .onChange(async (value) => {
        source.name = value.trim() || t("文件夹");
        await this.plugin.saveSettings();
      }));
    new Setting(body).setName(t("所属分类")).addDropdown((dropdown) => {
      for (const [value, label] of Object.entries(SOURCE_GROUP_LABELS)) dropdown.addOption(value, t(label));
      dropdown.setValue(source.group).onChange(async (value) => {
        source.group = value as keyof typeof SOURCE_GROUP_LABELS;
        if (source.group === "music") {
          // Music is collected by pasting links, so no folder needs to be picked by hand.
          source.kind = "music";
          if (!source.icon || source.icon === "folder") source.icon = "music-2";
          if (!source.folder) source.folder = this.plugin.defaultMusicFolder(source.id);
          if (!source.name || source.name === "新文件夹" || source.name === "New folder") source.name = t("音乐收藏");
        } else if (source.group === "videos") {
          // Videos are also collected by pasting links into the dashboard.
          source.kind = "video";
          if (!source.icon || source.icon === "folder") source.icon = "clapperboard";
          if (!source.folder) source.folder = this.plugin.defaultVideoFolder(source.id);
          if (!source.name || source.name === "新文件夹" || source.name === "New folder") source.name = t("视频收藏");
        } else if (source.kind === "music" || source.kind === "video") {
          source.kind = this.plugin.indexer.inferSourceKind(source.folder, "generic");
          if (source.icon === "music-2" || source.icon === "clapperboard") source.icon = "folder";
        }
        await this.plugin.saveSettings(false);
        this.display();
      });
    });
    const isMusicSource = source.kind === "music" || source.group === "music";
    const isVideoSource = source.kind === "video" || source.group === "videos";
    new Setting(body).setName(isMusicSource || isVideoSource ? t("保存位置（可选）") : t("选择文件夹")).setDesc(isMusicSource
      ? t("音乐收藏只需在 Dashboard 里粘贴歌单或歌曲链接，不用选文件夹。链接会自动保存到这里，想换位置再改。")
      : isVideoSource
      ? t("视频收藏只需在 Dashboard 里粘贴视频链接，每个视频会在这里生成一篇笔记，想换位置再改。")
      : t("选择 Vault 中已有的任意文件夹；插件不会移动或复制其中的笔记。")).addDropdown((dropdown) => {
      const folders = this.app.vault.getAllLoadedFiles()
        .filter((file): file is TFolder => file instanceof TFolder && Boolean(file.path))
        .sort((a, b) => a.path.localeCompare(b.path));
      if (source.folder && !folders.some((folder) => folder.path === source.folder)) dropdown.addOption(source.folder, source.folder);
      dropdown.addOption("", t("请选择"));
      for (const folder of folders) dropdown.addOption(folder.path, folder.path);
      dropdown.setValue(source.folder).onChange(async (value) => {
        source.folder = value || (isMusicSource ? this.plugin.defaultMusicFolder(source.id) : isVideoSource ? this.plugin.defaultVideoFolder(source.id) : "");
        source.kind = isMusicSource ? "music" : isVideoSource ? "video" : this.plugin.indexer.inferSourceKind(value, source.kind);
        source.icon = source.kind === "podcast" ? "headphones" : source.kind === "podlink" ? "podcast" : source.kind === "music" ? "music-2" : source.kind === "video" ? "clapperboard" : "folder";
        if ((!source.name || source.name === "新文件夹" || source.name === "New folder") && value) {
          source.name = value.split("/").pop() || t("文件夹");
        }
        await this.plugin.saveSettings(false);
        this.display();
      });
    });
    body.createEl("p", {
      cls: "setting-item-description",
      text: isVideoSource
        ? t("打开 Dashboard 的这个栏目，点“添加视频”粘贴 YouTube 或 B站链接即可。")
        : isMusicSource && stats.playlists === 0
        ? t("还没有链接。打开 Dashboard 的这个栏目，粘贴网易云、QQ 音乐歌单或 YouTube 链接即可。")
        : stats.playlists > 0
        ? t("已识别为音乐歌单文件夹。Markdown 文件的 playlist_url 会同步网易云、QQ 音乐歌单或 YouTube 视频。")
        : stats.audio > 0
        ? t("已自动识别为音频播放列表。")
        : t("已自动识别为笔记文件夹。"),
    });
  }

}

function chooseImage(callback: (file: File) => void | Promise<void>): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp,image/gif";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) void callback(file);
  }, { once: true });
  input.click();
}
