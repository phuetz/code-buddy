/**
 * Chasse aux bogues 2026-11-09 — zone sens-voix-recherche.
 *
 * Défaut affirmé : `close()` du pont sensoriel (src/sensory/sensory-bridge.ts)
 * ne se résout pas tant qu'un client buddy-sense reste connecté. Le serveur ws
 * est créé avec `port` (serveur HTTP interne) ; en ws 8.x, `wss.close(cb)` ne
 * ferme pas les clients et attend `server.close()`, qui attend la fin de toutes
 * les connexions. `stopServer` (src/server/index.ts) attend ce teardown en
 * premier, donc tout le reste de l'arrêt est bloqué.
 *
 * Ce test affirme le comportement CORRECT : `close()` ferme (ou termine) le
 * client connecté puis se résout. Le plafond n'est pas un délai d'attente de
 * persistance : il borne seulement l'attente d'une promesse qui peut ne jamais
 * se résoudre, pour obtenir un échec d'assertion lisible plutôt qu'un timeout.
 */
import { describe, it, expect } from 'vitest';
import { WebSocket } from 'ws';
import { startSensoryBridge } from '../../src/sensory/sensory-bridge.js';

const PLAFOND_MS = 2000;

async function ouvrirClientDemon(port: number): Promise<WebSocket> {
  // Comme le démon Rust : pas d'en-tête Origin, boucle locale.
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return ws;
}

describe('pont sensoriel — fermeture avec un démon encore connecté', () => {
  it('close() ferme le client buddy-sense connecté puis se résout', async () => {
    const bridge = startSensoryBridge({ port: 0 });
    await bridge.ready;
    const client = await ouvrirClientDemon(bridge.port);
    client.on('error', () => {
      /* une fermeture côté serveur peut produire une erreur de socket */
    });
    const clientFerme = new Promise<'client-ferme'>((resolve) =>
      client.once('close', () => resolve('client-ferme')),
    );

    let issue: 'resolu' | 'toujours-en-attente' = 'toujours-en-attente';
    const fermeture = bridge.close().then(() => {
      issue = 'resolu';
    });

    let plafond: NodeJS.Timeout | undefined;
    await Promise.race([
      fermeture,
      new Promise<void>((resolve) => {
        plafond = setTimeout(resolve, PLAFOND_MS);
      }),
    ]);
    if (plafond) clearTimeout(plafond);

    // Figé AU PLAFOND : la contre-épreuve ci-dessous débloque la promesse et
    // ferait passer `issue` à 'resolu' avant l'assertion.
    const issueAuPlafond = issue;

    let clientFermeParLePont = false;
    if (issueAuPlafond === 'resolu') {
      // Le pont a coupé (close ou terminate) : l'événement 'close' du client
      // arrive sans que le test n'intervienne. L'état exact au moment de la
      // résolution n'est pas exigé (terminate() est asynchrone côté client).
      await clientFerme;
      clientFermeParLePont = true;
    } else {
      // Contre-épreuve : couper le client suffit à débloquer la fermeture,
      // donc le client encore connecté est la seule cause du blocage.
      client.terminate();
      await fermeture;
      await clientFerme;
    }

    expect(
      { issue: issueAuPlafond, clientFermeParLePont },
      `bridge.close() doit se résoudre en moins de ${PLAFOND_MS} ms en fermant lui-même le client buddy-sense`,
    ).toEqual({ issue: 'resolu', clientFermeParLePont: true });
  });
});
