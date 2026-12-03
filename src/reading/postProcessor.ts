import { App, MarkdownPostProcessor, MarkdownPostProcessorContext, TFile } from 'obsidian';
import type { MarpEngine } from '../marp/engine';
import { renderDeck, resolveThemeAndMd, type ThemeResolver } from '../marp/themes';
import { isMarpFile } from '../marp/frontmatter';
import { mountDeck } from '../util/frame';

export type ReadingDeps = {
  app: App;
  engine: MarpEngine;
  themes: ThemeResolver;
  enabled: () => boolean;
};

const HOST_SELECTOR = '.markdown-preview-view';
const OVERLAY_CLASS = 'marp-deck-overlay';
const ACTIVE_CLASS = 'marp-active';
const STASH_ATTR = 'data-marp-stashed-display';

type Snapshot = { key: string; slides: string[]; css: string };
const renderState = new WeakMap<HTMLElement, Snapshot>();
/** Per-host queue: Obsidian calls the processor once per section, so serialize them. */
const pending = new WeakMap<HTMLElement, Promise<void>>();
const observers = new Map<HTMLElement, MutationObserver>();
const activeHosts = new Set<HTMLElement>();

/** Disconnect all reading-mode observers and restore hidden hosts on plugin unload. */
export function cleanupAllReadingViews(): void {
  for (const host of Array.from(activeHosts)) cleanup(host);
  for (const obs of observers.values()) obs.disconnect();
  observers.clear();
  activeHosts.clear();
}

export function buildReadingPostProcessor(deps: ReadingDeps): MarkdownPostProcessor {
  return async (el, ctx) => {
    // Obsidian sometimes invokes the post-processor on an element that
    // isn't attached to the preview tree yet; defer one tick and retry
    // before giving up.
    let host = el.closest(HOST_SELECTOR) as HTMLElement | null;
    if (!host) {
      await new Promise((r) => setTimeout(r, 0));
      host = el.closest(HOST_SELECTOR) as HTMLElement | null;
    }
    if (!host || host.offsetParent === null) return;
    const h = host;
    const run = (pending.get(h) ?? Promise.resolve())
      .then(() => processHost(deps, h, ctx))
      .catch((e) => console.error('[marp-inline-preview] reading-mode render failed', e));
    pending.set(h, run);
    await run;
  };
}

async function processHost(deps: ReadingDeps, host: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
  const ctxFm = (ctx as unknown as { frontmatter?: Record<string, unknown> }).frontmatter;
  const file = deps.app.vault.getAbstractFileByPath(ctx.sourcePath);
  if (!deps.enabled() || !(file instanceof TFile) || !isMarpFile(deps.app, file, ctxFm)) {
    cleanup(host);
    return;
  }

  try {
    const src = await deps.app.vault.cachedRead(file);
    const fm = ctxFm ?? deps.app.metadataCache.getFileCache(file)?.frontmatter;
    const md = await resolveThemeAndMd(deps.themes, file, src, fm);
    const key = `${deps.themes.generation}\n${md}`;

    if (renderState.get(host)?.key === key && host.querySelector(`:scope > .${OVERLAY_CLASS}`)) {
      // Same content already mounted — just reassert hide in case Obsidian
      // appended new siblings since the last call.
      hideNonOverlay(host);
      return;
    }

    const { slides, css } = renderDeck(deps.app, deps.engine, file, md);
    mountOverlay(host, slides, css);
    renderState.set(host, { key, slides, css });
    activeHosts.add(host);
    ensureObserver(host);
  } catch (e) {
    console.error('[marp-inline-preview] reading-mode render failed', e);
    renderState.delete(host);
    host.querySelectorAll(`:scope > .${OVERLAY_CLASS}`).forEach((n) => n.remove());
    const err = createEl('pre', {
      cls: `${OVERLAY_CLASS} marp-inline-preview-error`,
      text: `Marp render error: ${(e as Error).message}`,
    });
    host.prepend(err);
    host.classList.add(ACTIVE_CLASS);
    activeHosts.add(host);
    hideNonOverlay(host);
  }
}

function cleanup(host: HTMLElement): void {
  observers.get(host)?.disconnect();
  observers.delete(host);
  activeHosts.delete(host);
  if (!host.classList.contains(ACTIVE_CLASS) && !renderState.has(host)) return;
  host.classList.remove(ACTIVE_CLASS);
  host.querySelectorAll(`:scope > .${OVERLAY_CLASS}`).forEach((n) => n.remove());
  unhideAll(host);
  renderState.delete(host);
}

function mountOverlay(host: HTMLElement, slides: string[], css: string): void {
  host.querySelectorAll(`:scope > .${OVERLAY_CLASS}`).forEach((n) => n.remove());
  const overlay = createDiv({ cls: OVERLAY_CLASS });
  host.prepend(overlay);
  mountDeck(overlay, slides, css);
  host.classList.add(ACTIVE_CLASS);
  hideNonOverlay(host);
}

/**
 * Force every non-overlay child of `host` to render as `display: none !important`
 * via inline style. Inline-important beats stylesheet rules from Obsidian themes
 * or community plugins, which is why CSS-based hiding alone is not enough.
 */
function hideNonOverlay(host: HTMLElement): void {
  for (const child of host.children) {
    const el = child as HTMLElement;
    if (el.classList.contains(OVERLAY_CLASS)) continue;
    if (!el.hasAttribute(STASH_ATTR)) {
      el.setAttribute(STASH_ATTR, el.style.getPropertyValue('display') || '');
    }
    el.style.setProperty('display', 'none', 'important');
  }
}

function unhideAll(host: HTMLElement): void {
  for (const child of host.children) {
    const el = child as HTMLElement;
    if (!el.hasAttribute(STASH_ATTR)) continue;
    const original = el.getAttribute(STASH_ATTR) || '';
    el.removeAttribute(STASH_ATTR);
    if (original) el.style.setProperty('display', original);
    else el.style.removeProperty('display');
  }
}

/**
 * Watch the host's children. Obsidian's reading mode aggressively recreates
 * blocks (scroll virtualization, frontmatter reflow, etc.) and would drop our
 * overlay; this observer re-mounts from the cached snapshot whenever that
 * happens, without waiting for another post-processor call.
 */
function ensureObserver(host: HTMLElement): void {
  if (observers.has(host)) return;
  const obs = new MutationObserver((mutations) => {
    if (!host.classList.contains(ACTIVE_CLASS)) return;
    const snap = renderState.get(host);
    if (!snap) return;
    if (!host.querySelector(`:scope > .${OVERLAY_CLASS}`)) {
      mountOverlay(host, snap.slides, snap.css);
      return;
    }
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (n instanceof HTMLElement && !n.classList.contains(OVERLAY_CLASS)) {
          hideNonOverlay(host);
          return;
        }
      }
    }
  });
  obs.observe(host, { childList: true });
  observers.set(host, obs);
}
