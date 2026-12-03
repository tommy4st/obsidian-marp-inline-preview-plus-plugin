import { Marp } from '@marp-team/marp-core';

/** `html: true` passes all raw HTML through; otherwise Marp's safe allowlist applies (like Marp CLI without --html). */
export type EngineOptions = { math: 'katex' | false; html?: boolean };

const CONTAINER_CLASS = 'marp-inline-preview';

function build(opts: EngineOptions): Marp {
  return new Marp({
    container: { tag: 'div', class: CONTAINER_CLASS },
    inlineSVG: true,
    script: false,
    html: opts.html || undefined,
    math: opts.math,
    // Convert :memo: → 📝 as native unicode; leave existing unicode emoji as-is.
    // No Twemoji CDN fetch in either case.
    emoji: { shortcode: true, unicode: false },
  });
}

export type RenderResult = {
  html: string[];
  css: string;
  comments: string[][];
  /** Per slide, Marp's [startLine, endLine) source map (0-based). For slides > 0 startLine is the divider. */
  lines: [number, number][];
};

export class MarpEngine {
  private marp: Marp;

  constructor(opts: EngineOptions) {
    this.marp = build(opts);
  }

  /** Recreate the underlying Marp with new options. Themes must be re-registered by the caller. */
  rebuild(opts: EngineOptions): void {
    this.marp = build(opts);
  }

  /** Add a CSS string with an "@theme name" header to the themeSet. Marp dedupes internally. */
  registerTheme(css: string): void {
    try {
      this.marp.themeSet.add(css);
    } catch (e) {
      console.warn('[marp-inline-preview] failed to register theme', e);
    }
  }

  renderArray(markdown: string): RenderResult {
    const { html, css, comments } = this.marp.render(markdown, { htmlAsArray: true });
    // ponytail: lastSlideTokens is protected Marpit API; it is the only source of Marp's own slide split.
    const slideTokens = (this.marp as unknown as { lastSlideTokens?: { type: string; map: [number, number] | null }[][] })
      .lastSlideTokens ?? [];
    const lines = slideTokens.map((t): [number, number] => t.find((tok) => tok.type === 'marpit_slide_open')?.map ?? [0, 0]);
    return { html: html as string[], css, comments: (comments as string[][]) ?? [], lines };
  }
}
