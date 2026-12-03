import type { App, TFile } from 'obsidian';

export function isMarpFile(
  app: App,
  file: TFile | null | undefined,
  frontmatter?: Record<string, unknown> | null,
): boolean {
  if (!file) return false;
  const ext = file.extension ?? (file.path?.endsWith('.md') ? 'md' : '');
  if (ext !== 'md') return false;
  const fm = frontmatter ?? app.metadataCache.getFileCache(file)?.frontmatter;
  return fm?.marp === true || fm?.marp === 'true';
}

/**
 * Inject `theme: <name>` into the markdown's frontmatter block if one isn't
 * already declared there. Used to apply themes coming from `.marprc.yml`,
 * which Marp Core itself doesn't read.
 */
export function injectThemeIfMissing(src: string, theme: string | null): string {
  const cleanTheme = theme?.replace(/[\r\n]+/g, ' ').trim();
  if (!cleanTheme) return src;
  const yamlTheme = /[:#"'{}[\],&*?|>!%@`]|^\s|\s$/.test(cleanTheme)
    ? JSON.stringify(cleanTheme)
    : cleanTheme;
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---(?=[ \t]*(?:\r?\n|$))/.exec(src);
  if (fmMatch && fmMatch[1] && /^\s*theme\s*:/m.test(fmMatch[1])) return src;
  if (fmMatch) {
    // Splice the new line in just before the closing `---`.
    const closeIdx = fmMatch.index + fmMatch[0].length - 3;
    return src.slice(0, closeIdx) + `theme: ${yamlTheme}\n` + src.slice(closeIdx);
  }
  // No frontmatter — synthesize a minimal one.
  return `---\nmarp: true\ntheme: ${yamlTheme}\n---\n\n${src}`;
}
