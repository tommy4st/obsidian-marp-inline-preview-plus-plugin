import { describe, it, expect } from 'vitest';
import { Text } from '@codemirror/state';
import { MarpEngine } from '../src/marp/engine';
import { renderDeck } from '../src/marp/themes';
import { injectThemeIfMissing } from '../src/marp/frontmatter';
import { slideBreaks } from '../src/editor/extension';

// Slide breaks come from Marp's own token map, so the editor agrees with
// whatever Marp splits on (hr variants, headingDivider, setext headings…).
const engine = new MarpEngine({ math: false });
const doc = (src: string) => Text.of(src.split('\n'));
/** 0-based line numbers of each break, plus the bodyStart offset. */
function breaksOf(src: string) {
  const b = slideBreaks(doc(src), engine.renderArray(src).lines);
  return { lines: b.map((r) => doc(src).lineAt(r.from).number - 1), bodyStart: b.bodyStart };
}

describe('slideBreaks', () => {
  it('returns no breaks for a single slide', () => {
    expect(breaksOf('one line\nanother line\n').lines).toEqual([]);
  });

  it('skips frontmatter delimiters and reports bodyStart', () => {
    const src = '---\nmarp: true\n---\n\nbody\n\n---\n\nslide two\n';
    expect(breaksOf(src)).toEqual({ lines: [6], bodyStart: src.indexOf('\n\nbody') });
  });

  it('treats `Text\\n---` as a setext heading, not a break', () => {
    expect(breaksOf('---\nmarp: true\n---\n\nText\n---\n\nB\n').lines).toEqual([]);
  });

  it('splits on *** and ___ like Marp', () => {
    expect(breaksOf('a\n\n***\n\nb\n\n___\n\nc\n').lines).toEqual([2, 6]);
  });

  it('ignores dividers inside (indented) fences', () => {
    const src = ['intro', '', '  ```', '---', '  ```', '', '~~~', '---', '~~~', '', '---', '', 'next'].join('\n');
    expect(breaksOf(src).lines).toEqual([10]);
  });

  it('follows the headingDivider directive', () => {
    const src = '---\nmarp: true\nheadingDivider: 2\n---\n\n# A\n\n## B\n\nx\n\n## C\n';
    expect(breaksOf(src).lines).toEqual([7, 11]);
  });

  it('maps lines back onto the source when a .marprc theme is injected', () => {
    const src = '---\nmarp: true\n---\n\na\n\n---\n\nb\n';
    const md = injectThemeIfMissing(src, 'gaia');
    expect(md).not.toBe(src);
    const deck = renderDeck({} as never, engine, { path: 'a.md' } as never, md, src);
    expect(slideBreaks(doc(src), deck.lines)).toEqual(slideBreaks(doc(src), engine.renderArray(src).lines));
  });
});
