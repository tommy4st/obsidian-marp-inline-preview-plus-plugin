import type { ImageQualityPreset } from './types';

export interface ImageOptimizationConfig {
  maxDimension: number;
  quality: number;
}

export const QUALITY_PRESETS: Record<
  Exclude<ImageQualityPreset, 'original'>,
  ImageOptimizationConfig
> = {
  high: { maxDimension: 3840, quality: 0.85 },
  medium: { maxDimension: 1920, quality: 0.8 },
  low: { maxDimension: 1280, quality: 0.7 },
};

export interface PrintPdfOptions {
  imageQuality?: ImageQualityPreset;
  timeoutMs?: number;
}

/**
 * Programmatically renders an HTML document inside an isolated Electron <webview>
 * and prints it to a PDF buffer using Chromium's native print engine.
 */
export async function printHtmlToPdf(
  fullHtml: string,
  options: PrintPdfOptions = {},
): Promise<Uint8Array> {
  const timeoutMs = options.timeoutMs ?? 60000;
  const qualityPreset = options.imageQuality ?? 'original';
  const optimization =
    qualityPreset !== 'original' ? QUALITY_PRESETS[qualityPreset] : null;

  // @ts-expect-error webview tag is provided by Electron in Obsidian Desktop
  const webview: HTMLElement & {
    executeJavaScript(code: string): Promise<unknown>;
    printToPDF(options: Record<string, unknown>): Promise<Buffer | Uint8Array>;
  } = document.createElement('webview');

  webview.setAttribute('src', 'app://obsidian.md/help.html');
  webview.style.cssText =
    'position:fixed;top:-9999px;left:-9999px;width:1280px;height:720px;visibility:hidden;pointer-events:none;';

  document.body.appendChild(webview);

  let overallTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanupInit: (() => void) | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    overallTimer = setTimeout(() => {
      reject(new Error(`PDF export timed out after ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);
  });

  const printTask = (async (): Promise<Uint8Array> => {
    // Wait for the webview to complete its initial about/app load
    await new Promise<void>((resolve, reject) => {
      let initTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for webview to initialize'));
      }, 15000);

      const onDomReady = () => {
        cleanup();
        resolve();
      };

      const onFail = (e: unknown) => {
        cleanup();
        const msg = (e as { errorDescription?: string })?.errorDescription ?? 'unknown error';
        reject(new Error(`Webview failed to load: ${msg}`));
      };

      const cleanup = () => {
        if (initTimer) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        webview.removeEventListener('dom-ready', onDomReady);
        webview.removeEventListener('did-fail-load', onFail);
        if (cleanupInit === cleanup) cleanupInit = null;
      };
      cleanupInit = cleanup;

      webview.addEventListener('dom-ready', onDomReady);
      webview.addEventListener('did-fail-load', onFail);
    });

    // Write the document HTML
    await webview.executeJavaScript(`
      document.open();
      document.write(${JSON.stringify(fullHtml)});
      document.close();
    `);

    // Wait for initial images and fonts to finish loading (bounded by 6s timeout)
    await webview.executeJavaScript(`
      Promise.race([
        Promise.all([
          document.fonts ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 4000))]) : Promise.resolve(),
          ...Array.from(document.images).map(img =>
            img.complete ? Promise.resolve() : new Promise(r => {
              img.onload = r;
              img.onerror = r;
              setTimeout(r, 4000);
            })
          )
        ]),
        new Promise(r => setTimeout(r, 6000))
      ])
    `);

    // Perform in-webview pre-print image optimization if requested
    if (optimization) {
      await webview.executeJavaScript(`
        (async () => {
          const maxDim = ${optimization.maxDimension};
          const quality = ${optimization.quality};
          const skip = (src) =>
            !src || src.startsWith('data:image/svg') || /\\.svg([?#].*)?$/i.test(src) || src.includes('img.youtube.com');

          // Downscale + JPEG re-encode. Images with any transparency stay PNG
          // (and only when downscaled), since JPEG turns transparent pixels black.
          function encode(img) {
            const w = img.naturalWidth;
            const h = img.naturalHeight;
            if (!w || !h) return null;
            const scale = Math.min(1, maxDim / Math.max(w, h));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            try {
              const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] < 255) return scale < 1 ? canvas.toDataURL('image/png') : null;
              }
              return canvas.toDataURL('image/jpeg', quality);
            } catch (e) {
              return null; // tainted canvas: keep the original image
            }
          }

          // 1. Optimize <img> elements
          for (const img of Array.from(document.querySelectorAll('img'))) {
            if (skip(img.src)) continue;
            if (img.src.startsWith('data:image/jpeg') && Math.max(img.naturalWidth, img.naturalHeight) <= maxDim) continue;
            const url = encode(img);
            if (url) img.src = url;
          }

          // 2. Optimize background images (Marp ![bg] syntax)
          for (const el of Array.from(document.querySelectorAll('[style*="background-image"], [data-background-image]'))) {
            const rawAttr = el.getAttribute('style') || el.getAttribute('data-background-image') || '';
            const match = /url\\((['"]?)(.*?)\\1\\)/i.exec(rawAttr);
            if (!match || skip(match[2]) || match[2].startsWith('data:image/jpeg')) continue;
            const temp = new Image();
            temp.crossOrigin = 'anonymous';
            const loaded = await Promise.race([
              new Promise((r) => {
                temp.onload = () => r(true);
                temp.onerror = () => r(false);
                temp.src = match[2];
              }),
              new Promise((r) => setTimeout(() => r(false), 3000)),
            ]);
            const url = loaded ? encode(temp) : null;
            if (url) el.style.backgroundImage = 'url("' + url + '")';
          }

          // Ensure updated images have settled
          await Promise.race([
            Promise.all(
              Array.from(document.images).map(img =>
                img.complete ? Promise.resolve() : new Promise(r => { img.onload = r; img.onerror = r; setTimeout(r, 2000); })
              )
            ),
            new Promise(r => setTimeout(r, 3000))
          ]);
        })()
      `);
    }

    // Ensure fonts and layouts are settled
    await webview.executeJavaScript(`
      Promise.race([
        document.fonts ? document.fonts.ready : Promise.resolve(),
        new Promise(r => setTimeout(r, 3000))
      ])
    `);

    // Stop all background network streams / media buffering before print
    await webview.executeJavaScript(`
      try { window.stop(); } catch (e) {}
    `);
    await new Promise((r) => setTimeout(r, 150));

    // Print to PDF with Chromium's print engine
    const buffer = await webview.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });

    return new Uint8Array(buffer);
  })();

  // Prevent unhandled rejections if timeoutPromise wins while printTask is still unwinding.
  printTask.catch(() => {});

  try {
    return await Promise.race([printTask, timeoutPromise]);
  } finally {
    (cleanupInit as (() => void) | null)?.();
    if (overallTimer) {
      clearTimeout(overallTimer);
      overallTimer = null;
    }
    webview.remove();
  }
}
