import { describe, it, expect } from 'vitest';
import { buildExportHtml, escapeHtml } from '../src/export/template';

describe('buildExportHtml', () => {
  const dummyHtml = '<div class="marpit"><svg>Slide 1</svg><svg>Slide 2</svg></div>';
  const dummyCss = '@page { size: 1280px 720px; } section { color: red; }';

  it('renders complete standalone HTML with title, css, and html', () => {
    const html = buildExportHtml(dummyHtml, dummyCss, 'Test Deck & Presentation');
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>Test Deck &amp; Presentation</title>');
    expect(html).toContain(dummyCss);
    expect(html).toContain(dummyHtml);
  });

  it('uses default title when title is omitted', () => {
    const html = buildExportHtml(dummyHtml, dummyCss);
    expect(html).toContain('<title>Marp Slide Deck</title>');
  });

  it('properly escapes malicious titles', () => {
    const html = buildExportHtml(dummyHtml, dummyCss, '<script>alert(1)</script> & "fun"');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;fun&quot;');
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  it('escapeHtml escapes all HTML entities', () => {
    expect(escapeHtml('<div class="a" id=\'b\'>&</div>')).toBe(
      '&lt;div class=&quot;a&quot; id=&#39;b&#39;&gt;&amp;&lt;/div&gt;',
    );
  });

  it('replaces YouTube iframes with static printable cards', () => {
    const iframeHtml = '<section><iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/OGC5UDWea54" title="Video" allowfullscreen></iframe></section>';
    const html = buildExportHtml(iframeHtml, dummyCss);
    expect(html).not.toContain('<iframe');
    expect(html).toContain('marp-export-embed');
    expect(html).toContain('https://www.youtube.com/watch?v=OGC5UDWea54');
    expect(html).toContain('Video');
    expect(html).toContain('https://img.youtube.com/vi/OGC5UDWea54/hqdefault.jpg');
  });

  it('handles YouTube URLs with ?si= tracking parameters correctly', () => {
    const iframeHtml = '<section><iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/OGC5UDWea54?si=jySWwL7Jmspx1-Sp" title="Video" allowfullscreen></iframe></section>';
    const html = buildExportHtml(iframeHtml, dummyCss);
    expect(html).not.toContain('<iframe');
    expect(html).toContain('https://www.youtube.com/watch?v=OGC5UDWea54');
    expect(html).toContain('https://img.youtube.com/vi/OGC5UDWea54/hqdefault.jpg');
    expect(html).toContain('<img class="marp-export-thumb"');
  });

  it('replaces other iframes with generic media cards', () => {
    const iframeHtml = '<section><iframe src="https://example.com/embed/123"></iframe></section>';
    const html = buildExportHtml(iframeHtml, dummyCss);
    expect(html).not.toContain('<iframe');
    expect(html).toContain('class="marp-export-embed"');
    expect(html).toContain('https://example.com/embed/123');
  });

  it('neutralizes </style> breakout, escapes iframe attrs, handles unquoted/empty dims, and blocks javascript: hrefs', () => {
    const evilCss = 'section { color: red; }</style><script>alert(1)</script><style>';
    const evilIframe =
      '<iframe src="javascript:alert(1)" width="" height=315 style=\'color:red" onclick="alert(1)\'></iframe>';
    const html = buildExportHtml(evilIframe, evilCss);
    expect(html).not.toContain('</style><script>');
    expect(html).toContain('<\\/style>');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('onclick="alert(1)"');
    expect(html).toContain('width:100%');
    expect(html).toContain('height:315px');
  });
});
