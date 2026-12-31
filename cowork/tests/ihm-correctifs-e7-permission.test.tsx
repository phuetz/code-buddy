/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — recette du 11/10/2026, DEF-10 : l'étiquette « Default » de l'en-tête de
 * conversation était en text-blue-400 (#60a5fa, 2,54:1 sur fond clair) et en anglais
 * dans l'interface française.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { PermissionModeSelector } from '../src/renderer/components/PermissionModeSelector';

afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const RAW_PALETTE = /\b(text|bg)-(blue|green|yellow|orange|red|zinc)-\d{2,3}\b/;
const MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'] as const;

describe('DEF-10 — sélecteur de mode de permission', () => {
  it.each(['fr', 'en', 'zh'])('%s : libellés et infobulle dans la langue active, couleurs sur les jetons du thème', async (lng) => {
    await i18n.changeLanguage(lng);
    render(<PermissionModeSelector currentMode="default" onModeChange={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: i18n.t('shell.topbar.modes.default') });
    expect(trigger.getAttribute('title')).toBe(i18n.t('shell.topbar.permissionTitle', { mode: i18n.t('shell.topbar.modes.default') }));
    expect(trigger.className).not.toMatch(RAW_PALETTE);
    expect(trigger.className).toMatch(/\btext-info\b/);
    fireEvent.click(trigger);
    const menuText = document.body.textContent ?? '';
    for (const mode of MODES) {
      expect(menuText).toContain(i18n.t(`shell.topbar.modes.${mode}`));
      expect(menuText).toContain(i18n.t(`shell.topbar.modeHelp.${mode}`));
    }
    if (lng !== 'en') expect(menuText).not.toMatch(/\b(Default|Accept Edits|Plan Mode|Full Auto)\b/);
    for (const el of Array.from(document.querySelectorAll('[class]'))) {
      expect(el.getAttribute('class') ?? '').not.toMatch(RAW_PALETTE);
    }
  });

  it('les cinq couleurs sémantiques passent AA sur la surface de chaque thème à surface opaque', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/styles/globals.css'), 'utf8');
    const lum = (hex: string) => {
      const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const blocks = css.split('}').filter((block) => /--color-surface:\s*#[0-9a-fA-F]{6}/.test(block) && /--color-info:\s*#/.test(block));
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    const failures: string[] = [];
    for (const block of blocks) {
      const surface = /--color-surface:\s*(#[0-9a-fA-F]{6})/.exec(block)![1];
      for (const token of ['info', 'success', 'warning', 'accent', 'error']) {
        const color = new RegExp(`--color-${token}:\\s*(#[0-9a-fA-F]{6})`).exec(block)?.[1];
        if (color && ratio(color, surface) < 4.5) failures.push(`${token} ${color} sur ${surface} = ${ratio(color, surface).toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
