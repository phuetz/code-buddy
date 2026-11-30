# Boîte Alexa de Lisa

Le serveur `buddy server` peut lire la boîte du récepteur « Lisa Maison ». Le
récepteur et la skill restent indépendants. Aucune lecture, importation du lecteur,
scrutation ou réponse supplémentaire sans `CODEBUDDY_ALEXA_INBOX=true`.

| Variable | Défaut | Effet |
|---|---|---|
| `CODEBUDDY_ALEXA_INBOX` | désactivé | Activation exacte : `true` |
| `CODEBUDDY_ALEXA_INBOX_PATH` | `~/.local/share/lisa-entree-alexa/boite.jsonl` | Boîte ouverte uniquement en lecture |
| `CODEBUDDY_ALEXA_INBOX_STATE` | `<boîte>.lisa-state.json` | État séparé, atomique et privé (0600) |
| `CODEBUDDY_ALEXA_INBOX_POLL_MS` | `2000` | Scrutation ; minimum 250 ms |
| `CODEBUDDY_ALEXA_INBOX_MAX_PER_MINUTE` | `6` | Tours par fenêtre glissante de 60 s, entre 1 et 60 |
| `CODEBUDDY_ALEXA_INBOX_REPLY_CHANNEL` | `auto` | `auto`, `voice`, `telegram`, `both` |

Depuis la décision du 7 novembre, un terminal Alexa supplémentaire est disponible
sous `CODEBUDDY_ALEXA_RESPONSES=true` ; voir [terminal, télécommande et état](alexa-terminal.md).

En `auto`, Lisa parle si la boucle voix du serveur est effectivement raccordée,
la synthèse configurée et la présence récente confirmée (`hasMatch=true`). Sinon,
elle utilise Telegram. `voice` force la voix, `telegram` force Telegram, `both`
produit une seule réponse envoyée sur les deux sorties. La voix passe par `sayNow`
avec `phoneDelivery: 'never'`, pour éviter un double envoi. Telegram réutilise le
canal lié à la conversation ou l'alerte déjà configurée. Si le canal lié échoue,
le repli alerte ne peut viser qu'un même identifiant de conversation.

Le tour contient la provenance « Message dicté à Alexa ». Le cerveau est le même
`makeHybridReply` que pour la voix : posture ACT configurée quand ACT est actif,
conversation et introspection en `plan` sinon. Aucun nouvel outil ou droit n'est
ajouté. L'historique partagé passe par le pont de conversation existant ; le tour
Alexa y est enregistré sans miroir automatique qui contournerait le choix de
canal. Sans pont actif, le cerveau conserve son historique local borné.

Au premier démarrage, la taille de la boîte fixe une frontière : toutes les lignes
déjà présentes sont consommées sans réponse, même si une ligne incomplète se
termine plus tard. Les ajouts suivants sont traités. Les lignes malformées, les
textes vides et ceux de plus de 500 caractères Unicode sont ignorés. Le lecteur
conserve les octets UTF-8 incomplets jusqu'au saut de ligne. Une passe lit au plus
256 Kio ; une ligne de plus de 16 Kio est sautée sans accumulation en mémoire.

L'état conserve le curseur, la frontière initiale, les identifiants `requete` et
le budget de débit. Les messages dépassant le débit attendent dans la boîte. Une
requête est durablement marquée avant la génération et l'envoi : après un crash,
elle ne sera pas rejouée. Une interruption entre cette marque et l'envoi peut
donc perdre une réponse. Il s'agit d'une tentative au plus par requête, pas d'une
garantie transactionnelle entre disque, modèle et Telegram. Un échec laisse une
trace sans relance automatique.

Un seul serveur Lisa doit posséder ce fichier d'état. Ne pas activer un deuxième
consommateur en parallèle. Ne pas supprimer l'état pour réessayer une livraison :
cela recréerait la frontière initiale. Un état illisible bloque les réponses
jusqu'à réparation explicite ; il n'est jamais réinitialisé silencieusement.

Les journaux du lecteur ne contiennent que des statuts fixes, un identifiant
haché et la longueur. Un contexte asynchrone de confidentialité remplace les
diagnostics imbriqués du modèle et des outils par ces seules métadonnées. Les
autres tours concurrents gardent leur journalisation habituelle. L'historique
privé de conversation reste le mécanisme existant de continuité de Lisa.

Activation après intégration du code dans la version servie : ajouter les variables
ci-dessus à l'environnement du serveur Lisa puis le relancer. Ce geste et la
dictée réelle à l'Echo appartiennent à l'opérateur. Le correctif du routage voix
luna (`2f1a8e543b`, `5c7e87da8f`) est nécessaire si ce modèle est utilisé ; il est
déjà hérité par la branche de ce lot, sans nouveau portage.

Vérification sans réseau réel :

```sh
HOME=<home-isolé> TMPDIR=<dossier-qa> npm test -- \
  tests/sensory/alexa-inbox.test.ts \
  tests/sensory/alexa-conversation.test.ts \
  tests/sensory/alexa-runtime.test.ts
```
