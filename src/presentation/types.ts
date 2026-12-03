import { ItemView, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import type MarpInlinePreviewPlugin from '../main';
import { renderDeck, resolveThemeAndMd } from '../marp/themes';
import { SLIDE_H, SLIDE_W, createBaseIframe, paintFrame, parseSlideSize, type SlideSize } from '../util/frame';
import { PresentationSession } from './session';

export const MARP_PRESENTATION_VIEW_TYPE = 'marp-presentation-view';
export const MARP_PRESENTER_VIEW_TYPE = 'marp-presenter-view';

export const END_OF_DECK_HTML = '<div class="marp-inline-preview"><section><h1>End of Deck</h1></section></div>';

export interface PresentationTimerState {
  isRunning: boolean;
  elapsedSeconds: number;
  startedAt: number | null;
}

export interface SlideDeckData {
  slides: string[];
  css: string;
  comments: string[][];
  title?: string;
}

export function safePaintFrame(
  iframe: HTMLIFrameElement,
  html: string,
  css: string,
  isCancelled?: () => boolean,
): void {
  if (isCancelled?.()) return;
  if (!paintFrame(iframe, html, css)) {
    // Retry on the iframe's own window: the presentation may live in a popout,
    // and the main window's rAF is throttled to ~1Hz while that popout covers it.
    const win = iframe.ownerDocument?.defaultView || window;
    win.requestAnimationFrame(() => {
      if (isCancelled?.()) return;
      if (!paintFrame(iframe, html, css)) {
        setTimeout(() => {
          if (!isCancelled?.()) paintFrame(iframe, html, css);
        }, 60);
      }
    });
  }
}

export function syncSlideWrapperSize(
  wrapper: HTMLElement,
  iframe: HTMLIFrameElement,
  slideHtml: string,
): SlideSize {
  const size = parseSlideSize(slideHtml);
  wrapper.style.width = `${size.width}px`;
  wrapper.style.height = `${size.height}px`;
  iframe.style.width = `${size.width}px`;
  iframe.style.height = `${size.height}px`;
  return size;
}

export async function loadSlideDeck(plugin: MarpInlinePreviewPlugin, file: TFile): Promise<SlideDeckData> {
  const src = await plugin.app.vault.cachedRead(file);
  const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter;
  const md = await resolveThemeAndMd(plugin.themes, file, src, fm);
  return {
    ...renderDeck(plugin.app, plugin.engine, file, md),
    title: typeof fm?.title === 'string' ? fm.title : file.basename,
  };
}

/**
 * Shared base class for Audience Presentation View and Speaker Presenter View.
 * Centralizes state persistence, popout window helpers, listener tracking,
 * and race-safe deck/session lifecycle management.
 */
export abstract class MarpDeckView extends ItemView {
  public file: TFile | null = null;
  public session: PresentationSession | null = null;
  protected deck: SlideDeckData | null = null;
  protected unsubs: Array<() => void> = [];
  protected sessionUnsubs: Array<() => void> = [];
  protected isClosed = false;
  private reloadSeq = 0;

  constructor(leaf: WorkspaceLeaf, protected plugin: MarpInlinePreviewPlugin) {
    super(leaf);
    this.navigation = false;
  }

  getIcon(): string {
    return 'presentation';
  }

  getState(): Record<string, unknown> {
    return {
      filePath: this.file?.path,
      slideIndex: this.session?.currentSlide ?? 0,
    };
  }

  async setState(state: any, _result?: any): Promise<void> {
    if (!state?.filePath) return;
    const abstractFile = this.app.vault.getAbstractFileByPath(state.filePath);
    if (abstractFile instanceof TFile) {
      await this.loadFile(abstractFile, state.slideIndex ?? 0);
    }
  }

  public async loadFile(file: TFile, initialSlideIndex = 0): Promise<void> {
    this.file = file;
    await this.reloadDeck(initialSlideIndex);
  }

  public isPopout(): boolean {
    const doc = this.containerEl?.ownerDocument;
    return doc !== undefined && doc !== document;
  }

  public isViewInFocus(): boolean {
    return isViewInFocus(this);
  }

  protected get viewWindow(): Window {
    return (this.contentEl?.ownerDocument?.defaultView || window) as Window;
  }

  /** Add a listener and push its remover onto `unsubs` for cleanup. */
  protected listen(
    target: EventTarget,
    type: string,
    handler: EventListener,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler, options);
    this.unsubs.push(() => target.removeEventListener(type, handler, options));
  }

  protected registerVaultModify(): void {
    this.registerEvent(
      this.app.vault.on('modify', (modifiedFile) => {
        if (this.file && modifiedFile.path === this.file.path) {
          void this.reloadDeck();
        }
      }),
    );
  }

  protected abstract attachSessionListeners(session: PresentationSession): void;
  protected abstract onDeckLoaded(session: PresentationSession): void;

  protected async reloadDeck(initialSlideIndex?: number): Promise<void> {
    const file = this.file;
    if (!file || this.isClosed) return;
    const seq = ++this.reloadSeq;

    try {
      const deck = await loadSlideDeck(this.plugin, file);
      if (seq !== this.reloadSeq || this.isClosed || this.file?.path !== file.path) return;

      // Release old session if switching to a different file.
      if (this.session && this.session.filePath !== file.path) {
        this.detachSession();
      }

      if (!this.session) {
        const session = PresentationSession.getOrCreate(file.path, deck.slides.length);
        if (initialSlideIndex !== undefined && initialSlideIndex >= 0 && initialSlideIndex !== session.currentSlide) {
          session.goTo(initialSlideIndex);
        }
        this.session = session;
        this.attachSessionListeners(session);
      } else {
        this.session.setTotalSlides(deck.slides.length);
      }

      this.deck = deck;
      this.onDeckLoaded(this.session);
    } catch (err) {
      console.error(`[${this.getViewType()}] failed to reload deck`, err);
    }
  }

  protected detachSession(): void {
    for (const unsub of this.sessionUnsubs.splice(0)) unsub();
    this.session?.release();
    this.session = null;
  }

  protected releaseBaseResources(): void {
    this.isClosed = true;
    this.reloadSeq++;
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.detachSession();
  }
}

export function handleBasePresentationKey(e: KeyboardEvent, session: PresentationSession | null): boolean {
  switch (e.key) {
    case 'ArrowRight':
    case 'PageDown':
    case ' ':
    case 'Enter':
      e.preventDefault();
      session?.next();
      return true;
    case 'ArrowLeft':
    case 'PageUp':
    case 'Backspace':
      e.preventDefault();
      session?.prev();
      return true;
    case 'Home':
      e.preventDefault();
      session?.first();
      return true;
    case 'End':
      e.preventDefault();
      session?.last();
      return true;
    case 'b':
    case '.':
      e.preventDefault();
      session?.toggleBlackout();
      return true;
    case 'w':
      e.preventDefault();
      session?.toggleWhiteout();
      return true;
    default:
      return false;
  }
}

/**
 * Interactive iframes (presentation view) receive pointer events so links and
 * videos in the slide work, and get `allow-scripts` because nested embeds
 * (e.g. YouTube iframes) inherit the sandbox and need scripts to play.
 */
export function createSlideIframe(interactive = false, doc: Document = document): HTMLIFrameElement {
  const iframe = createBaseIframe(doc);
  iframe.style.cssText =
    `width:${SLIDE_W}px;height:${SLIDE_H}px;border:0;display:block;background:transparent;` +
    (interactive ? '' : 'pointer-events:none;');
  return iframe;
}

export function createIconButton(
  parent: HTMLElement,
  cls: string,
  icon: string,
  title: string,
  onClick: (e: MouseEvent) => void,
): HTMLButtonElement {
  const btn = parent.createEl('button', { cls, attr: { title } });
  setIcon(btn, icon);
  btn.onclick = onClick;
  return btn;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function formatTime(sec: number): string {
  return `${pad2(Math.floor(sec / 3600))}:${pad2(Math.floor((sec % 3600) / 60))}:${pad2(sec % 60)}`;
}

export function formatClockTime(d = new Date()): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * Check if an element is an editable input, textarea, contenteditable, or CodeMirror editor.
 */
export function isEditableElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"], .cm-content, .cm-editor, .markdown-source-view')) {
      return true;
    }
  }
  return false;
}

/**
 * Determine if a presentation or presenter view tab/window is currently in focus.
 */
export function isViewInFocus(view: {
  app: any;
  leaf: any;
  containerEl: HTMLElement;
  contentEl?: HTMLElement;
  isPopout?: () => boolean;
}): boolean {
  const doc = view.containerEl?.ownerDocument || document;

  // 1. Check window focus
  if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) {
    return false;
  }

  // 2. If the active element in the document is editable, do not capture
  if (isEditableElement(doc.activeElement)) {
    return false;
  }

  // 3. If focus is directly on or inside this view's container, it is in focus
  if (view.containerEl && doc.activeElement && view.containerEl.contains(doc.activeElement)) {
    return true;
  }

  const activeLeaf = (view.app?.workspace as any)?.activeLeaf ?? (view.app?.workspace as any)?.getActiveLeaf?.();

  // 4. Popout window scenario
  const isPopout = typeof view.isPopout === 'function' ? view.isPopout() : doc !== document;
  if (isPopout) {
    if (view.containerEl && view.containerEl.offsetParent === null && !view.containerEl.classList?.contains('mod-active')) {
      return false;
    }
    if (activeLeaf && view.leaf && activeLeaf !== view.leaf) {
      return false;
    }
    return true;
  }

  // 5. Main window / tab scenario:
  if (activeLeaf && view.leaf) {
    return activeLeaf === view.leaf;
  }

  // Fallback: check mod-active CSS class on the leaf container
  const leafEl =
    view.containerEl?.closest?.('.workspace-leaf') ||
    (view.leaf?.containerEl?.classList?.contains('workspace-leaf') ? view.leaf.containerEl : null);
  if (leafEl) {
    return Boolean(leafEl.classList?.contains('mod-active'));
  }

  // No activeLeaf and no leaf container (e.g. minimal unit-test DOM)
  return !activeLeaf;
}
