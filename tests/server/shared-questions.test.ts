import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QuestionHub } from '../../src/server/questions/question-hub.js';

const folders: string[] = [];
const hubs: QuestionHub[] = [];
async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shared-questions-'));
  folders.push(dir);
  let now = 1000;
  const hub = new QuestionHub(path.join(dir, 'questions.json'), () => now);
  hubs.push(hub);
  return { hub, file: path.join(dir, 'questions.json'), advance: () => { now = 3000; } };
}
const input = { texte: 'Effacer le fichier témoin ?', classe: 'irreversible' as const,
  choix: [{ id: 'yes', texte: 'Confirmer' }, { id: 'no', texte: 'Refuser' }], expiresAt: 2000 };
afterEach(async () => {
  await Promise.all(hubs.splice(0).map(hub => hub.close()));
  await Promise.all(folders.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
describe('questions Android / Alexa', () => {
  it('publie un id unique et conserve atomiquement la première réponse concurrente', async () => {
    const { hub, file } = await fixture();
    const q = await hub.publish(input);
    const second = await hub.publish(input);
    expect(q.id).not.toBe(second.id);
    const results = await Promise.all([hub.answer(q.id, 'yes', 'alexa-touch'), hub.answer(q.id, 'no', 'android')]);
    expect(results.map(r => r.status)).toEqual(['accepted', 'already_answered']);
    expect(JSON.parse(await readFile(file, 'utf8')).questions[0].answer.source).toBe('alexa-touch');
    expect((await hub.listPending()).map(q => q.id)).toEqual([second.id]);
  });
  it('refuse expiration, identifiant inconnu, choix inconnu et voix sensible', async () => {
    const { hub, advance } = await fixture();
    const q = await hub.publish(input);
    expect((await hub.answer(q.id, 'yes', 'alexa-voice')).status).toBe('voice_forbidden');
    expect((await hub.answer(q.id, 'fake', 'alexa-touch')).status).toBe('invalid_choice');
    expect((await hub.answer('inconnu', 'yes', 'alexa-touch')).status).toBe('unknown');
    advance();
    expect((await hub.answer(q.id, 'yes', 'alexa-touch')).status).toBe('expired');
    expect(await hub.listPending()).toEqual([]);
  });
  it('argent refusé sur Alexa même au toucher ; Android peut répondre', async () => {
    const { hub } = await fixture();
    const q = await hub.publish({ ...input, classe: 'argent' });
    for (const source of ['alexa-touch', 'alexa-voice'] as const) {
      expect((await hub.answer(q.id, 'yes', source)).status).toBe('money_forbidden');
    }
    expect((await hub.answer(q.id, 'no', 'android')).status).toBe('accepted');
  });
  it('voix autorisée uniquement pour info et la réponse Android gagne aussi', async () => {
    const { hub } = await fixture();
    const info = await hub.publish({ ...input, classe: 'info' });
    expect((await hub.answer(info.id, 'no', 'alexa-voice')).status).toBe('accepted');
    const q = await hub.publish(input);
    await hub.answer(q.id, 'no', 'android');
    expect((await hub.answer(q.id, 'yes', 'alexa-touch')).status).toBe('already_answered');
  });
  it('ne réactive jamais une confirmation pendante après reprise du serveur', async () => {
    const { hub, file } = await fixture();
    const q = await hub.publish(input);
    await hub.close();
    const restarted = new QuestionHub(file, () => 1000);
    hubs.push(restarted);
    expect((await restarted.answer(q.id, 'yes', 'alexa-touch')).status).toBe('cancelled');
  });
  it('refuse un second serveur écrivain sur le même instantané', async () => {
    const { hub, file } = await fixture();
    await hub.publish(input);
    const other = new QuestionHub(file, () => 1000);
    hubs.push(other);
    await expect(other.publish(input)).rejects.toThrow();
    expect((await hub.listPending()).length).toBe(1);
  });
});
