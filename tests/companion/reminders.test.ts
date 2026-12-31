import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { whenRemindersPersisted } from '../../src/companion/reminders.js';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  addReminder,
  listReminders,
  removeReminder,
  isDue,
  markFired,
  markDone,
  matchAck,
  openAck,
  pendingAcks,
  resetAcks,
  parseVoiceReminder,
  type Reminder,
} from '../../src/companion/reminders.js';

let dir: string;
let counter = 0;

beforeEach(() => {
  dir = path.join(os.tmpdir(), `cb-rem-${process.pid}-${counter++}`);
  process.env.CODEBUDDY_REMINDERS_FILE = path.join(dir, 'reminders.json');
  process.env.CODEBUDDY_REMINDER_LOG_FILE = path.join(dir, 'reminder-log.jsonl');
  process.env.CODEBUDDY_REMINDER_ACK_WINDOW_MS = '300000';
  resetAcks();
});
afterEach(async () => {
  // Let the fire-and-forget reminder mirrors land before removing their dir (ENOTEMPTY on Windows).
  await whenRemindersPersisted();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  delete process.env.CODEBUDDY_REMINDERS_FILE;
  delete process.env.CODEBUDDY_REMINDER_LOG_FILE;
  delete process.env.CODEBUDDY_REMINDER_ACK_WINDOW_MS;
});

describe('reminders — store', () => {
  it('adds, lists, removes', async () => {
    const r = await addReminder({ label: 'médicaments', time: '09:00' });
    expect(r.id).toMatch(/^r-/);
    expect((await listReminders())[0]?.label).toBe('médicaments');
    expect(await removeReminder(r.id)).toBe(true);
    expect(await listReminders()).toHaveLength(0);
  });

  it('rejects an invalid time', async () => {
    await expect(addReminder({ label: 'x', time: '25:00' })).rejects.toThrow();
  });

  it('treats a corrupt store as absent, warns once, and rebuilds it on write (MEM1)', async () => {
    const file = process.env.CODEBUDDY_REMINDERS_FILE!;
    await mkdir(dir, { recursive: true });
    await writeFile(
      file,
      JSON.stringify(
        [
          {
            id: 'r-meds',
            label: 'médicaments',
            time: '09:00',
            enabled: true,
            createdAt: '2026-06-26T00:00:00.000Z',
          },
          {
            id: 'r-train',
            label: 'train',
            time: '18:00',
            enabled: true,
            createdAt: '2026-06-26T00:00:00.000Z',
          },
        ],
        null,
        2
      ),
      'utf8'
    );
    await writeFile(file, '{this is not json', 'utf8');

    await expect(listReminders()).resolves.toEqual([]);
    await expect(addReminder({ label: 'nouveau', time: '10:00' })).resolves.toMatchObject({ label: 'nouveau' });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([
      expect.objectContaining({ label: 'nouveau' }),
    ]);
  });

  it('treats an existing empty store as absent and rebuilds it on write (MEM1)', async () => {
    const file = process.env.CODEBUDDY_REMINDERS_FILE!;
    await mkdir(dir, { recursive: true });
    await writeFile(file, '', 'utf8');

    await expect(listReminders()).resolves.toEqual([]);
    await expect(addReminder({ label: 'nouveau', time: '10:00' })).resolves.toMatchObject({ label: 'nouveau' });
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([
      expect.objectContaining({ label: 'nouveau' }),
    ]);
  });
});

describe('reminders — isDue (once per occurrence)', () => {
  const base: Reminder = {
    id: 'r1',
    label: 'meds',
    time: '09:00',
    enabled: true,
    createdAt: '2026-06-26T00:00:00.000Z',
  };
  it('is due at/after the time, not before', () => {
    expect(isDue(base, new Date('2026-06-26T08:59:00'))).toBe(false);
    expect(isDue(base, new Date('2026-06-26T09:00:30'))).toBe(true);
  });
  it('respects day-of-week filter', () => {
    const friOnly = { ...base, days: [5] }; // 2026-06-26 is a Friday
    expect(isDue(friOnly, new Date('2026-06-26T09:01:00'))).toBe(true);
    expect(isDue(friOnly, new Date('2026-06-27T09:01:00'))).toBe(false); // Saturday
  });
  it('does not re-fire the same occurrence once fired', () => {
    const fired = { ...base, lastFiredAt: '2026-06-26T09:00:10' };
    expect(isDue(fired, new Date('2026-06-26T09:05:00'))).toBe(false);
    // …but the next day it's due again.
    expect(isDue(fired, new Date('2026-06-27T09:05:00'))).toBe(true);
  });
  it('disabled is never due', () => {
    expect(isDue({ ...base, enabled: false }, new Date('2026-06-26T09:05:00'))).toBe(false);
  });
});

describe('reminders — matchAck (the safety-critical bind)', () => {
  it('binds an explicit done-phrase ONLY when a reminder is pending in-window', () => {
    const now = 1_000_000;
    // No pending → even an explicit "c'est fait" binds nothing.
    expect(matchAck("c'est fait", now)).toBeNull();
    openAck({ id: 'r1', label: 'meds' }, now);
    expect(matchAck("c'est fait", now)).toBe('r1');
    expect(matchAck("j'ai pris mes médicaments", now)).toBe('r1');
  });

  it('does NOT bind ambient speech / lookalike affirmations (the dangerous false positives)', () => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'meds' }, now);
    // Each of these was said WHILE a reminder is pending — none may mark it done.
    for (const ambient of [
      'il fait beau aujourd’hui',
      'on a pris le train ce matin',
      'oui il fait beau',
      "c'est parfait",
      'voilà il fait beau',
      "c'est bon",
      "j'ai pris mes clés",
      'tu as pris du bon temps',
      // First-person "j'ai pris le <noun>" is NOT a dose ack — the bare article
      // must not bind when a real object follows (regression guard).
      "j'ai pris le train",
      "j'ai pris le métro ce matin",
      "j'ai pris la voiture",
      "j'ai pris le bus pour rentrer",
      // A courtesy tail is only accepted after a TERMINAL done-phrase; a real object still blocks.
      "j'ai pris le train merci",
      "je l'ai pris en photo",
      "je les ai pris en photo merci",
      "je les ai pris dans le placard",
    ]) {
      expect(matchAck(ambient, now), ambient).toBeNull();
    }
  });

  it('binds the real done-phrases', () => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'meds' }, now);
    for (const done of [
      "c'est fait",
      "j'ai pris",
      "j'ai pris mes médicaments",
      "j'ai bien pris mes comprimés",
      "j'ai pris le comprimé",
      "je l'ai pris",
      // Elided object at the end still binds ("I took it/the [dose]").
      "j'ai pris le",
      "j'ai pris ça",
      'done',
      // 25/11/2026: Patrice answered the 20:00 reminder on Telegram with this exact message and
      // Lisa kept nagging — courtesy words after the done-phrase must not block the ack.
      'Je les ai pris merci chérie',
      "je les ai pris, merci Lisa",
      "j'ai pris merci",
      "j'ai pris ça, merci ma chérie !",
      'je les ai bien pris 😘',
      "je l'ai pris ok",
      'je les ai pris',
      'j’ai pris mes médicaments',
      'Je les ai pris merci chérie ❤️',
    ]) {
      expect(matchAck(done, now), done).toBe('r1');
    }
  });

  it.each([
    'est-ce que je les ai pris ?',
    'est ce que je les ai pris',
    'je les ai pris ?',
    'je sais plus si je les ai pris',
    'je ne sais pas si je les ai pris',
    'je crois pas que je les ai pris',
    'tu crois que je les ai pris ?',
    'je pense que je les ai pris',
    "je l'ai pris ?",
    "j'ai pris ?",
    "est-ce que j'ai pris mes médicaments",
    "j'ai pris mes médicaments ?",
    "je ne sais pas si j'ai pris mes médicaments",
    "je crois pas que j'ai pris mes médicaments",
    "est-ce que c'est fait ?",
    "c'est fait ?",
    "tu penses que c'est fait",
    "on se demande si c'est fait",
    "est-ce que c'est pris",
    "c'est pris ?",
    "je ne sais pas si c'est pris",
    "je crois pas que c'est pris",
    "c'est pris en charge par la sécu",
    "c'est fait pour le train",
    "c'est fait ou pas",
    'je les ai prismon amour',
    "j'les ai prises ?",
    'je sais pas si je les ai déjà prises',
    "je crois que je l'ai prise merci mon amour",
  ])('does not bind an uncertain or unrelated statement: %s', (phrase) => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'meds' }, now);
    expect(matchAck(phrase, now)).toBeNull();
  });

  it.each([
    'je les ai déjà pris',
    "j'les ai pris",
    'je les ai prises',
    "je l'ai prise",
    'je les ai pris 🙏🏻',
    'Je les ai pris merci chérie 🙏🏻',
    'je les ai pris merci mon amour',
    'oui je les ai pris',
    "c'est bon je les ai pris",
    "Lisa, j'ai pris mes gouttes du soir",
    "c'est fait merci",
    "c'est pris",
  ])('binds an explicit acknowledgement: %s', (phrase) => {
    // An evening reminder, so "mes gouttes du soir" names the pending dose in any time zone.
    const now = new Date(2026, 10, 26, 20, 0).getTime();
    openAck({ id: 'r1', label: 'meds' }, now);
    expect(matchAck(phrase, now)).toBe('r1');
  });

  it('rejects a long courtesy tail with an unrelated last word in under 50 ms', () => {
    // A synchronous regex regression would block Vitest's own timeout.
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '-e', `
        const { matchAck, openAck, whenRemindersPersisted } = await import(process.argv[1]);
        const now = 1_000_000;
        openAck({ id: 'r1', label: 'meds' }, now);
        const text = "j'ai pris" + "  merci".repeat(40) + " x";
        const start = performance.now();
        const id = matchAck(text, now);
        const elapsedMs = performance.now() - start;
        await whenRemindersPersisted();
        process.stdout.write(JSON.stringify({ id, elapsedMs }));
      `, new URL('../../src/companion/reminders.ts', import.meta.url).href],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const { id, elapsedMs } = JSON.parse(result.stdout);
    expect(id).toBeNull();
    expect(elapsedMs).toBeLessThan(50);
  });

  // 26/11/2026, reprise 2: the grammar is closed. Only a whole affirmation binds, so every
  // trailing doubt, negation, contrast or time adverb leaves the reminder pending.
  it.each([
    // Revue Gemini on 089b9e531 (false positives).
    "j'ai pris mes médicaments ou pas",
    "j'ai pris mes gouttes tu crois",
    "j'ai pris mes cachets ce matin ou pas",
    "c'est fait pour les médicaments ou pas",
    "j'ai pris mes médicaments hier mais pas aujourd'hui",
    "j'ai pris mes cachets ce matin mais pas ceux du soir",
    "j'ai pris mes médicaments non en fait j'ai oublié",
    "j'ai pris mes pilules enfin non pas encore",
    "c'est fait pour les médicaments non j'ai confondu",
    // Revue Gemini on 089b9e531 (already refused, kept as guards).
    "est-ce que j'ai bien pris mes cachets",
    'ai-je pris mes médicaments',
    "dis Lisa j'ai pris mes comprimés",
    'je les ai pris ou pas',
    'je les ai déjà pris ou pas',
    "tu sais si j'ai pris mon traitement",
    'je me demande si je les ai pris',
    "j'ai l'impression que je les ai pris",
    "il me semble que c'est fait",
    'je suis pas sûr de les avoir pris',
    "pas sûr que j'aie pris mes cachets",
    'peut-être que je les ai pris',
    "j'ai peut-être pris mes médicaments",
    'je vais les prendre',
    'je les ai pas pris',
    "j'les ai pas pris",
    "j'ai pas pris mes médicaments",
    "non c'est pas fait",
    'je les ai pris hier',
    'je dois prendre mes médicaments',
    'faut que je les prenne',
    'non je les ai pas pris merci chérie',
    'pas encore pris',
    "c'est pas encore fait",
    // Contre-vérification of 6ab168f47 (section B).
    'je ne les ai pas pris',
    "je ne l'ai pas pris",
    "j'ai pas pris",
    'je les ai oubliés',
    'tu les as pris ?',
    'je les prendrai',
    "je les ai pris hier mais pas aujourd'hui",
    'je les ai pris non',
    'je les ai pris merci mais pas celui du soir',
    "j'ai pris merci mais non en fait",
    // New spoken French, STT transcripts without punctuation.
    "j'ai pris mes médicaments hein",
    "j'ai pris mes cachets je crois",
    "j'ai pris mes gouttes normalement",
    "j'ai pris mes comprimés enfin je pense",
    "j'ai pris mes médicaments sauf celui de midi",
    "j'ai pris mes cachets à moitié",
    "j'ai pris mes pilules sauf une",
    "j'ai pris mes médicaments mais j'en ai fait tomber un",
    "j'ai pris mes médicaments t'es sûre",
    "j'ai pris mes gouttes non attends",
    "j'ai pris mes cachets ah non c'est hier",
    "j'ai pris mes médicaments ou j'ai rêvé",
    "j'ai pris mes médicaments ou bien j'ai oublié",
    "j'ai pris mes médicaments tu sais pas",
    "j'ai pris mes cachets ce matin",
    "j'ai pris mes médicaments pour dormir",
    'je les ai pris je crois bien',
    'je les ai pris enfin presque',
    'je les ai presque pris',
    'je les ai pris il y a deux jours',
    'je les ai pris la semaine dernière',
    "c'est fait pour les médicaments mais pas pour les gouttes",
    "c'est fait pour les médicaments enfin je crois",
    "c'est fait pour le dentiste",
    "c'est fait je crois",
    "c'est pas fait",
    'oui non je les ai pas pris',
    'oui enfin non pas encore',
    "ok j'ai pris mes médicaments ou pas",
    'merci mais je les ai pas pris',
    "c'est fait pour les médicaments ou bien",
    "j'ai pris mes médicaments du matin non du soir",
    // Revue Gemini on 8f6a32af5: disbelief, ambient speech and refusing emoji.
    'ah bon je les ai pris',
    "ah bon c'est fait",
    "ah bon j'ai pris mes médicaments",
    'ah bon, je les ai pris merci',
    "ah c'est pris",
    "bon c'est pris",
    "bon c'est fait",
    'ah je les ai pris',
    'je les ai pris ❌',
    "c'est fait 👎",
    "j'ai pris mes médicaments 🤔",
    'je les ai pris 🤷',
    "c'est fait 🙅",
    "c'est fait 🚫",
    "c'est fait 🤷‍♀️",
    'je les ai pris 😢',
    "j'ai pris mes médicaments 🙄",
    'je les ai pris 👍 👎',
  ])('closed grammar: does not bind %s', (phrase) => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'médicaments' }, now);
    expect(matchAck(phrase, now)).toBeNull();
  });

  it.each([
    // Revue Gemini on 089b9e531 (harmless false negatives worth fixing).
    'ah oui je les ai pris',
    'oui merci chérie je les ai pris',
    "j'ai déjà pris mes médicaments",
    'je viens de les prendre',
    'je les ai tous pris',
    // Revue Gemini on 089b9e531 (already bound, kept as guards).
    "c'est bon j'les ai pris merci",
    "j'ai bien pris mes médicaments merci chérie",
    'Lisa oui je les ai pris',
    "Lisa ok c'est fait",
    'Lisa c\'est bon je les ai pris',
    "oui j'ai pris mes gouttes",
    'voilà je les ai prises merci ma chérie',
    // New spoken French.
    "ouais c'est fait",
    'j ai pris mes medicaments',
    'c est fait merci',
    'je les ai prises merci ma puce',
    "voilà c'est fait lisa",
    'ok je les ai pris merci',
    "c'est fait pour les médicaments merci",
    'je viens de prendre mes cachets',
    "j'ai bien pris mes gouttes du soir merci",
    "yes c'est fait",
    'je les ai toutes prises',
    "c'est fait pour les médicaments",
    // Approving emoji stay accepted, with skin tone or variation selector.
    "c'est fait 👍",
    'je les ai pris 👍🏽',
    "c'est fait ✅",
    'je les ai pris ✔️',
    "c'est fait merci 💚",
    'ah ouais je les ai pris',
  ])('closed grammar: binds the whole affirmation %s', (phrase) => {
    // An evening reminder, so "mes gouttes du soir" names the pending dose in any time zone.
    const now = new Date(2026, 10, 26, 20, 0).getTime();
    openAck({ id: 'r1', label: 'médicaments' }, now);
    expect(matchAck(phrase, now)).toBe('r1');
  });

  it('does not bind a dose of another period to the pending reminder', () => {
    const now = 1_000_000;
    openAck({ id: 'soir', label: 'médicaments du soir' }, now);
    expect(matchAck("j'ai pris mes médicaments du matin", now)).toBeNull();
    expect(matchAck("j'ai pris mes médicaments du soir", now)).toBe('soir');
  });

  it('binds a spoken period to an unlabelled reminder only when it fired in that period', () => {
    const evening = new Date(2026, 10, 26, 20, 0).getTime();
    openAck({ id: 'r1', label: 'médicaments' }, evening);
    expect(matchAck("j'ai pris mes médicaments du matin", evening)).toBeNull();
    expect(matchAck("j'ai pris mes cachets de midi", evening)).toBeNull();
    expect(matchAck("j'ai pris mes médicaments du soir", evening)).toBe('r1');
    const morning = new Date(2026, 10, 27, 8, 0).getTime();
    openAck({ id: 'r1', label: 'médicaments' }, morning);
    expect(matchAck("j'ai pris mes médicaments du soir", morning)).toBeNull();
    expect(matchAck("j'ai pris mes médicaments du matin", morning)).toBe('r1');
    expect(matchAck("j'ai pris mes médicaments", morning)).toBe('r1');
  });

  it('requires a word boundary after a spoken article and refuses question emoji', () => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'maison' }, now);
    expect(matchAck("c'est fait pour Lamaison", now)).toBeNull();
    expect(matchAck("c'est fait pour la maison ❓", now)).toBeNull();
    expect(matchAck("c'est fait pour la maison, merci 🙏🏻", now)).toBe('r1');
  });

  it('rejects long prefixes and named tails in under 50 ms', () => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '-e', `
        const { matchAck, openAck, whenRemindersPersisted } = await import(process.argv[1]);
        const now = 1_000_000;
        openAck({ id: 'r1', label: 'médicaments' }, now);
        const texts = [
          "oui ".repeat(500) + "je les ai pris" + "  merci".repeat(500) + " x",
          "merci beaucoup ".repeat(500) + "x",
          "c'est fait pour les médicaments" + "  merci".repeat(500) + " x",
          "c'est fait pour " + "mot ".repeat(1000) + "x",
          "j'ai pris mes médicaments" + " 🙏🏻".repeat(500) + " x",
        ];
        let worst = 0;
        const ids = [];
        for (const text of texts) {
          const start = performance.now();
          ids.push(matchAck(text, now));
          worst = Math.max(worst, performance.now() - start);
        }
        await whenRemindersPersisted();
        process.stdout.write(JSON.stringify({ ids, worst }));
      `, new URL('../../src/companion/reminders.ts', import.meta.url).href],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const { ids, worst } = JSON.parse(result.stdout);
    expect(ids).toEqual([null, null, null, null, null]);
    expect(worst).toBeLessThan(50);
  });

  it('does not bind outside the ack window', () => {
    const now = 1_000_000;
    openAck({ id: 'r1', label: 'meds' }, now);
    expect(matchAck("c'est fait", now + 400_000)).toBeNull(); // window is 300000
  });

  it('multiple pending → binds the most-recently-fired', () => {
    openAck({ id: 'old', label: 'A' }, 1_000_000);
    openAck({ id: 'new', label: 'B' }, 1_000_500);
    expect(matchAck("c'est fait", 1_001_000)).toBe('new');
  });
});

describe('reminders — markDone / markFired', () => {
  it('markDone records lastDoneAt and clears the pending ack', async () => {
    const r = await addReminder({ label: 'meds', time: '09:00' });
    openAck({ id: r.id, label: r.label }, 1000);
    expect(pendingAcks(1000)).toHaveLength(1);
    const done = await markDone(r.id, 'cli');
    expect(done?.lastDoneAt).toBeTruthy();
    expect(pendingAcks(1000)).toHaveLength(0); // ack closed
  });
  it('markFired stamps lastFiredAt', async () => {
    const r = await addReminder({ label: 'meds', time: '09:00' });
    const fired = await markFired(r.id, new Date('2026-06-26T09:00:10'));
    expect(fired?.lastFiredAt).toBe(new Date('2026-06-26T09:00:10').toISOString());
  });
});

describe('reminders — parseVoiceReminder', () => {
  it('parses a spoken creation request', () => {
    expect(parseVoiceReminder('rappelle-moi mes médicaments à 9h')).toEqual({ label: 'médicaments', time: '09:00' });
    expect(parseVoiceReminder('rappelle moi de prendre mes médicaments à 21h30')).toMatchObject({ time: '21:30' });
    expect(parseVoiceReminder('rappelle-moi le rendez-vous à 14:15')).toEqual({ label: 'le rendez-vous', time: '14:15' });
  });
  it('handles the spelled-out "heures" (no more "eures" label)', () => {
    // Regression: "à 9 heures" used to match only the "h" of "heures" and leave
    // "eures" as the label.
    expect(parseVoiceReminder('rappelle-moi à 9 heures')).toEqual({ label: 'rappel', time: '09:00' });
    expect(parseVoiceReminder('rappelle-moi à 9 heures 30 de sortir')).toMatchObject({ label: 'sortir', time: '09:30' });
    expect(parseVoiceReminder('rappelle-moi mes médicaments à 8 heure')).toMatchObject({ label: 'médicaments', time: '08:00' });
  });
  it('returns null for non-creation speech or no time', () => {
    expect(parseVoiceReminder('il fait beau')).toBeNull();
    expect(parseVoiceReminder('rappelle-moi mes médicaments')).toBeNull(); // no time
  });
});
