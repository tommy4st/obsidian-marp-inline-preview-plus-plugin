import { App, TFile, normalizePath } from 'obsidian';

// Marp emits <img src="..."> and CSS `background-image: url(...)` (for `![bg]`)
// with whatever path the markdown wrote. Inside an iframe those relative paths
// resolve against Obsidian's app base URL rather than the slide note's folder,
// so vault-relative images would 404. We rewrite each path to an Obsidian
// resource URL (app://<id>/<abs>?…) that the iframe can load as a subresource.

const ABS_OR_DATA = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#34;': '"',
  '&#39;': "'",
};

function decodeAttr(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#34|#39);/g, (m) => HTML_ENTITIES[m] ?? m);
}

/**
 * Resolve a vault-relative path (including `.` and `..` segments) against `baseDir`.
 * Real Obsidian's `normalizePath` does not collapse `.` or `..`, so resolve them first.
 */
export function resolveVaultPath(baseDir: string, relPath: string): string {
  const combined = relPath.startsWith('/') ? relPath.slice(1) : baseDir ? `${baseDir}/${relPath}` : relPath;
  const parts: string[] = [];
  for (const part of combined.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return normalizePath(parts.join('/'));
}

function resolveOne(rawSrc: string, sourcePath: string, app: App): string {
  if (!rawSrc || ABS_OR_DATA.test(rawSrc) || rawSrc.startsWith('#')) return rawSrc;

  let linkpath = decodeAttr(rawSrc);
  try {
    linkpath = decodeURIComponent(linkpath);
  } catch {
    // not a valid URI component — fall through with the raw string
  }

  // Preserve any #fragment (e.g. SVG sprite icons.svg#logo) while stripping query/fragment for vault lookup.
  const hashIdx = linkpath.indexOf('#');
  const fragment = hashIdx >= 0 ? linkpath.slice(hashIdx) : '';
  const stripped = linkpath.replace(/[?#].*$/, '');

  const lastSlash = sourcePath.lastIndexOf('/');
  const sourceDir = lastSlash >= 0 ? sourcePath.slice(0, lastSlash) : '';
  const candidate = resolveVaultPath(sourceDir, stripped);
  const direct = app.vault.getAbstractFileByPath(candidate);
  if (direct instanceof TFile) return app.vault.adapter.getResourcePath(direct.path) + fragment;

  // Fall back to Obsidian's link resolver for bare basenames.
  const file = app.metadataCache.getFirstLinkpathDest(stripped, sourcePath);
  if (file) return app.vault.adapter.getResourcePath(file.path) + fragment;

  return rawSrc;
}

const MEDIA_SRC_RE = /(<(?:img|video|audio|source)\b[^>]*?\bsrc=)(["'])([^"']*)\2/gi;
const STYLE_ATTR_RE = /\b(style|data-background-image)\s*=\s*(["'])([\s\S]*?)\2/gi;
const ATTR_CSS_URL_RE = /\burl\(\s*(?:(&quot;|&#34;|&apos;|&#39;|["'])(.*?)\1|([^)"'\s]+))\s*\)/gi;
const RAW_CSS_URL_RE = /\burl\(\s*(?:(["'])(.*?)\1|([^)"'\s]+))\s*\)/gi;

function replaceCssUrlMatches(
  input: string,
  re: RegExp,
  defaultQuote: string,
  sourcePath: string,
  app: App,
): string {
  return input.replace(
    re,
    (fullMatch: string, urlQuote: string | undefined, qSrc: string | undefined, uSrc: string | undefined) => {
      const raw = (urlQuote ? qSrc! : uSrc!).trim();
      const resolved = resolveOne(raw, sourcePath, app);
      if (resolved === raw) return fullMatch;
      const q = urlQuote || defaultQuote;
      return `url(${q}${resolved}${q})`;
    },
  );
}

/**
 * Rewrite every media src (<img src="…">, <video src="…">, etc.) and inline
 * CSS background URL (e.g. <figure style="background-image:url(…)"> generated
 * by Marp's `![bg](…)` syntax) in the rendered Marp HTML so vault-relative
 * paths resolve through Obsidian's resource loader. Absolute URLs and
 * data: URIs are passed through untouched.
 */
export function rewriteImageSrcs(html: string, sourcePath: string, app: App): string {
  const withMedia = html.replace(
    MEDIA_SRC_RE,
    (_: string, prefix: string, quote: string, src: string) =>
      `${prefix}${quote}${resolveOne(src, sourcePath, app)}${quote}`,
  );
  return withMedia.replace(
    STYLE_ATTR_RE,
    (_: string, attrName: string, quote: string, content: string) =>
      `${attrName}=${quote}${replaceCssUrlMatches(content, ATTR_CSS_URL_RE, '&quot;', sourcePath, app)}${quote}`,
  );
}

/**
 * Rewrite url(…) references in CSS stylesheets (e.g. from <style> blocks in slides)
 * so vault-relative paths resolve through Obsidian's resource loader.
 */
export function rewriteCssUrls(css: string, sourcePath: string, app: App): string {
  if (!css || !css.includes('url(')) return css;
  return replaceCssUrlMatches(css, RAW_CSS_URL_RE, '"', sourcePath, app);
}
