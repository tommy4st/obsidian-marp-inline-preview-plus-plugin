// Mount Marp-rendered HTML inside a sandboxed iframe — populated by writing
// directly into its about:blank `contentDocument` (no `srcdoc`, no `src`).
//
// Why an iframe and not a Shadow DOM? Marp CLI and the VSCode Marp extension
// both render slides inside a standalone document (browser tab / webview).
// Shadow DOM does not fully isolate inheritance — CSS custom properties and
// computed values still flow in from the host document, which means Obsidian
// theme variables can collide with user theme variables (e.g. --text-muted,
// --background) and inherited values can shift computed margins in ways that
// the CSS-string analysis does not predict. An iframe is a separate document
// with its own <html>, so the rendering environment matches CLI/VSCode exactly.
//
// Why no `srcdoc`: assigning srcdoc triggers a full document load every time —
// a visible blank frame, theme-CSS re-parse, layout, paint. CM6 viewport-culls
// off-screen block widgets (BlockGapWidget) and calls toDOM() afresh when they
// re-enter the viewport, so srcdoc-based mounts flash on every scroll over a
// long deck. Instead we let the iframe load its default about:blank document
// (synchronous, no network, no load event) and mutate that document's <head>
// and <body> directly. With sandbox="allow-scripts allow-same-origin ..." the about:blank
// document is same-origin with the parent so DOM access is allowed, and nested
// embeds (e.g. YouTube iframes) inherit the script permission needed to play.
//
// Why the iframe is sized to the slide's natural 1280×720 and visually scaled
// via CSS `transform`: themes commonly use viewport units (e.g. `max-height:
// 65vh`) assuming the slide fills the viewport — that's how Marp CLI's
// presentation mode looks. If we instead size the iframe to fit the column
// in screen pixels (~800×450), the iframe's own viewport shrinks too and
// `65vh` resolves to 65% of the smaller iframe, breaking image sizing. Giving
// the iframe a fixed 1280×720 intrinsic viewport and then scaling the element
// keeps `vh` and `vw` resolution identical to a standalone Marp document.
//
// One iframe per slide (not per deck): putting all slides into one iframe
// would make `vh` resolve to the total deck height, which throws off any
// theme rule that uses viewport units. Per-slide iframes match Marp CLI's
// per-slide viewport semantics.

export type MountedFrame = {
  host: HTMLElement;
  iframe: HTMLIFrameElement;
};

export type MountedDeck = {
  host: HTMLElement;
  iframes: HTMLIFrameElement[];
};

const CONTAINER_CLASS = 'marp-inline-preview';
const SLIDE_HOST_CLASS = 'marp-inline-preview-host';

// Marp's default slide is 1280×720 (16:9). Used as fallback when viewBox is absent.
export const SLIDE_W = 1280;
export const SLIDE_H = 720;

export type SlideSize = { width: number; height: number };

const MARPIT_SVG_TAG_RE = /<svg\b[^>]*\bdata-marpit-svg\b[^>]*>/i;
const VIEWBOX_RE = /\bviewBox=["'][\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)["']/i;

/** Extract intrinsic slide dimensions from Marp's `<svg data-marpit-svg viewBox="0 0 W H">`. */
export function parseSlideSize(slideHtml: string): SlideSize {
  const svgTag = MARPIT_SVG_TAG_RE.exec(slideHtml)?.[0];
  const m = svgTag ? VIEWBOX_RE.exec(svgTag) : null;
  if (m) {
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width > 0 && height > 0) return { width, height };
  }
  return { width: SLIDE_W, height: SLIDE_H };
}

const OVERRIDE_CSS = `
html, body { margin: 0; padding: 0; background: transparent; }
svg[data-marpit-svg] {
  display: block !important;
  width: 100% !important;
  height: auto !important;
  margin: 0 !important;
}
`;

const initializedDocs = new WeakSet<Document>();
const iframeSizes = new WeakMap<HTMLIFrameElement, SlideSize>();
const pendingPaints = new WeakMap<HTMLIFrameElement, { html: string; css: string }>();
const targetToIframe = new WeakMap<Element, HTMLIFrameElement>();
const windowObservers = new WeakMap<Window, ResizeObserver>();

const THEME_STYLE_SELECTOR = 'style[data-role="theme"]';

function getWindowResizeObserver(win: Window): ResizeObserver {
  let obs = windowObservers.get(win);
  if (!obs) {
    const RO = (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ?? ResizeObserver;
    obs = new RO((entries) => {
      win.requestAnimationFrame(() => {
        for (const entry of entries) {
          const iframe = targetToIframe.get(entry.target);
          if (iframe?.isConnected) applyFrameLayout(iframe);
        }
      });
    });
    windowObservers.set(win, obs);
  }
  return obs;
}

function syncIframeIntrinsicSize(iframe: HTMLIFrameElement, slideHtml: string): SlideSize {
  const size = parseSlideSize(slideHtml);
  const prev = iframeSizes.get(iframe);
  if (!prev || prev.width !== size.width || prev.height !== size.height) {
    iframeSizes.set(iframe, size);
    iframe.style.width = `${size.width}px`;
    iframe.style.height = `${size.height}px`;
  }
  return size;
}

// Exported for the editor's persistent-iframe stage; reading-mode mountSlide /
// mountDeck use this internally via mountSlide below.
export function paintFrame(iframe: HTMLIFrameElement, slideHtml: string, css: string): boolean {
  const doc = iframe.contentDocument;
  if (!doc || !doc.body) return false;
  if (!initializedDocs.has(doc)) {
    // Block scripts inside the slide document itself (stopping XSS/Electron RCE via
    // allow-scripts + allow-same-origin), while leaving cross-origin child embeds
    // (e.g. YouTube iframes) free to run their own scripts.
    const csp = doc.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', "script-src 'none'");
    doc.head.appendChild(csp);

    const base = doc.createElement('base');
    base.setAttribute('target', '_blank');
    doc.head.appendChild(base);

    const themeStyle = doc.createElement('style');
    themeStyle.setAttribute('data-role', 'theme');
    doc.head.appendChild(themeStyle);

    const overrideStyle = doc.createElement('style');
    overrideStyle.textContent = OVERRIDE_CSS;
    doc.head.appendChild(overrideStyle);
    initializedDocs.add(doc);
  }
  const themeStyle = doc.head.querySelector(THEME_STYLE_SELECTOR) as HTMLStyleElement | null;
  if (themeStyle && themeStyle.textContent !== css) themeStyle.textContent = css;
  doc.body.innerHTML = `<div class="${CONTAINER_CLASS}">${slideHtml}</div>`;
  return true;
}

export const SLIDE_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms allow-presentation';

export function createBaseIframe(doc: Document = document): HTMLIFrameElement {
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('sandbox', SLIDE_IFRAME_SANDBOX);
  iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture; encrypted-media');
  iframe.setAttribute('allowfullscreen', '');
  iframe.setAttribute('scrolling', 'no');
  iframe.setAttribute('tabindex', '-1');
  return iframe;
}

function ensureIframe(host: HTMLElement): HTMLIFrameElement {
  let iframe = host.querySelector(':scope > iframe') as HTMLIFrameElement | null;
  if (iframe) return iframe;
  iframe = createBaseIframe(host.ownerDocument || document);
  iframe.setAttribute('loading', 'eager');
  // Fixed intrinsic dimensions — see header comment. `transform-origin` keeps
  // the scaled iframe anchored to the host's top-left so it occupies the
  // expected box; the host has `overflow: hidden` to clip the rest.
  iframe.style.cssText =
    'display:block;border:0;background:transparent;color-scheme:light dark;' +
    `width:${SLIDE_W}px;height:${SLIDE_H}px;transform-origin:top left;`;
  host.appendChild(iframe);
  return iframe;
}

/**
 * Mount a single slide. The HTML from Marp's `htmlAsArray: true` output is
 * just the bare `<svg>` for that slide, so we wrap it in the container `<div>`
 * that Marp's selectors expect. Reused for both first-mount and re-paint —
 * `ensureIframe` returns the existing iframe if one is already attached, and
 * `paintFrame` only rewrites the theme `<style>` when the CSS actually
 * changed.
 */
export function mountSlide(
  host: HTMLElement,
  slideHtml: string,
  css: string,
): MountedFrame {
  const iframe = ensureIframe(host);
  syncIframeIntrinsicSize(iframe, slideHtml);
  const payload = { html: slideHtml, css };
  pendingPaints.set(iframe, payload);
  if (!paintFrame(iframe, slideHtml, css)) {
    // A detached host has no contentDocument yet; retry once the caller has attached it.
    queueMicrotask(() => {
      if (pendingPaints.get(iframe) === payload) paintFrame(iframe, payload.html, payload.css);
    });
  }
  applyFrameLayout(iframe);
  ensureSizeObserver(iframe);
  return { host, iframe };
}

/**
 * Mount a full deck — one iframe per slide, stacked inside the host. Each
 * iframe is independently sized so viewport units (vh/vw) resolve per slide,
 * matching Marp CLI's per-slide viewport.
 */
export function mountDeck(
  host: HTMLElement,
  slides: string[],
  css: string,
): MountedDeck {
  // Tear down any per-slide hosts from a previous render.
  host.querySelectorAll(`:scope > .${SLIDE_HOST_CLASS}`).forEach((n) => n.remove());

  const doc = host.ownerDocument || document;
  const iframes: HTMLIFrameElement[] = [];
  for (const slideHtml of slides) {
    const slideHost = doc.createElement('div');
    slideHost.className = SLIDE_HOST_CLASS;
    host.appendChild(slideHost);
    const { iframe } = mountSlide(slideHost, slideHtml, css);
    iframes.push(iframe);
  }
  return { host, iframes };
}

/**
 * Size the iframe's intrinsic dimensions to the slide's natural size (default 1280×720,
 * or parsed from viewBox e.g. 960×720 for 4:3) and visually scale it via CSS transform
 * to fit the host's current width.
 */
export function applyFrameLayout(iframe: HTMLIFrameElement): void {
  const host = iframe.parentElement;
  const hostW = host?.clientWidth || iframe.clientWidth || 0;
  if (hostW === 0) return;

  const { width, height } = iframeSizes.get(iframe) ?? { width: SLIDE_W, height: SLIDE_H };
  const scale = hostW / width;
  iframe.style.transform = `scale(${scale})`;

  if (host) host.style.height = `${height * scale}px`;
}

/**
 * Re-run the layout whenever the iframe's host box changes size, sharing one
 * ResizeObserver per window and using that window's rAF (popout-safe).
 */
function ensureSizeObserver(iframe: HTMLIFrameElement): void {
  const target = iframe.parentElement ?? iframe;
  if (targetToIframe.get(target) === iframe) return;
  targetToIframe.set(target, iframe);
  const win = iframe.ownerDocument?.defaultView || window;
  getWindowResizeObserver(win).observe(target);
}
