export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Extracts YouTube video ID from various URL formats (embed, watch, shorts, youtu.be, etc.).
 */
export function extractYouTubeVideoId(url: string): string | null {
  if (!url) return null;
  if (!/(?:youtube(?:-nocookie)?\.com|youtu\.be)/i.test(url)) return null;

  const pathMatch = /(?:youtube(?:-nocookie)?\.com\/(?:embed|shorts|live|v)\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/i.exec(url);
  if (pathMatch) return pathMatch[1];

  const watchMatch = /[?&]v=([a-zA-Z0-9_-]{11})(?:[&?]|$)/i.exec(url);
  if (watchMatch) return watchMatch[1];

  const fallbackMatch = /(?:embed\/)([a-zA-Z0-9_-]+)/i.exec(url);
  return fallbackMatch?.[1] ?? null;
}

function getAttr(attrs: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:(["'])(.*?)\\1|([^\\s"'=<>` + '`' + `]+))`, 'i').exec(attrs);
  return m ? (m[2] ?? m[3] ?? '') : '';
}

function formatCssDim(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return /^\d+(?:\.\d+)?$/.test(trimmed) ? `${trimmed}px` : escapeHtml(trimmed);
}

function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return /^(?:https?|mailto):/i.test(trimmed);
  }
  return !trimmed.startsWith('//') || /^\/\/[^/]/.test(trimmed);
}

/**
 * Replaces interactive <iframe> embeds (e.g. YouTube videos) with printable static
 * placeholders. Chromium's print compositor can hang indefinitely on out-of-process
 * iframes (OOPIF), and interactive embeds cannot play inside a PDF anyway.
 */
export function replaceEmbedIframes(html: string): string {
  return html.replace(
    /<iframe\b([^>]*?)(?:>(?:[\s\S]*?<\/iframe>)?|\/>)/gi,
    (fullMatch, attrsStr: string) => {
      const rawSrc = getAttr(attrsStr, 'src');
      if (!rawSrc) return fullMatch;

      let linkUrl = rawSrc;
      let thumbnailUrl = '';
      const videoId = extractYouTubeVideoId(rawSrc);
      if (videoId) {
        linkUrl = `https://www.youtube.com/watch?v=${videoId}`;
        const startMatch = /[?&](?:start|t)=([0-9]+)/i.exec(rawSrc);
        if (startMatch) linkUrl += `&t=${startMatch[1]}s`;
        thumbnailUrl = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
      }

      const title = getAttr(attrsStr, 'title') || (videoId ? 'YouTube Video' : 'Embedded Media');
      const w = formatCssDim(getAttr(attrsStr, 'width'), '100%');
      const h = formatCssDim(getAttr(attrsStr, 'height'), 'auto');
      const existingStyle = escapeHtml(getAttr(attrsStr, 'style'));
      const hrefAttr = isSafeLinkUrl(linkUrl) ? ` href="${escapeHtml(linkUrl)}" target="_blank"` : '';
      const displayUrl = escapeHtml(linkUrl);
      const safeTitle = escapeHtml(title);

      if (thumbnailUrl) {
        return (
          `<a class="marp-export-embed marp-export-youtube"${hrefAttr} style="display:inline-flex;position:relative;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;border-radius:8px;overflow:hidden;background:#1a1a1a;width:${w};max-width:100%;height:${h};min-height:160px;text-align:center;text-decoration:none;color:#ffffff;box-shadow:0 4px 16px rgba(0,0,0,0.25);${existingStyle}">` +
          `<img class="marp-export-thumb" src="${thumbnailUrl}" alt="${safeTitle}" style="position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;display:block;" crossorigin="anonymous" />` +
          `<div style="position:absolute;top:0;left:0;width:100%;height:100%;background:linear-gradient(to top, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0.2) 60%, rgba(0,0,0,0.4) 100%);pointer-events:none;"></div>` +
          `<div style="position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:68px;height:48px;background:#ff0000;border-radius:12px;color:#ffffff;font-size:24px;box-shadow:0 4px 12px rgba(0,0,0,0.4);margin:auto;">▶</div>` +
          `<div style="position:relative;z-index:2;width:100%;box-sizing:border-box;padding:8px 12px;display:flex;flex-direction:column;gap:2px;background:rgba(0,0,0,0.6);backdrop-filter:blur(4px);">` +
          `<div style="font-weight:600;font-size:0.9em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#ffffff;">${safeTitle}</div>` +
          `<div style="font-size:0.75em;color:#e0e0e0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${displayUrl}</div>` +
          `</div>` +
          `</a>`
        );
      }

      return (
        `<a class="marp-export-embed"${hrefAttr} style="display:inline-flex;flex-direction:column;align-items:center;justify-content:center;box-sizing:border-box;border:2px dashed rgba(128,128,128,0.4);border-radius:8px;background:rgba(0,0,0,0.04);padding:1.5em;width:${w};max-width:100%;height:${h};min-height:120px;text-align:center;text-decoration:none;color:inherit;${existingStyle}">` +
        `<div style="font-size:2em;line-height:1;margin-bottom:0.3em;opacity:0.8;">▶</div>` +
        `<div style="font-weight:600;font-size:0.95em;margin-bottom:0.3em;">${safeTitle}</div>` +
        `<div style="font-size:0.8em;color:#2980b9;text-decoration:underline;word-break:break-all;">${displayUrl}</div>` +
        `</a>`
      );
    },
  );
}

/**
 * Builds a standalone HTML document string with Marp's print CSS for webview printing.
 */
export function buildExportHtml(html: string, css: string, title?: string): string {
  const docTitle = escapeHtml(title || 'Marp Slide Deck');
  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const printableHtml = replaceEmbedIframes(html);
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${docTitle}</title>
  <style>
    ${safeCss}
  </style>
</head>
<body>
  ${printableHtml}
</body>
</html>`;
}
