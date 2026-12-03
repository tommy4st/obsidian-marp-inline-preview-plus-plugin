import { Plugin, MarkdownView, TAbstractFile, TFile, Platform } from 'obsidian';
import { MarpEngine, type EngineOptions } from './marp/engine';
import { ThemeResolver } from './marp/themes';
import { isMarpFile } from './marp/frontmatter';
import { buildReadingPostProcessor, cleanupAllReadingViews } from './reading/postProcessor';
import { buildEditorExtension, refreshSlides } from './editor/extension';
import type { EditorView } from '@codemirror/view';
import { DEFAULT_SETTINGS, MarpSettingTab, MarpSettings, editPreviewWidth } from './settings';
import { openPdfExportModal } from './export/service';
import { MARP_PRESENTATION_VIEW_TYPE, MARP_PRESENTER_VIEW_TYPE } from './presentation/types';
import { MarpPresentationView } from './presentation/presentationView';
import { MarpPresenterView } from './presentation/presenterView';
import { startPresentation, openPresenterView } from './presentation/service';
import { HeaderActionManager, addMarpMenuItems } from './presentation/headerAction';

export default class MarpInlinePreviewPlugin extends Plugin {
  settings: MarpSettings = { ...DEFAULT_SETTINGS };
  engine!: MarpEngine;
  themes!: ThemeResolver;
  headerActions!: HeaderActionManager;

  private marpCheckCallback(
    action: (file: TFile) => void,
    predicate?: () => boolean,
  ): (checking: boolean) => boolean {
    return (checking: boolean) => {
      if (predicate && !predicate()) return false;
      const file = this.app.workspace.getActiveFile();
      if (!isMarpFile(this.app, file)) return false;
      if (!checking && file) action(file);
      return true;
    };
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    this.engine = new MarpEngine(this.engineOptions());
    this.themes = new ThemeResolver(this.app, this.engine);
    this.headerActions = new HeaderActionManager(this.app, this);

    this.registerMarkdownPostProcessor(
      buildReadingPostProcessor({
        app: this.app,
        engine: this.engine,
        themes: this.themes,
        enabled: () => this.settings.readingPreview,
      }),
    );

    this.registerEditorExtension(
      buildEditorExtension({
        app: this.app,
        engine: this.engine,
        themes: this.themes,
        enabled: () => this.settings.editPreview,
        previewPosition: () => this.settings.editPreviewPosition,
        previewWidth: () => editPreviewWidth(this.settings),
      }),
    );

    this.registerEvent(
      this.app.metadataCache.on('changed', (file) => {
        this.refreshActiveEditors(file);
        this.headerActions.updateForFile(file);
      }),
    );

    this.registerView(MARP_PRESENTATION_VIEW_TYPE, (leaf) => new MarpPresentationView(leaf, this));
    this.registerView(MARP_PRESENTER_VIEW_TYPE, (leaf) => new MarpPresenterView(leaf, this));

    this.addSettingTab(new MarpSettingTab(this.app, this));

    this.addCommand({
      id: 'marp-inline-preview-refresh',
      name: 'Refresh Marp previews',
      callback: () => this.refreshAll(),
    });

    this.addCommand({
      id: 'marp-start-presentation',
      name: 'Start presentation',
      checkCallback: this.marpCheckCallback((file) => void startPresentation(this.app, this, file)),
    });

    this.addCommand({
      id: 'marp-open-presenter-view',
      name: 'Open presenter view',
      checkCallback: this.marpCheckCallback((file) => void openPresenterView(this.app, this, file)),
    });

    this.addCommand({
      id: 'marp-export-pdf',
      name: 'Export slide deck to PDF...',
      checkCallback: this.marpCheckCallback(
        (file) => openPdfExportModal(this, file),
        () => Platform.isDesktop,
      ),
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFile && isMarpFile(this.app, file)) addMarpMenuItems(menu, this, file);
      }),
    );

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, view) => {
        const file = view.file;
        if (file && isMarpFile(this.app, file)) addMarpMenuItems(menu, this, file);
      }),
    );

    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => this.headerActions.updateLeaf(leaf)));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.headerActions.updateAll()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.headerActions.updateAll()));

    this.app.workspace.onLayoutReady(() => {
      this.headerActions.updateAll();
      // Registered after layout-ready: Obsidian fires 'create' for every file at startup.
      // `.marprc*` dotfiles get no vault events; ThemeResolver re-checks their mtime instead.
      const onThemeFile = (file: TAbstractFile, oldPath = '') => {
        if (file.path.toLowerCase().endsWith('.css') || oldPath.toLowerCase().endsWith('.css')) this.refreshAll();
      };
      this.registerEvent(this.app.vault.on('modify', onThemeFile));
      this.registerEvent(this.app.vault.on('create', onThemeFile));
      this.registerEvent(this.app.vault.on('delete', onThemeFile));
      this.registerEvent(this.app.vault.on('rename', onThemeFile));
    });
  }

  onunload(): void {
    this.headerActions?.destroy();
    cleanupAllReadingViews();
  }

  async loadSettings(): Promise<void> {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);
    if (loaded && typeof loaded.limitEditPreviewWidth === 'boolean' && !loaded.editPreviewMaxWidth) {
      this.settings.editPreviewMaxWidth = loaded.limitEditPreviewWidth ? 'editor' : 'full';
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private engineOptions(): EngineOptions {
    return { math: this.settings.math === 'off' ? false : 'katex', html: this.settings.allowHtml };
  }

  rebuildEngine(): void {
    this.engine.rebuild(this.engineOptions());
    this.refreshAll();
  }

  /** Drop theme caches and re-render every open preview. */
  refreshAll(): void {
    this.themes.invalidate();
    this.refreshActiveEditors();
    this.refreshActiveReadingViews();
  }

  /** Ask open editors (all, or only those showing `file`) to recompute slide widgets. */
  refreshActiveEditors(file?: TFile): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (v instanceof MarkdownView && (!file || v.file?.path === file.path)) {
        // @ts-expect-error — `editor.cm` is not public API but is the standard escape hatch
        (v.editor?.cm as EditorView | undefined)?.dispatch({ effects: refreshSlides.of(null) });
      }
    });
  }

  /** Force Obsidian to re-render open preview leaves, so our post-processor runs again. */
  refreshActiveReadingViews(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (v instanceof MarkdownView && v.getMode() === 'preview') {
        v.previewMode?.rerender?.(true);
      }
    });
  }
}
