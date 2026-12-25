# Audit de Code Buddy du 18 novembre 2026

**Révision auditée et applicable à chaque constat : `8082ee003c5`.** Deux corrections sont prioritaires. L’annulation AGY peut attendre indéfiniment un enfant qui reste vivant. Au redémarrage de la flotte, un fichier de session incomplet peut masquer toutes les sessions valides lues après lui. Les deux défauts ont été reproduits sous Linux.

Les quatre contrôles demandés finissent avec un code 0 après construction de la dépendance locale Companion. Les suites sélectionnées totalisent 687 réussites. Elles passent sur la même révision que les sondes rouges ci-dessous. L’audit porte sur les six axes demandés, avec une couverture fonctionnelle ciblée. La gravité décrit la conséquence du scénario, le statut précise ce que l’essai établit.

## Constats par gravité

Les commandes de la colonne « preuve » sont définies sous le tableau. Les noms entre guillemets sélectionnent les cas du harnais. Les entrées, fichiers de session et sorties de processus sont synthétiques.

| N° | Gravité et statut | Emplacement sur `8082ee003c5` | Scénario et preuve |
|---|---|---|---|
| 1 | Élevé · CONFIRMÉ | `src/codebuddy/providers/provider-agy-cli.ts:320` | Après le premier fragment, l’utilisateur annule. L’enfant écoute SIGTERM et poursuit son travail. Node marque alors `child.killed` vrai dès l’envoi du signal. La relance SIGKILL prévue après 5 s est sautée. A « arrêt » a attendu **7 228 ms**, jusqu’à la sortie volontaire de l’enfant. La borne de 6,5 s du test est dépassée. La fin spontanée de l’enfant de test borne la reproduction. |
| 2 | Élevé · CONFIRMÉ | `src/fleet/peer-session-store.ts:105`, `src/fleet/peer-session-bridge.ts:509` | Au démarrage, le magasin accepte un objet JSON vide comme session. Le pont essaie de copier ses messages et quitte la boucle entière à la première exception. A « restauration session » lit successivement un objet vide et la session valide `b`. Journal : `p.messages is not iterable`. Sessions disponibles après démarrage : `[]`, attendu `['b']`. Le fichier sain demeure sur disque. |
| 3 | Moyen · CONFIRMÉ | `src/agent/execution/context-pipeline.ts:69` et `:173`, appel depuis `src/agent/execution/agent-executor.ts:1881` | Un appel assistant a un identifiant et son résultat immédiatement après, mais a perdu le champ `function`. Sous le seuil de compression, `prepareTurnMessages` accepte la paire sur le seul identifiant. A « transcript » retourne **2** messages, dont l’appel incomplet. La réparation canonique appliquée aux mêmes données retourne **1** message assistant nettoyé. Un refus réseau par un fournisseur précis reste à vérifier. |
| 4 | Moyen · CONFIRMÉ | `src/codebuddy/providers/provider-agy-cli.ts:233` et `:250` | Un appel `chat` reçoit un signal déjà annulé. Il lance le binaire puis s’abonne à un événement déjà passé. A « préannulation » obtient une réponse normale du binaire témoin ; l’assertion rapporte `Missing expected rejection`. La branche streaming lance aussi l’enfant avant l’abonnement (lignes 111 et 126). |
| 5 | Moyen · CONFIRMÉ | `src/codebuddy/providers/provider-agy-cli.ts:211` | Le conseiller texte reçoit l’environnement entier du parent. E lance le fournisseur dans un environnement minimal avec le marqueur inoffensif `AUDIT_COULEUR`. Résultat : `AGY bleu Claude absent`. Le constructeur d’environnement du fournisseur Claude filtre déjà ce champ (`src/codebuddy/providers/provider-claude-cli.ts:45`). Cela augmente les données accessibles au binaire AGY. L’essai établit l’héritage, aucune fuite vers un tiers. |
| 6 | Moyen · CONFIRMÉ | `src/codebuddy/providers/ollama-native-transport.ts:140` et `:184` | Une URL de bouclage sur 11434, sans fournisseur déclaré, suffit à choisir le protocole Ollama, même quand le service témoin ne fournit pas son API. A « détection par port » retourne `true` et compte **0** sonde. Le commentaire ligne 124 décrit le comportement inverse. La branche native construit alors une route différente de celle du client compatible OpenAI. |
| 7 | Moyen · CONFIRMÉ | `src/codebuddy/providers/ollama-native-transport.ts:190`, `src/codebuddy/providers/provider-openai-compat.ts:727` | Sur 11435, le premier sondage échoue pendant le démarrage du service. Après reprise, le même processus conserve la réponse négative. A « redémarrage du service local » obtient `false` deux fois avec **1** seule requête au transport injecté. Le client garde aussi son propre booléen. |
| 8 | Moyen · CONFIRMÉ | `src/fleet/model-selector.ts:233`, `src/providers/active-llm-registry.ts:156` | Le filtre `freeOnly` décide à partir du seul tarif d’entrée. B « tarif de sortie » installe un tarif de catalogue de **0 en entrée et 20 en sortie** par million de tokens, puis passe au sélecteur le candidat avec le tarif d’entrée que transporte le registre. Résultat : `choix fixture`, attendu aucun candidat. Sélection prouvée en mémoire, aucune dépense engagée. |
| 9 | Moyen · CONFIRMÉ | `src/fleet/model-selector.ts:144` | Pour un modèle LM Studio issu de la découverte locale, une base configurée finissant par `/v1` reçoit un second suffixe. U appelle le sélecteur avec une découverte simulée et sa vraie normalisation. Attendu `http://127.0.0.1:8027/v1`, obtenu `http://127.0.0.1:8027/v1/v1`. |
| 10 | Moyen · CONFIRMÉ | `src/fleet/peer-session-store.ts:101` et `:136` | Après interruption ou restauration manuelle, seule une copie MEM1 valide `b.json.bak` existe. Le balayage au démarrage ignore son extension et la lecture par identifiant s’arrête avant la primitive de récupération. B « reprise MEM1 » donne `store.loadAll / store.load / primitive 0 null b` dans cet ordre. Le dernier appel restaure bien la session depuis le même répertoire. |
| 11 | Moyen · CONFIRMÉ | `src/codebuddy/providers/provider-agy-cli.ts:145` | Un « é » UTF-8 arrive en deux écritures sur le pipe du processus. Le flux décode chaque fragment isolément et livre **« �� »** à l’appelant. A « utf8 » attend « é » et échoue. Le chemin non streaming concatène les octets avant décodage, ligne 277. |
| 12 | Moyen · PLAUSIBLE sous Windows | `src/utils/atomic-write.ts:202`, appel depuis `src/workflows/state-manager.ts:163` | Si un lecteur Windows retient brièvement la destination pendant un checkpoint synchrone, le premier échec de renommage remonte et l’ancienne version reste en place. La branche asynchrone refait les renommages transitoires (ligne 126). Vérification statique : `rg -n 'renameSync\|WIN32_RENAME_ATTEMPTS' src/utils/atomic-write.ts`. Le test existant `tests/utils/atomic-write.test.ts:35` exerce la reprise asynchrone. L’effet sur un workflow Windows reste à mesurer. |
| 13 | Faible · CONFIRMÉ | `src/codebuddy/providers/provider-agy-cli.ts:208` | Le parent accepte un délai de dix minutes, puis passe toujours `--print-timeout 5m` à l’enfant. A « délai enfant » demande `timeoutMs: 600000`. Le binaire témoin renvoie son dernier argument, `5m`. L’essai vérifie l’argument transmis sans attendre dix minutes. |
| 14 | Faible · CONFIRMÉ | `src/context/context-manager-v2.ts:644`, affichage `src/commands/handlers/extra-handlers.ts:366` | Un message utilisateur au format tableau contient 100 répétitions de « bonjour ». Le compteur réel annonce **207 tokens**, la ventilation par couche rend **{}**. C vérifie la contribution utilisateur. Conséquence observée sur les données de diagnostic du budget ; le compteur total fonctionne. |
| 15 | Faible · CONFIRMÉ | `tests/codebuddy/providers/provider-agy-cli.test.ts:32` | Le faux enfant clôt systématiquement ses flux et émet `close` après un tour d’événement (ligne 43). Sa sortie texte arrive en une écriture. La suite AGY du groupe R est verte alors que les cas « arrêt » et « utf8 » de A échouent avec de vrais pipes. Les assertions sur le texte et les arguments restent pertinentes pour les cas ordinaires. |
| 16 | Faible · CONFIRMÉ | `src/ide/vscode-extension.ts:277` | Le pont contient encore un prix fixe de 3 dollars par million de tokens et un plan fixe `free`. Dans `src/`, `rg -n 'tokensUsed' src/ide/vscode-extension.ts` donne uniquement les lignes 79, 87, 276 et 277 : déclaration, initialisation à zéro et lectures. Aucune méthode de cette classe ne crédite le compteur. `rg -n 'VSCodeBridge' src` ne trouve que ce fichier. Dette d’intégration du pont ; impact sur l’extension distribuée non établi. |

## Vérifications et commandes

Linux, Node 24.22.3, Vitest 4.1.11, HOME isolé. Les dépendances étaient déjà présentes par reflink. Les groupes désignent des exécutions indépendantes. Les journaux bruts, codes de sortie et sondes sont conservés dans `_qa/audit-18nov/` du dossier du lot. Les repros rouges expriment le comportement attendu après correction.

| Contrôle sur `8082ee003c5` | Résultat observé |
|---|---|
| `npm run typecheck` | Premier passage avec les seuls node_modules restaurés : TS2307 sur `src/companion/core-adapter.ts:20` et `:53`. Après `npm run build --workspace packages/companion-core`, deuxième passage code 0, y compris GPU et Companion. Le paquet lié déclare ses types sous dist. |
| `npm run lint` | Code 0, **2 638 avertissements**, 0 erreur. |
| `npm run check:circular` | Code 0, `6 known circular dependencies (all accepted)`. Le contrôle exclut les imports de types et vérifie aussi les exemptions périmées (`scripts/check-circular-deps.ts:47`). |
| `npm run check:no-hardcoded-models` | Code 0, `Identifiants détectés : 496 (plafond 496, 129 fichiers)`. Les noms de modèles relèvent du chantier parallèle du 17/11. Les constats 6 à 9, 13 et 16 concernent le routage, les bases, les prix et les délais. |
| `npm run build` | Code 0, manifeste produit, serveur compilé démarré sur un port libre de bouclage. |
| Boucle, contexte et confirmations (K) | 16 fichiers, 221 tests réussis. |
| Gardes d’octobre, flotte et persistance (G) | 24 fichiers réussis, 244 tests réussis. Deux fichiers et neuf tests initialement ignorés, repris en R après build et accès au navigateur. |
| CLI réelle, Chromium, origines, fournisseurs et sandbox (R) | 9 fichiers, 71 tests réussis. Vitest signale trois mocks imbriqués dans `tests/unit/ws-origin-hardening.test.ts:77`, 93 et 104, remontés en tête de module. |
| Autres fournisseurs et compression des appels en cours (P) | 10 fichiers, 151 tests réussis. Les transports cloud sont simulés. |

Commandes lancées depuis la racine, avec les filtres de chemin suivants. Pour R, `PLAYWRIGHT_BROWSERS_PATH` désigne le cache des binaires installés. Le profil du navigateur reste isolé.

```sh
# K
npm test -- tests/context/transcript-repair tests/context/context-manager-v2 tests/agent/execution/agent-executor-loop-guard tests/agent/execution/tool-loop-guard tests/utils/confirmation-service tests/codebuddy/providers/provider-openai-compat --maxWorkers=2
# G
npm test -- tests/security/audit-2026-10-21 tests/fleet/peer-tool-bridge tests/server/peer-tool-bridge tests/server/unauthenticated-network-bind tests/server/serv2-cors tests/server/auth.test tests/utils/atomic-write tests/fleet/peer-session-store tests/security/bash-sandbox-writable-dirs --maxWorkers=2
# R
xvfb-run -a npm test -- tests/security/audit-2026-10-21/n01-env-bypass-cli tests/security/audit-2026-10-21/n07-webchat-browser-allowlist tests/unit/ws-origin-hardening tests/server/websocket-peer-security tests/server/websocket-security-limits tests/codebuddy/providers/provider-agy-cli tests/codebuddy/providers/ollama-native-transport tests/agent/execution/context-pipeline-latency tests/tools/bash-native-sandbox --maxWorkers=2
# P
npm test -- tests/codebuddy/providers/provider-gemini tests/codebuddy/providers/provider-chatgpt-responses tests/codebuddy/providers/provider-claude-cli tests/agent/execution/pending-tool-compaction tests/agent/execution/agent-executor-pending-tool-compaction tests/fleet/model-selector --maxWorkers=2
# Sondes du lot
q=_qa/audit-18nov
node --import tsx --test "$q/probes.mts"          # A, huit cas rouges
node --import tsx --test "$q/config-et-etat.mts"  # B, deux cas rouges
node --import tsx "$q/budget.mts"                 # C, assertion rouge
node --import tsx "$q/environnement.mts"          # E, assertion rouge
npm test -- --config "$q/vitest.config.mts" "$q/url.test.ts"  # U, un cas rouge
python3 "$q/serveur.py"                          # serveur et handshake réels, code 0
```

<details>
<summary>Reconstituer les sondes sur une autre copie de la révision</summary>

Le script suivant recrée uniquement les petits témoins de l’audit. Depuis la racine du dépôt, choisir un HOME de test, puis exécuter les commandes A, B, C, E et U ci-dessus. Les enfants AGY simulent du texte et des signaux, sans appeler de modèle.

```sh
q=_qa/audit-18nov
mkdir -p "$q"
cat > "$q/child.cjs" <<'FIN_SONDE'
#!/usr/bin/env node
const mode=process.env.FIXTURE_MODE;
if(mode==='split') {
  process.stdout.write(Buffer.from([195]));
  setTimeout(()=>process.stdout.write(Buffer.from([169])),120);
} else if(mode==='stubborn'){
  process.on('SIGTERM',()=>{});
  process.stdout.write('ready');
  setTimeout(()=>process.exit(0),7200);
} else {
  process.stdout.write(process.argv.at(-1));
}
FIN_SONDE
cat > "$q/probes.mts" <<'FIN_SONDE'
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {AgyCliProvider} from '../../src/codebuddy/providers/provider-agy-cli.ts';
import {resolveOllamaEndpoint} from '../../src/codebuddy/providers/ollama-native-transport.ts';
import {prepareTurnMessages} from '../../src/agent/execution/context-pipeline.ts';
import {repairToolCallPairs} from '../../src/context/transcript-repair.ts';
import {PeerSessionStore,_setPeerSessionStoreForTests} from '../../src/fleet/peer-session-store.ts';
import {wirePeerSessionBridge,unwirePeerSessionBridge,_listSessionsForTests} from '../../src/fleet/peer-session-bridge.ts';
const root=resolve('_qa/audit-18nov');
const provider=(mode)=>new AgyCliProvider({binaryPath:resolve(root,'child.cjs'),model:'fixture',defaultMaxTokens:100,extraEnv:{FIXTURE_MODE:mode}});
const msgs=[{role:'user',content:'bonjour'}];
test('transcript',()=>{
 const m=[{role:'assistant',content:'',tool_calls:[{id:'a',type:'function'}]},{role:'tool',tool_call_id:'a',content:'ok'}];
 const result=prepareTurnMessages({getStats:()=>({isNearLimit:false}),shouldAutoCompact:()=>false},m);
 console.log('transcript rapide/complet',result.length,repairToolCallPairs(m).length);
 assert.deepEqual(result,repairToolCallPairs(m));
});
test('préannulation',async()=>{
 await assert.rejects(provider('echo').chat(msgs,undefined,{signal:AbortSignal.abort()}));
});
test('délai enfant',async()=>{
 const r=await provider('echo').chat(msgs,undefined,{timeoutMs:600000});
 assert.notEqual(r.choices[0].message.content,'5m');
});
test('utf8',async()=>{
 let text='';
 for await(const c of provider('split').chatStream(msgs))text+=c.choices[0].delta.content??'';
 assert.equal(text,'é');
});
test('arrêt',async()=>{
 const t=Date.now(); const ac=new AbortController();
 await assert.rejects(async()=>{for await(const c of provider('stubborn').chatStream(msgs,undefined,{signal:ac.signal}))if(c.choices[0].delta.content)ac.abort();});
 const ms=Date.now()-t; console.log('arrêt observé ms',ms);assert.ok(ms<6500);
});
test('détection par port',async()=>{
 let probes=0;
 const value=await resolveOllamaEndpoint('http://127.0.0.1:11434/v1',{},async()=>{probes++;return {ok:false};});
 console.log('ollama et sondes',value,probes); assert.equal(value,false);
});
test('redémarrage du service local',async()=>{
 let up=false,probes=0; const check=()=>resolveOllamaEndpoint('http://127.0.0.1:11435/v1',{},async()=>{probes++;return {ok:up,json:async()=>({models:[]})};});
 assert.equal(await check(),false);up=true;const second=await check();console.log('après reprise et sondes',second,probes);assert.equal(second,true);
});
test('restauration session',async()=>{
 const dir=await mkdtemp(resolve(root,'store-')),store=new PeerSessionStore({storeDir:dir});
 const good={sessionId:'b',systemPrompt:'',createdAt:Date.now(),lastUsedAt:Date.now(),messages:[]};
 await writeFile(resolve(dir,'a.json'),'{}');await store.save(good);_setPeerSessionStoreForTests(store);
 try {
   console.log('ordre lu',(await store.loadAll()).map(r=>r.sessionId));
   await wirePeerSessionBridge(()=>{throw Error('aucun modèle attendu')});assert.deepEqual(_listSessionsForTests().map(s=>s.sessionId),['b']);
 }finally{unwirePeerSessionBridge();}
});
FIN_SONDE
cat > "$q/config-et-etat.mts" <<'FIN_SONDE'
import {installCataloguePriceOverlays,getModelPricing} from '../../src/config/model-pricing.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {PeerSessionStore} from '../../src/fleet/peer-session-store.ts';
import {readJsonAtomic} from '../../src/utils/atomic-write.ts';
import {selectFastestModel} from '../../src/fleet/model-selector.ts';
test('reprise MEM1',async()=>{
 const dir=await mkdtemp(resolve('_qa/audit-18nov','reprise-'));
 const s={sessionId:'b',systemPrompt:'',messages:[],createdAt:1,lastUsedAt:Date.now()};
 const p=resolve(dir,'b.json');await writeFile(p+'.bak',JSON.stringify(s));
 const store=new PeerSessionStore({storeDir:dir});
 const boot=await store.loadAll();const one=await store.load('b');const direct=await readJsonAtomic(p,null);
 console.log('store.loadAll / store.load / primitive',boot.length,one,direct?.sessionId);
 assert.equal(one?.sessionId,'b');
});
test('tarif de sortie',async()=>{
 installCataloguePriceOverlays({fixture:{inputPerMillion:0,outputPerMillion:20}}); console.log('catalogue',getModelPricing('fixture'));
 const candidate={model:'fixture',provider:'fixture-provider',apiKey:'fixture',costInputUsdPerMtok:getModelPricing("fixture").inputPerMillion,isLocal:false,strengths:[]};
 const result=await selectFastestModel('bonjour',{freeOnly:true,candidates:[candidate],scoreboard:{measuredTurnLatency:()=>null,ranking:()=>[]}});
 console.log('entrée 0, sortie tarifée absente du type, choix',result?.model);
 assert.equal(result,null);
});
FIN_SONDE
cat > "$q/budget.mts" <<'FIN_SONDE'
import assert from 'node:assert/strict';
import {ContextManagerV2} from '../../src/context/context-manager-v2.ts';
const ctx=new ContextManagerV2();
const messages=[{role:'user',content:[{type:'text',text:'bonjour '.repeat(100)}]}];
const total=ctx.countTokens(messages);
const layers=ctx.getContextBudgetBreakdown(messages);
console.log('tokens',total,'ventilation',JSON.stringify(layers));
assert.ok(layers.user_messages?.tokens>0);
FIN_SONDE
cat > "$q/environnement.mts" <<'FIN_SONDE'
import {AgyCliProvider} from '../../src/codebuddy/providers/provider-agy-cli.ts';
import {buildClaudeCliEnvironment} from '../../src/codebuddy/providers/provider-claude-cli.ts';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
process.env.AUDIT_COULEUR='bleu';
const p=new AgyCliProvider({binaryPath:resolve('_qa/audit-18nov/couleur.cjs'),model:'fixture',defaultMaxTokens:32});
const r=await p.chat([{role:'user',content:'bonjour'}]);
console.log('marqueur sans sensibilité : AGY',r.choices[0].message.content,'Claude',buildClaudeCliEnvironment({AUDIT_COULEUR:'bleu'}).AUDIT_COULEUR ?? 'absent');
assert.equal(r.choices[0].message.content,'absent');
FIN_SONDE
cat > "$q/couleur.cjs" <<'FIN_SONDE'
#!/usr/bin/env node
console.log(process.env.AUDIT_COULEUR ?? 'absent');
FIN_SONDE
cat > "$q/vitest.config.mts" <<'FIN_SONDE'
import {defineConfig} from 'vitest/config';
export default defineConfig({test:{include:['_qa/audit-18nov/url.test.ts']}});
FIN_SONDE
cat > "$q/url.test.ts" <<'FIN_SONDE'
import {it,expect,vi} from 'vitest';
import {selectFastestModel} from '../../src/fleet/model-selector.js';
vi.mock('../../src/providers/active-llm-registry.js',()=>({buildActiveLlmRegistry:async()=>({all:[]})}));
vi.mock('../../src/fleet/capability-registry.js',()=>({getLocalCapabilities:async()=>({models:[{provider:'lm-studio',id:'fixture',strengths:['fast']}]})}));
it('conserve la base LM Studio déjà versionnée',async()=>{
 const base='http://127.0.0.1:8027/v1';
 const result=await selectFastestModel('bonjour',{env:{LM_STUDIO_BASE_URL:base}});
 expect(result?.baseURL).toBe(base);
});
FIN_SONDE
chmod 755 "$q/child.cjs" "$q/couleur.cjs"
```

</details>

### Portée des gardes vérifiées

Sur le serveur compilé, le client HTTP a obtenu **200** sur `/api/health` et **401** sur `/api/sessions` sans JWT. Sur le même listener, le handshake `/ws` a accepté l’origine locale (**101**) et refusé l’origine de test hors liste (**403**). Le serveur a ensuite été arrêté. Ce cas complète le test unitaire de la bibliothèque Gateway, une surface distincte.

Les deux suites du pont d’outils couvrent les noms admis, le contrôle `fleetSafe`, les portées d’autorisation et le confinement par racine (notamment `src/fleet/peer-tool-bridge.ts:74`, 88 et 108). Les tests d’octobre rejoués couvrent la confiance des dossiers, l’environnement réservé à l’opérateur, la lecture automatique d’identifiants et les chemins protégés. La suite Bash vérifie aussi le comportement du bac avec des répertoires inscriptibles. L’essai AGY n° 5 concerne une autre frontière, celle des processus fournisseurs.

Dans la boucle, la suite de garde couvre les répétitions successives, les cycles, les refus avec arguments variables et l’arrêt en milieu de lot avec appariement de tous les résultats (`tests/agent/execution/agent-executor-loop-guard.test.ts:183` et 224). La comparaison des chemins de préparation a révélé le n° 3 malgré ces suites vertes. Côté dette, le contrôle des cycles reste borné à `src/` ; les implémentations AGY et Claude du cycle de vie des enfants divergent déjà sur le décodage et les signaux.

## Ce que je n’ai pas pu vérifier

La voie Windows distante a arrêté l’archivage devant l’entrée réservée `.aws` (statut local 125), avant tout transfert. Aucun code de sortie Windows ni SHA-256 d’archive achevée n’existe pour cet essai. La seconde voie distante utilise le même archiveur local. Les tests d’intégration présentés ont tourné sous Linux. Les verrous natifs Windows, les signaux et shells macOS, Electron/Cowork et une flotte répartie sur plusieurs machines restent à vérifier. Les fournisseurs commerciaux, les tarifs effectivement facturés, les modèles lourds et les performances en charge réelle n’ont pas été sollicités. Les suites hors filtres et la fréquence des défauts en production restent inconnues. L’absence de régression sur les gardes rejouées ne constitue pas une certification de sécurité.

## Cinq lots de correction proposés

1. **Processus conseillers CLI.** Corriger annulation, escalade, délai enfant, environnement transmis et découpage UTF-8 d’AGY. Valider avec des enfants réels, dont un qui survit à SIGTERM.
2. **Reprise de sessions.** Valider chaque enregistrement indépendamment, poursuivre après un fichier invalide et exercer la récupération MEM1 au démarrage. Qualifier séparément le renommage synchrone sur Windows.
3. **Préparation et diagnostic du contexte.** Partager le critère de validité des appels entre chemin rapide et réparation canonique. Faire apparaître les contenus structurés dans la ventilation des tokens.
4. **Adresses des moteurs locaux.** Normaliser une seule fois la base LM Studio, éprouver la détection Ollama sans indice explicite et permettre une nouvelle sonde après échec transitoire.
5. **Coûts de sélection et d’affichage.** Vérifier les deux tarifs avant de retenir un candidat gratuit. Identifier les consommateurs du pont IDE et décider de raccorder ou retirer son estimation fixe.
