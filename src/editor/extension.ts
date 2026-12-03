import { App, debounce, editorInfoField } from 'obsidian';
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
} from '@codemirror/view';
import { Extension, RangeSetBuilder, StateEffect, StateField, Text } from '@codemirror/state';
import type { MarpEngine } from '../marp/engine';
import { renderDeck, resolveThemeAndMd, type ThemeResolver } from '../marp/themes';
import { isMarpFile } from '../marp/frontmatter';
import { SlidePlaceholder } from './widget';
import { SlideStage } from './stage';
import { parseSlideSize } from '../util/frame';
import type { EditPreviewPosition } from '../settings';

const DEBOUNCE_MS = 300;
const WIDTH_VAR = '--marp-edit-preview-max-width';

export type EditorDeps = {
  app: App;
  engine: MarpEngine;
  themes: ThemeResolver;
  enabled: () => boolean;
  previewPosition: () => EditPreviewPosition;
  /** CSS max-width for previews, or '' for the stylesheet default. */
  previewWidth: () => string;
};

export type LineRange = { from: number; to: number };
export type SlideBreaks = LineRange[] & { bodyStart?: number };

/**
 * Effect used by the rebuild ViewPlugin to push a fresh DecorationSet into
 * the StateField below. Using an explicit effect (rather than mutating a
 * ViewPlugin field) is what makes CM6 reliably re-render the widgets — empty
 * dispatches do not invalidate decoration facets.
 */
const setSlides = StateEffect.define<DecorationSet>();

/**
 * External nudge effect: dispatch `refreshSlides.of(null)` to an editor to
 * force the worker to recompute decorations (e.g. after settings change or
 * after a theme CSS file was modified).
 */
export const refreshSlides = StateEffect.define<null>();

const slidesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    // Shift existing widget positions when the user edits, so they don't
    // visually jump until the rebuild ViewPlugin recomputes them.
    value = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setSlides)) value = effect.value;
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Turn Marp's per-slide source lines into divider ranges in `doc`: one per
 * slide after the first, plus `bodyStart` (end of the frontmatter).
 */
export function slideBreaks(doc: Text, lines: [number, number][]): SlideBreaks {
  const line = (n: number) => doc.line(Math.max(1, Math.min(doc.lines, n + 1)));
  const breaks: SlideBreaks = lines.slice(1).map(([start]) => {
    const l = line(start);
    return { from: l.from, to: l.to };
  });
  // Slide 0's map ends after the frontmatter; without one it is just line 0.
  const fmEnd = lines[0]?.[1] ?? 0;
  if (fmEnd > 1) breaks.bodyStart = line(fmEnd - 1).to;
  return breaks;
}

/**
 * Build slide placeholder decorations according to the configured position.
 */
export function createSlideDecorations(
  slidesCount: number,
  breaks: SlideBreaks,
  docLength: number,
  position: EditPreviewPosition = 'before-divider',
  aspectRatio = '16 / 9',
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (slidesCount === 0) return builder.finish();

  const add = (idx: number, pos: number, side: number) =>
    builder.add(pos, pos, Decoration.widget({ widget: new SlidePlaceholder(idx, aspectRatio), block: true, side }));

  if (position === 'top') {
    const bodyStart = breaks.bodyStart ?? 0;
    add(0, bodyStart, bodyStart > 0 ? 1 : -1);
    const count = Math.min(breaks.length, slidesCount - 1);
    for (let i = 0; i < count; i++) add(i + 1, breaks[i].to, 1);
  } else {
    const isBefore = position === 'before-divider';
    const count = Math.min(breaks.length, slidesCount);
    for (let i = 0; i < count; i++) {
      add(i, isBefore ? breaks[i].from : breaks[i].to, isBefore ? -1 : 1);
    }
    if (slidesCount > breaks.length) {
      add(slidesCount - 1, docLength, 1);
    }
  }

  return builder.finish();
}

/**
 * Build the editor extension bundle: a StateField that holds slide
 * decorations plus a worker ViewPlugin that rebuilds them on doc changes.
 */
export function buildEditorExtension(deps: EditorDeps): Extension {
  const worker = ViewPlugin.fromClass(
    class {
      private destroyed = false;
      private latestRunId = 0;
      private schedule = debounce(() => void this.rebuild(), DEBOUNCE_MS, true);
      // Unset for nested editors (table cells, canvas nodes): no previews there.
      private stage?: SlideStage;
      private initTimer: ReturnType<typeof setTimeout> | null = null;

      constructor(public view: EditorView) {
        if (isNestedEditorView(view)) return;
        this.stage = new SlideStage(view);
        // Initial render: defer one tick so the leaf has time to attach the
        // file to the editor, then rebuild immediately (no debounce delay).
        this.initTimer = setTimeout(() => {
          this.initTimer = null;
          void this.rebuild();
        }, 0);
      }

      update(u: ViewUpdate): void {
        // Any layout-affecting update needs an iframe reposition pass, even
        // if nothing about the slide content changed (scroll, pane resize,
        // viewport cull/uncull, etc.).
        if (u.docChanged || u.viewportChanged || u.geometryChanged) {
          this.stage?.scheduleReposition();
        }
        if (u.docChanged) {
          this.schedule();
          return;
        }
        // External refresh request from main.ts — bypass the debounce, but
        // leave the current update first: rebuild() may dispatch synchronously.
        if (u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshSlides)))) {
          queueMicrotask(() => void this.rebuild());
        }
      }

      destroy(): void {
        this.destroyed = true;
        if (this.initTimer !== null) {
          clearTimeout(this.initTimer);
          this.initTimer = null;
        }
        this.schedule.cancel();
        this.stage?.destroy();
      }

      private clear(): void {
        this.stage?.syncSlides([]);
        this.push(Decoration.none);
      }

      async rebuild(): Promise<void> {
        if (this.destroyed || !this.stage) return;
        const runId = ++this.latestRunId;
        const file = this.view.state.field(editorInfoField, false)?.file;
        if (!deps.enabled() || !file || !isMarpFile(deps.app, file)) {
          this.clear();
          return;
        }

        const width = deps.previewWidth();
        if (width) this.view.dom.style.setProperty(WIDTH_VAR, width);
        else this.view.dom.style.removeProperty(WIDTH_VAR);

        try {
          const doc = this.view.state.doc;
          const rawSrc = doc.toString();
          const fm = deps.app.metadataCache.getFileCache(file)?.frontmatter;
          const md = await resolveThemeAndMd(deps.themes, file, rawSrc, fm);
          // A newer run (or an edit, which schedules one) supersedes this one.
          if (runId !== this.latestRunId || this.destroyed || this.view.state.doc !== doc) return;

          const deck = renderDeck(deps.app, deps.engine, file, md, rawSrc);

          // Update iframe contents first so the iframes have the new HTML by
          // the time CM6 finishes mounting placeholders and we read their
          // positions in the measure phase.
          this.stage.syncSlides(deck.slides.map((html) => ({ html, css: deck.css })));

          const firstSize = deck.slides[0] ? parseSlideSize(deck.slides[0]) : null;
          const aspectRatio = firstSize ? `${firstSize.width} / ${firstSize.height}` : '16 / 9';
          this.push(
            createSlideDecorations(
              deck.slides.length,
              slideBreaks(doc, deck.lines),
              doc.length,
              deps.previewPosition(),
              aspectRatio,
            ),
          );
          this.stage.scheduleReposition();
        } catch (e) {
          console.error('[marp-inline-preview] edit-mode render failed', e);
          this.clear();
        }
      }

      private push(decorations: DecorationSet): void {
        if (this.destroyed) return;
        this.view.dispatch({ effects: setSlides.of(decorations) });
      }
    },
  );

  return [slidesField, worker];
}

export function isNestedEditorView(view: EditorView): boolean {
  return Boolean(view.dom?.closest?.('td, th, .cm-table-widget, .canvas-node'));
}
