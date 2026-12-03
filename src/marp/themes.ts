import { App, TFile, normalizePath } from 'obsidian';
import yaml from 'js-yaml';
import type { MarpEngine } from './engine';
import { injectThemeIfMissing } from './frontmatter';
import { resolveVaultPath, rewriteCssUrls, rewriteImageSrcs } from '../util/images';

export const MARPRC_NAMES = ['.marprc.yml', '.marprc.yaml'] as const;

/** Markdown handed to Marp: the source plus the `.marprc` theme when the frontmatter declares none. */
export async function resolveThemeAndMd(
  themes: ThemeResolver,
  file: TFile,
  src: string,
  fm?: Record<string, unknown> | null,
): Promise<string> {
  const fmTheme = typeof fm?.theme === 'string' && fm.theme.length > 0 ? fm.theme : null;
  const theme = await themes.collect(file, fmTheme);
  return fmTheme ? src : injectThemeIfMissing(src, theme);
}

export type Deck = { slides: string[]; css: string; comments: string[][]; lines: [number, number][] };

/** Render `md` with vault-relative URLs rewritten; `lines` are mapped back onto the original `src`. */
export function renderDeck(app: App, engine: MarpEngine, file: TFile, md: string, src = md): Deck {
  const r = engine.renderArray(md);
  const shift = md.split('\n').length - src.split('\n').length; // lines injected by injectThemeIfMissing
  return {
    slides: r.html.map((h) => rewriteImageSrcs(h, file.path, app)),
    css: rewriteCssUrls(r.css, file.path, app),
    comments: r.comments,
    lines: r.lines.map(([a, b]) => [Math.max(0, a - shift), Math.max(0, b - shift)]),
  };
}

type Marprc = {
  theme?: string;
  themeSet?: string | string[];
};

type MarprcEntry = { path: string; mtime: number; cfg: Marprc | null; registerPromise?: Promise<void> } | null;

export class ThemeResolver {
  /** Bumped by invalidate() so render caches can key on theme state. */
  generation = 0;
  private registeredCss = new Map<string, Promise<void>>();
  private marprcByDir = new Map<string, MarprcEntry>();

  constructor(private app: App, private engine: MarpEngine) {}

  /** Drop all caches so the next collect() re-reads from disk. */
  invalidate(): void {
    this.generation++;
    this.registeredCss.clear();
    this.marprcByDir.clear();
  }

  /**
   * Register every CSS file referenced by the nearest `.marprc.yml`'s
   * `themeSet` with the Marp engine (side effect), and return the theme name
   * that should be applied for this file (frontmatter > .marprc.yml > null).
   */
  async collect(file: TFile, frontmatterTheme: string | null): Promise<string | null> {
    const rc = await this.findMarprc(file);
    const cfg = rc?.cfg;

    if (rc && cfg?.themeSet) {
      if (!rc.registerPromise) {
        rc.registerPromise = this.registerThemeSet(rc.path, cfg.themeSet);
      }
      await rc.registerPromise;
    }

    return frontmatterTheme || cfg?.theme || null;
  }

  private async registerThemeSet(rcPath: string, themeSet: string | string[]): Promise<void> {
    const entries = Array.isArray(themeSet) ? themeSet : [themeSet];
    const slash = rcPath.lastIndexOf('/');
    const baseDir = slash > 0 ? rcPath.slice(0, slash) : '';
    const adapter = this.app.vault.adapter;
    for (const entry of entries) {
      const resolved = resolveVaultPath(baseDir, entry);
      let stat: { type: 'file' | 'folder' } | null = null;
      try {
        stat = await adapter.stat(resolved);
      } catch (e) {
        console.warn(`[marp-inline-preview] failed to stat ${resolved}`, e);
      }
      if (stat?.type === 'folder') {
        // Match Marp CLI: shallow scan of *.css in the folder.
        try {
          const listed = await adapter.list(resolved);
          for (const p of listed.files) {
            if (p.toLowerCase().endsWith('.css')) await this.registerCss(p);
          }
        } catch (e) {
          console.warn(`[marp-inline-preview] failed to list ${resolved}`, e);
        }
      } else {
        await this.registerCss(resolved);
      }
    }
  }

  /** Nearest config wins, like Marp CLI: the note's folder, then each ancestor up to the vault root. */
  private async findMarprc(file: TFile): Promise<MarprcEntry> {
    const adapter = this.app.vault.adapter;
    const dir = file.parent?.path && file.parent.path !== '/' ? file.parent.path : '';
    const cached = this.marprcByDir.get(dir);
    // Dotfiles get no vault events, so a found config is re-validated by mtime.
    // ponytail: a newly created .marprc is only seen after invalidate() ("Refresh Marp previews").
    if (cached === null) return null;
    if (cached) {
      try {
        if ((await adapter.stat(cached.path))?.mtime === cached.mtime) return cached;
      } catch {
        // stat failed — re-walk below
      }
    }

    let entry: MarprcEntry = null;
    for (let d = dir; entry === null; d = d.slice(0, Math.max(0, d.lastIndexOf('/')))) {
      for (const name of MARPRC_NAMES) {
        const p = normalizePath(d ? `${d}/${name}` : name);
        let stat: { type: 'file' | 'folder'; mtime: number } | null = null;
        try {
          stat = await adapter.stat(p);
        } catch {
          // ignore unreadable/missing candidate
        }
        if (stat?.type === 'file') {
          entry = { path: p, mtime: stat.mtime, cfg: await this.readMarprc(p) };
          break;
        }
      }
      if (!d) break;
    }
    this.marprcByDir.set(dir, entry);
    return entry;
  }

  private async readMarprc(path: string): Promise<Marprc | null> {
    try {
      const parsed = yaml.load(await this.app.vault.adapter.read(path));
      if (parsed && typeof parsed === 'object') return parsed as Marprc;
    } catch (e) {
      console.warn(`[marp-inline-preview] failed to read ${path}`, e);
    }
    return null;
  }

  private registerCss(path: string): Promise<void> {
    const existing = this.registeredCss.get(path);
    if (existing) return existing;
    const task = (async () => {
      try {
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(path)) this.engine.registerTheme(await adapter.read(path));
      } catch (e) {
        console.warn(`[marp-inline-preview] failed to read theme ${path}`, e);
      }
    })();
    this.registeredCss.set(path, task);
    return task;
  }
}
