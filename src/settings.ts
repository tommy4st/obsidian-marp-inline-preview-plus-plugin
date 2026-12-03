import { App, PluginSettingTab, Setting } from 'obsidian';
import type MarpInlinePreviewPlugin from './main';
import { IMAGE_QUALITY_OPTIONS, type ImageQualityPreset } from './export/types';

export type EditPreviewMaxWidth = 'editor' | '800px' | '1000px' | 'full' | 'custom';
export type EditPreviewPosition = 'before-divider' | 'after-divider' | 'top';

export interface MarpSettings {
  editPreview: boolean;
  editPreviewPosition: EditPreviewPosition;
  editPreviewMaxWidth: EditPreviewMaxWidth;
  customEditPreviewWidth: string;
  limitEditPreviewWidth?: boolean;
  readingPreview: boolean;
  math: 'katex' | 'off';
  allowHtml: boolean;
  exportIncludeNotes: boolean;
  exportOpenAfter: boolean;
  exportImageQuality: ImageQualityPreset;
  autoOpenPresenterView: boolean;
  showViewHeaderButton: boolean;
  laserTrailMs: number;
}

export const DEFAULT_SETTINGS: MarpSettings = {
  editPreview: true,
  editPreviewPosition: 'before-divider',
  editPreviewMaxWidth: 'editor',
  customEditPreviewWidth: '800px',
  readingPreview: true,
  math: 'katex',
  allowHtml: false,
  exportIncludeNotes: false,
  exportOpenAfter: true,
  exportImageQuality: 'medium',
  autoOpenPresenterView: false,
  showViewHeaderButton: true,
  laserTrailMs: 700,
};

/** CSS max-width for edit-mode previews; '' falls back to the editor line width. */
export function editPreviewWidth({ editPreviewMaxWidth: w, customEditPreviewWidth }: MarpSettings): string {
  if (w === 'custom') return customEditPreviewWidth?.trim() ?? '';
  if (w === 'full') return '100%';
  return w === 'editor' ? '' : w;
}

type BooleanKeys<T> = { [K in keyof T]-?: [T[K]] extends [boolean] ? K : never }[keyof T];
type StringKeys<T> = { [K in keyof T]-?: [T[K]] extends [string] ? K : never }[keyof T];

export class MarpSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: MarpInlinePreviewPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const { settings } = this.plugin;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Marp Inline Preview' });
    containerEl.createEl('p', {
      text: 'Only files with `marp: true` in their YAML frontmatter are processed.',
    });

    const addToggle = (name: string, desc: string, key: BooleanKeys<MarpSettings>, after?: () => void) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(settings[key]).onChange(async (v) => {
            settings[key] = v;
            await this.plugin.saveSettings();
            after?.();
          }),
        );

    const addDropdown = <K extends StringKeys<MarpSettings>>(
      name: string,
      desc: string,
      key: K,
      options: ReadonlyArray<readonly [MarpSettings[K], string]>,
      after?: (value: MarpSettings[K]) => void,
    ) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addDropdown((d) => {
          options.forEach(([val, label]) => d.addOption(val, label));
          d.setValue(settings[key]).onChange(async (v) => {
            const val = v as MarpSettings[K];
            settings[key] = val;
            await this.plugin.saveSettings();
            after?.(val);
          });
        });

    addToggle('Inline preview in edit mode', 'Show slide previews directly in the editor.', 'editPreview', () =>
      this.plugin.refreshActiveEditors(),
    );

    addDropdown(
      'Preview slide position',
      'Where to position slide previews relative to slide content and dividers in edit mode.',
      'editPreviewPosition',
      [
        ['before-divider', 'Before divider (bottom of slide)'],
        ['after-divider', 'After divider (below divider line)'],
        ['top', 'Top of slide (above slide content)'],
      ],
      () => this.plugin.refreshActiveEditors(),
    );

    let customSetting!: Setting;
    addDropdown(
      'Preview slide maximum width',
      'Maximum width of preview slides in edit mode.',
      'editPreviewMaxWidth',
      [
        ['editor', 'Match editor line width (default)'],
        ['800px', '800px'],
        ['1000px', '1000px'],
        ['full', 'Full width (100%)'],
        ['custom', 'Custom width...'],
      ],
      (v) => {
        customSetting.settingEl.style.display = v === 'custom' ? '' : 'none';
        this.plugin.refreshActiveEditors();
      },
    );

    customSetting = new Setting(containerEl)
      .setName('Custom maximum width')
      .setDesc('Specify any CSS width (e.g. 850px, 50rem, 75%).')
      .addText((text) =>
        text
          .setPlaceholder('e.g. 850px')
          .setValue(settings.customEditPreviewWidth)
          .onChange(async (v) => {
            settings.customEditPreviewWidth = v;
            await this.plugin.saveSettings();
            this.plugin.refreshActiveEditors();
          }),
      );
    customSetting.settingEl.style.display = settings.editPreviewMaxWidth === 'custom' ? '' : 'none';

    addToggle(
      'Full preview in reading mode',
      'Replace the rendered markdown with the full Marp deck.',
      'readingPreview',
      () => this.plugin.refreshActiveReadingViews(),
    );

    addDropdown(
      'Math rendering',
      'KaTeX is bundled. Disable to skip math entirely.',
      'math',
      [
        ['katex', 'KaTeX'],
        ['off', 'Off'],
      ],
      () => this.plugin.rebuildEngine(),
    );

    addToggle(
      'Allow HTML',
      'Render raw HTML in slides (e.g. YouTube <iframe> embeds, like `marp --html`). Off by default: only Marp safe tags are kept. Scripts in slides are blocked by CSP.',
      'allowHtml',
      () => this.plugin.rebuildEngine(),
    );

    containerEl.createEl('h3', { text: 'PDF Export' });

    addToggle(
      'Include presenter notes',
      'Add presenter notes as PDF sticky note annotations by default.',
      'exportIncludeNotes',
    );
    addToggle(
      'Open PDF after export',
      'Open the exported PDF in Obsidian by default after completion.',
      'exportOpenAfter',
    );
    addDropdown(
      'Default image quality / DPI',
      'Optimize raster image resolution and compression to reduce PDF file size.',
      'exportImageQuality',
      IMAGE_QUALITY_OPTIONS,
    );

    containerEl.createEl('h3', { text: 'Presentation' });

    addToggle(
      'Auto-open presenter view',
      'Automatically open the Presenter View in an Obsidian tab when starting a presentation.',
      'autoOpenPresenterView',
    );
    addToggle(
      'Show presentation button in note header',
      'Show a button next to the reading/editing switcher to start the presentation.',
      'showViewHeaderButton',
      () => this.plugin.headerActions?.updateAll(),
    );

    new Setting(containerEl)
      .setName('Laser pointer trail length')
      .setDesc('How long the laser trail stays visible, in milliseconds. Applies to the next presentation.')
      .addSlider((s) =>
        s
          .setLimits(100, 3000, 100)
          .setDynamicTooltip()
          .setValue(settings.laserTrailMs)
          .onChange(async (v) => {
            settings.laserTrailMs = v;
            await this.plugin.saveSettings();
          }),
      );
  }
}
