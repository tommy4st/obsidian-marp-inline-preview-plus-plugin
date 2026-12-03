import { Platform, WorkspaceLeaf } from 'obsidian';
import type MarpInlinePreviewPlugin from '../main';
import { SLIDE_H, SLIDE_W, type SlideSize } from '../util/frame';
import { PresentationSession } from './session';
import {
  END_OF_DECK_HTML,
  MARP_PRESENTATION_VIEW_TYPE,
  MarpDeckView,
  createIconButton,
  createSlideIframe,
  handleBasePresentationKey,
  isEditableElement,
  safePaintFrame,
  syncSlideWrapperSize,
} from './types';
import { hasMultipleScreens, observeScreenChanges, openPresenterView } from './service';
import { LaserPointerOverlay } from './laserPointer';

const HUD_AUTOHIDE_MS = 2500;
/** Elements that must never trigger slide navigation clicks/swipes. */
const CONTROL_SELECTOR = '.marp-presentation-hud, .marp-laser-canvas';
const SAFE_EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|obsidian:)/i;
const ANY_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function isOverPresentationControl(target: EventTarget | null): boolean {
  return !!(target as HTMLElement | null)?.closest?.(CONTROL_SELECTOR);
}

/** Toggle the Capacitor status bar so fullscreen is truly edge-to-edge on mobile. */
async function setMobileStatusBar(visible: boolean): Promise<void> {
  try {
    const bar = (globalThis as any).Capacitor?.Plugins?.StatusBar;
    if (!bar) return;
    await (visible ? bar.show() : bar.hide());
    await bar.setOverlaysWebView?.({ overlay: !visible });
  } catch (err) {
    console.debug(`[marp-presentation] setMobileStatusBar(${visible}) error:`, err);
  }
}

export class MarpPresentationView extends MarpDeckView {
  private slideWrapperEl!: HTMLElement;
  private iframe!: HTMLIFrameElement;
  private blankOverlayEl!: HTMLElement;
  private hudEl!: HTMLElement;
  private hudCounterEl!: HTMLElement;
  private presenterBtn: HTMLElement | null = null;
  private hudHideTimeout?: ReturnType<typeof setTimeout>;
  private presenterCheckAt = 0;
  private laser: LaserPointerOverlay | null = null;
  private laserBtn: HTMLElement | null = null;
  private isExiting = false;
  private slideSize: SlideSize = { width: SLIDE_W, height: SLIDE_H };
  /** True when a click ends a drag (moved > 5px since mousedown) — not a tap. */
  private dragGuard: ((e: MouseEvent) => boolean) | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: MarpInlinePreviewPlugin) {
    super(leaf, plugin);
  }

  getViewType(): string {
    return MARP_PRESENTATION_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file ? `Presentation: ${this.file.basename}` : 'Marp Presentation';
  }

  async onOpen(): Promise<void> {
    this.isClosed = false;
    this.isExiting = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('marp-presentation-view');
    contentEl.tabIndex = 0;

    const stageEl = contentEl.createDiv({ cls: 'marp-presentation-stage' });
    this.slideWrapperEl = stageEl.createDiv({ cls: 'marp-presentation-slide-wrapper' });
    this.slideWrapperEl.style.width = `${SLIDE_W}px`;
    this.slideWrapperEl.style.height = `${SLIDE_H}px`;
    this.iframe = createSlideIframe(true, contentEl.ownerDocument || document);
    this.slideWrapperEl.appendChild(this.iframe);

    this.blankOverlayEl = contentEl.createDiv({ cls: 'marp-presentation-blank-overlay' });

    this.buildHud();
    this.setupPresentationTools();
    const onKey = this.setupKeyboardNavigation();
    this.setupClickNavigation();
    this.setupSlideInteractions(onKey);
    this.setupAutoScaling();

    if (this.deck && this.session) {
      this.onDeckLoaded(this.session);
    }

    this.registerVaultModify();

    void this.enterFullscreen();
    this.focusContent();
    for (const ms of [50, 150]) {
      const t = setTimeout(() => {
        if (!this.isExiting && !this.isClosed) this.focusContent();
      }, ms);
      this.unsubs.push(() => clearTimeout(t));
    }
  }

  async onClose(): Promise<void> {
    this.isExiting = true;
    void this.exitFullscreen();
    this.cleanup();
  }

  public updatePresenterButtonVisibility(): void {
    if (!this.presenterBtn) return;
    this.presenterBtn.style.display = hasMultipleScreens(this.viewWindow) ? '' : 'none';
  }

  public async enterFullscreen(retries = Platform.isDesktop ? 6 : 0): Promise<boolean> {
    if (this.isExiting || this.isClosed) return false;
    try {
      await setMobileStatusBar(false);
      const win = this.viewWindow as any;

      // Desktop Obsidian: Electron's native window fullscreen is the most reliable.
      if (typeof win.electronWindow?.setFullScreen === 'function') {
        if (!win.electronWindow.isFullScreen?.()) win.electronWindow.setFullScreen(true);
        return true;
      }

      const doc = this.containerEl.ownerDocument || document;
      if (doc.fullscreenElement) return true;

      const target = Platform.isDesktop ? this.containerEl : doc.documentElement;
      if (typeof target.requestFullscreen !== 'function') return false;
      await target.requestFullscreen({ navigationUI: 'hide' });
      return true;
    } catch {
      // requestFullscreen can reject transiently (e.g. missing user gesture) — retry briefly.
      if (retries > 0 && !this.isExiting && !this.isClosed) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return this.enterFullscreen(retries - 1);
      }
      return false;
    }
  }

  public async exitFullscreen(): Promise<void> {
    try {
      await setMobileStatusBar(true);
      const win = this.viewWindow as any;
      if (win.electronWindow?.isFullScreen?.()) win.electronWindow.setFullScreen(false);
      const doc = this.containerEl.ownerDocument || document;
      if (doc.fullscreenElement) await doc.exitFullscreen();
    } catch {}
  }

  public async exitPresentation(): Promise<void> {
    if (this.isExiting) return;
    this.isExiting = true;
    await this.exitFullscreen();
    const wasPopout = this.isPopout();
    const win = this.containerEl.ownerDocument?.defaultView;
    this.leaf.detach();
    if (wasPopout && win && win !== window && !win.closed) (win as any).close?.();
  }

  private focusContent(): void {
    try {
      (this.contentEl.ownerDocument.defaultView || window).focus();
      this.contentEl.focus();
    } catch {}
  }

  protected attachSessionListeners(session: PresentationSession): void {
    this.sessionUnsubs.push(
      session.on('slide-change', () => {
        this.renderCurrentSlide();
        this.updateHud();
      }),
      session.on('blank-change', (blank) => this.updateBlankOverlay(blank)),
      session.on('destroy', () => (this.session = null)),
    );
  }

  protected onDeckLoaded(session: PresentationSession): void {
    this.renderCurrentSlide();
    this.updateHud();
    this.updateBlankOverlay(session.getBlank());
  }

  private renderCurrentSlide(): void {
    if (!this.deck || !this.session) return;
    const slideHtml = this.deck.slides[this.session.currentSlide] ?? END_OF_DECK_HTML;
    this.slideSize = syncSlideWrapperSize(this.slideWrapperEl, this.iframe, slideHtml);
    this.applyScale();
    safePaintFrame(this.iframe, slideHtml, this.deck.css, () => this.isClosed || this.isExiting);
  }

  private updateBlankOverlay(blank: 'none' | 'black' | 'white'): void {
    this.blankOverlayEl?.toggleClass('is-blackout', blank === 'black');
    this.blankOverlayEl?.toggleClass('is-whiteout', blank === 'white');
  }

  private buildHud(): void {
    const container = this.contentEl;
    this.hudEl = container.createDiv({ cls: 'marp-presentation-hud' });
    this.hudCounterEl = this.hudEl.createDiv({ cls: 'marp-presentation-hud-counter', text: 'Slide 1 / 1' });

    const navBtn = (icon: string, title: string, onClick: () => void) =>
      createIconButton(this.hudEl, 'marp-presentation-hud-btn', icon, title, (e) => {
        e.stopPropagation();
        onClick();
      });

    navBtn('chevron-left', 'Previous Slide (Left Arrow)', () => this.session?.prev());
    navBtn('chevron-right', 'Next Slide (Right Arrow / Space)', () => this.session?.next());
    this.laserBtn = navBtn('crosshair', 'Toggle Laser Pointer', () => this.toggleLaser());
    this.presenterBtn = navBtn('presentation', 'Open Presenter View (P)', () => this.openPresenter());
    this.updatePresenterButtonVisibility();
    this.unsubs.push(observeScreenChanges(() => this.updatePresenterButtonVisibility(), this.viewWindow));
    navBtn('x', 'Exit Presentation (Esc)', () => void this.exitPresentation());

    this.listen(container, 'mousemove', () => this.showHudTemporarily());
    this.listen(container, 'pointerleave', (e: PointerEvent) => {
      if (e.pointerType !== 'touch') {
        this.hudEl.removeClass('is-visible');
        this.contentEl.addClass('is-cursor-hidden');
      }
    });
    this.showHudTemporarily();
  }

  /** Mount the laser pointer overlay; its toggle lives in the HUD. */
  private setupPresentationTools(): void {
    this.laser = new LaserPointerOverlay(this.contentEl, {
      onStateChange: (enabled) => this.laserBtn?.toggleClass('is-active', enabled),
      // The canvas consumes pointer events, so wake the HUD from here.
      onInteract: () => this.showHudTemporarily(),
      trailMs: this.plugin.settings.laserTrailMs,
    });
  }

  private toggleLaser(): void {
    if (!this.laser) return;
    if (this.laser.isEnabled) this.laser.disable();
    else this.laser.enable();
  }

  private openPresenter(): void {
    if (!this.file) return;
    void openPresenterView(this.app, this.plugin, this.file, {
      slideIndex: this.session?.currentSlide ?? 0,
    });
  }

  private showHudTemporarily(): void {
    // hasMultipleScreens() is a synchronous Electron IPC call; re-evaluating it
    // on every HUD wake (i.e. every pointermove while the laser is armed)
    // saturates the renderer thread and starves requestAnimationFrame.
    const now = Date.now();
    if (now - this.presenterCheckAt >= 2000) {
      this.presenterCheckAt = now;
      this.updatePresenterButtonVisibility();
    }
    this.hudEl.addClass('is-visible');
    this.contentEl.removeClass('is-cursor-hidden');
    clearTimeout(this.hudHideTimeout);
    this.hudHideTimeout = setTimeout(() => {
      try {
        // Stay visible while the pointer rests on the HUD.
        if (this.hudEl.matches(':hover')) return this.showHudTemporarily();
      } catch {}
      this.hudEl.removeClass('is-visible');
      this.contentEl.addClass('is-cursor-hidden');
    }, HUD_AUTOHIDE_MS);
  }

  private updateHud(): void {
    if (!this.hudCounterEl || !this.session) return;
    this.hudCounterEl.textContent = `Slide ${this.session.currentSlide + 1} / ${this.session.totalSlides}`;
  }

  private setupKeyboardNavigation(): (e: KeyboardEvent) => void {
    const onKey = (e: KeyboardEvent) => {
      if (!this.session || !this.isViewInFocus()) return;
      if (isEditableElement(e.target as Element) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (handleBasePresentationKey(e, this.session)) return;
      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        if (hasMultipleScreens(this.viewWindow)) this.openPresenter();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        void this.exitPresentation();
      }
    };

    this.listen(this.contentEl.ownerDocument || document, 'keydown', onKey);
    return onKey;
  }

  /** Clicks that miss the slide (letterbox area / blank overlay) also advance. */
  private setupClickNavigation(): void {
    this.listen(this.contentEl, 'click', (e: MouseEvent) => {
      if (isOverPresentationControl(e.target)) return;
      if (this.session?.isBlackout || this.session?.isWhiteout) {
        this.session.clearBlank();
        return;
      }
      this.session?.next();
    });
  }

  /**
   * The slide iframe receives pointer events so links and videos inside the
   * slide are interactive. The about:blank document is mutated in place by
   * paintFrame (never reloaded), so listeners attached once here survive
   * slide re-paints. Any other tap advances to the next slide.
   */
  private setupSlideInteractions(onKey: (e: KeyboardEvent) => void, retriesLeft = 30): void {
    if (this.isExiting || this.isClosed) return;
    const doc = this.iframe.contentDocument;
    if (!doc) {
      if (retriesLeft <= 0) return;
      // The iframe's document may not exist yet in a fresh popout — retry briefly.
      const win = this.iframe.ownerDocument?.defaultView || window;
      const rafId = win.requestAnimationFrame(() => this.setupSlideInteractions(onKey, retriesLeft - 1));
      this.unsubs.push(() => win.cancelAnimationFrame(rafId));
      return;
    }

    this.listen(doc, 'click', (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (anchor) {
        e.preventDefault();
        this.openLink(anchor.getAttribute('href') ?? '');
        return;
      }
      // Native media/embed interaction — don't treat it as a tap-to-advance.
      if (target?.closest?.('video, audio, iframe')) return;
      if (this.dragGuard?.(e)) return; // drag, not a tap
      this.session?.next();
    });
    // Pointer events no longer bubble out of the iframe, so wake the HUD here too.
    this.listen(doc, 'mousemove', () => this.showHudTemporarily());
    this.listen(doc, 'touchstart', () => this.showHudTemporarily(), { passive: true });
    // A click inside the iframe moves keyboard focus into it; keep nav keys working.
    this.listen(doc, 'keydown', onKey);

    // Slides are for showing, not selecting: kill text selection, and don't
    // advance when the click ends a drag (e.g. a selection attempt).
    const style = doc.createElement('style');
    style.textContent = 'body { user-select: none; -webkit-user-select: none; }';
    doc.head.appendChild(style);
    let downX = 0;
    let downY = 0;
    this.listen(doc, 'mousedown', (e: MouseEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    });
    this.dragGuard = (e: MouseEvent) => Math.hypot(e.clientX - downX, e.clientY - downY) > 5;
  }

  private openLink(href: string): void {
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    // Allowlist safe external schemes; block javascript:, vbscript:, file:, etc.
    if (ANY_SCHEME_RE.test(trimmed)) {
      const target = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
      if (SAFE_EXTERNAL_SCHEME_RE.test(target)) {
        this.viewWindow.open(target, '_blank');
      }
      return;
    }
    // Vault-relative link → open the note inside Obsidian.
    let linkpath = trimmed.split('#')[0];
    try {
      linkpath = decodeURIComponent(linkpath);
    } catch {}
    if (linkpath) void this.app.workspace.openLinkText(linkpath, this.file?.path ?? '', false);
  }

  private applyScale(): void {
    if (!this.slideWrapperEl) return;
    const viewWin = this.viewWindow;
    const w = this.contentEl.clientWidth || viewWin.innerWidth;
    const h = this.contentEl.clientHeight || viewWin.innerHeight;
    if (w > 0 && h > 0) {
      const scale = Math.min(w / this.slideSize.width, h / this.slideSize.height);
      this.slideWrapperEl.style.transform = `translate(-50%, -50%) scale(${scale})`;
    }
  }

  private setupAutoScaling(): void {
    // rAF must come from the view's own window: in a popout presentation the
    // main window's rAF is throttled to ~1Hz while the popout covers it.
    const viewWin = this.viewWindow;
    const observer = new ResizeObserver(() => viewWin.requestAnimationFrame(() => this.applyScale()));
    observer.observe(this.contentEl);
    this.unsubs.push(() => observer.disconnect());
    this.applyScale();
  }

  private cleanup(): void {
    clearTimeout(this.hudHideTimeout);
    this.laser?.destroy();
    this.laser = null;
    this.releaseBaseResources();
  }
}
