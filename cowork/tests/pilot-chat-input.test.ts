/**
 * The pilot must type into the composer the shell actually shows. Since
 * NewShell slice 3 the landing screen is HomeView (`home-input`); the pilot
 * still only knew `welcome-prompt-input` and `chat-prompt-input`, so
 * `pilot.chat()` timed out on a freshly opened Cowork (real run 21/11). Cowork
 * also reopens the last view, which may have no composer at all (Fleet), and
 * a reply that is just the marker word was dropped because the prompt
 * contains it (« COWORKOK » shown after 4 min 31 s, pilot timed out).
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain ESM module without type declarations
import { CoworkPilot } from '../pilot/pilot-core.mjs';

function fakePage(initiallyVisible: string | null, texts: string[] = ['PILOTOK']) {
  const state = { visible: initiallyVisible };
  const filled: string[] = [];
  const clicked: string[] = [];
  const page = {
    getByTestId(id: string) {
      return {
        count: async () => (id === state.visible ? 1 : 0),
        isVisible: async () => id === state.visible || (id === 'rail-home' && state.visible === null),
        click: async () => {
          clicked.push(id);
          if (id === 'rail-home') state.visible = 'home-input';
        },
        waitFor: async () => {},
        fill: async () => {
          filled.push(id);
        },
        press: async () => {},
      };
    },
    getByText() {
      return {
        first: () => ({ waitFor: async () => {} }),
        allInnerTexts: async () => texts,
      };
    },
    waitForTimeout: async () => {},
  };
  return { page, filled, clicked };
}

async function chatOn(initiallyVisible: string | null) {
  const fake = fakePage(initiallyVisible);
  const pilot = new CoworkPilot({ log: () => {} });
  pilot.page = fake.page;
  const result = await pilot.chat('Reply with PILOT then OK', { marker: /PILOTOK/, timeoutMs: 1000 });
  return { ...fake, result };
}

describe('CoworkPilot.chat composer', () => {
  it.each(['home-input', 'welcome-prompt-input', 'chat-prompt-input'])(
    'types into the visible %s composer',
    async (testId) => {
      const { filled, clicked, result } = await chatOn(testId);
      expect(filled).toEqual([testId]);
      expect(clicked).toEqual([]);
      expect(result.reply).toBe('PILOTOK');
    },
  );

  it('goes back Home when the reopened view has no composer', async () => {
    const { filled, clicked } = await chatOn(null);
    expect(clicked).toEqual(['rail-home']);
    expect(filled).toEqual(['home-input']);
  });
});

describe('CoworkPilot.chat marker', () => {
  // Texts read over CDP on the real thread (21/11): breadcrumb, header, reply.
  const prompt = 'Réponds uniquement par le mot : COWORKOK';

  it('keeps a reply that is only the marker word contained in the prompt', async () => {
    const { page } = fakePage('home-input', [prompt, prompt, 'Réponds uniquement par le mot : CO…', 'COWORKOK']);
    const pilot = new CoworkPilot({ log: () => {} });
    pilot.page = page;
    const result = await pilot.chat(prompt, { marker: /COWORKOK/, timeoutMs: 1000 });
    expect(result.reply).toBe('COWORKOK');
  });

  it('ignores every echo of the prompt, a bubble with its timestamp included', async () => {
    const { page } = fakePage('home-input', [prompt, `${prompt}\n10:42`, 'Réponds uniquement par le mot : COWORK…']);
    const pilot = new CoworkPilot({ log: () => {} });
    pilot.page = page;
    await expect(pilot.chat(prompt, { marker: /COWORK/, timeoutMs: 50 })).rejects.toThrow(/no reply/);
  });
});
