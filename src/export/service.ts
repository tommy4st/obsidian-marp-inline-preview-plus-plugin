import { Notice, TFile, normalizePath } from 'obsidian';
import type MarpInlinePreviewPlugin from '../main';
import { renderDeck, resolveThemeAndMd } from '../marp/themes';
import { buildExportHtml } from './template';
import { printHtmlToPdf } from './printer';
import { annotatePdfNotes } from './notes';
import { ExportPdfModal } from './exportModal';
import type { PdfExportOptions } from './types';

export function openPdfExportModal(plugin: MarpInlinePreviewPlugin, file: TFile): void {
  const defaultTargetPath = file.path.replace(/\.md$/i, '.pdf');
  new ExportPdfModal(plugin, defaultTargetPath, (options) => exportDeckToPdf(plugin, file, options)).open();
}

export async function exportDeckToPdf(
  plugin: MarpInlinePreviewPlugin,
  file: TFile,
  options: PdfExportOptions,
): Promise<void> {
  const { app } = plugin;
  const notice = new Notice('Exporting Marp PDF...', 0);

  try {
    const src = await app.vault.cachedRead(file);
    const fmCache = app.metadataCache.getFileCache(file)?.frontmatter;
    const md = await resolveThemeAndMd(plugin.themes, file, src, fmCache);
    const deck = renderDeck(app, plugin.engine, file, md);

    const title = typeof fmCache?.title === 'string' ? fmCache.title : file.basename;
    const author = typeof fmCache?.author === 'string' ? fmCache.author : undefined;

    // 1. Build printable HTML payload (same container Marp's non-array render emits)
    const html = `<div class="marp-inline-preview">${deck.slides.join('')}</div>`;
    const printPayload = buildExportHtml(html, deck.css, title);

    // 2. Print to vector PDF via offscreen webview with image optimization
    let pdfBytes = await printHtmlToPdf(printPayload, {
      imageQuality: options.imageQuality,
    });

    // 3. Post-process with pdf-lib for presenter notes and/or PDF metadata
    if (options.includeNotes || title || author) {
      pdfBytes = await annotatePdfNotes(pdfBytes, options.includeNotes ? deck.comments : [], { title, author });
    }

    // 4. Save to vault
    const targetPath = normalizePath(options.targetPath);
    if (targetPath.split('/').includes('..')) {
      throw new Error('Invalid output path: parent directory traversal ("..") is not allowed.');
    }
    const existingFile = app.vault.getAbstractFileByPath(targetPath);
    if (existingFile && !(existingFile instanceof TFile)) {
      throw new Error(`Output path points to an existing folder: ${targetPath}`);
    }
    const arrayBuffer = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;

    if (existingFile instanceof TFile) {
      await app.vault.modifyBinary(existingFile, arrayBuffer);
    } else {
      const dir = targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/')) : '';
      if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
      await app.vault.createBinary(targetPath, arrayBuffer);
    }

    notice.hide();
    new Notice(`Successfully exported PDF: ${targetPath}`, 5000);

    // 5. Optionally open the generated PDF
    if (options.openAfterExport) {
      const createdFile = app.vault.getAbstractFileByPath(targetPath);
      if (createdFile instanceof TFile) {
        await app.workspace.getLeaf('tab').openFile(createdFile);
      }
    }
  } catch (err) {
    notice.hide();
    throw err;
  }
}
