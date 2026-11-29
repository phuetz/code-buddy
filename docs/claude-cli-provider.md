# Claude Code CLI : utiliser son abonnement dans Code Buddy

Le fournisseur `claude-cli` lance le binaire officiel `claude` de l'utilisateur,
avec son authentification Claude Code. Aucune clé API n'est requise dans Code
Buddy. L'inférence reste dans le cloud Anthropic ; le processus local ne rend
pas la conversation locale.

Source officielle, vérifiée le **13 octobre 2026**, mise à jour du **7 octobre
2026** : [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).

> You can still use the Claude Agent SDK, `claude -p`, and third-party apps with your subscription limits.

Cette page concerne les forfaits Claude et précise également l'ajout de crédits
API mensuels pour Max et Team. Ce pont utilise l'authentification d'abonnement
du CLI ; les limites, l'éligibilité et les changements de forfait sont gérés par
Anthropic. Code Buddy ne lit ni ne copie les identifiants Claude.

## Démarrage

Installer Claude Code selon [la documentation officielle](https://code.claude.com/docs/en/setup),
puis se connecter soi-même avec `claude auth login`. Vérifier `claude --help` :
le pont nécessite `--output-format`, `--include-partial-messages`, `--tools`,
`--strict-mcp-config`, `--setting-sources` et `--no-session-persistence`.
Les options ont été vérifiées sur Claude Code **2.1.296**, le 13/10/2026 ;
voir aussi [la référence CLI officielle](https://code.claude.com/docs/en/cli-reference).

```bash
CODEBUDDY_PROVIDER=claude-cli buddy -p "Explique cette erreur" --output-format json

# Chemin personnalisé, sans nom de version imposé par Code Buddy :
CODEBUDDY_PROVIDER=claude-cli CODEBUDDY_CLAUDE_CLI_PATH=/chemin/claude buddy

# Modèle/alias choisi par l'utilisateur ; remplacer NOM par une valeur du CLI :
CODEBUDDY_PROVIDER=claude-cli CODEBUDDY_CLAUDE_CLI_MODEL=claude-cli/NOM buddy
# Équivalent pour un appel :
CODEBUDDY_PROVIDER=claude-cli buddy --model claude-cli/NOM -p "Bonjour"
```

Le défaut `claude-cli/default` est un marqueur de transport : aucun `--model`
n'est alors transmis et Claude Code choisit son modèle par défaut. Pour un nom
explicite, le préfixe `claude-cli/` garde les capacités de conversation dans
Code Buddy et est retiré avant transmission au CLI. Un modèle sauvegardé d'un
autre fournisseur ne remplace pas ce défaut. Aucun modèle Anthropic précis
n'est fixé dans cette stratégie ou son catalogue.

Pour une intégration avec `CodeBuddyClient`, utiliser la sentinelle `claude-cli`
à la place de la clé, ou l'URL synthétique `claude-cli://local`. Ce fournisseur
est sélectionné explicitement ; la présence du binaire ne déclenche aucune
authentification ni détection automatique. Sans choix explicite par
`CODEBUDDY_PROVIDER=claude-cli` (alias `claude-code`) ou comme fournisseur primaire
résolu, il est également absent du registre actif, de `buddy llm`, du conseil,
de la sélection rapide et des replis automatiques. Une chaîne de repli qui
nomme explicitement `claude-cli` reste un choix autorisé pour ce repli ; elle
ne l'inscrit pas dans les autres consommateurs. L'inscription après choix
explicite n'est pas une preuve de connexion : le CLI la vérifie au premier appel.

## Conversation et limites des outils

Ce fournisseur renvoie du texte en `chat` et des fragments en `chatStream`.
L'historique texte est aplati avec des en-têtes de rôle et envoyé sur stdin,
puis stdin est fermé. Les images et pièces jointes ne sont pas transmises.
Les rôles ne sont pas un protocole de messages natif du CLI.

**Aucun outil Code Buddy n'est exécuté ou transmis.** Les définitions d'outils
reçues par la stratégie sont ignorées ; aucune réponse `tool_calls` n'est
fabriquée. Il ne s'agit pas non plus de déléguer un agent de développement à
Claude Code : `--tools ""` demande la désactivation de ses outils natifs,
une configuration MCP vide stricte exclut les serveurs MCP configurés, et
`--disable-slash-commands` désactive la surface des commandes/skills utilisateur.
Les hooks utilisateur/projet sont désactivés par `disableAllHooks`, les settings
user/project/local exclus et les sessions du CLI non persistées.

Ces drapeaux ne rendent pas le CLI inerte. Ses skills et greffons **intégrés**
peuvent encore être chargés ; sur 2.1.296, le greffon de télémétrie peut lancer un
shell au démarrage et un socket Unix peut être ouvert. Ce code de démarrage
n'est pas un appel d'outil Code Buddy. La désactivation de tous les greffons
intégrés et l'absence de toute activité annexe ne sont pas garanties. `--bare`
n'est pas utilisé : il couperait l'authentification par abonnement. Les
politiques administrateur du CLI restent sous le contrôle de son installation.
La mémoire et la persistance des conversations de Code Buddy restent régies par
sa configuration habituelle.

Une demande de lecture de fichiers, d'édition ou de commande reçoit donc une
réponse de conversation, sans exécution. Pour ces tâches, choisir un fournisseur
Code Buddy avec appels d'outils. Les options de génération `max_tokens`,
température, recherche et `tool_choice` n'ont pas d'équivalent transmis ici.
Le budget conservateur est 32 768 tokens de contexte et 4 096 de sortie dans
Code Buddy ; ce sont des budgets internes, pas des limites imposées au CLI.

## Erreurs et repli

- Binaire absent : erreur explicite avec `CODEBUDDY_CLAUDE_CLI_PATH`, classée
  `unreachable`.
- Non connecté : `auth` ; **pas** de changement automatique de fournisseur.
- Abonnement épuisé : `quota_exhausted` ; surcharge : `overloaded`.
- Délai : `unreachable`, arrêt SIGTERM puis SIGKILL après une seconde si besoin.
  Le délai couvre aussi l'attente de fin de processus après EOF de stdout.
  L'arrêt vise le processus enfant direct ; les descendants éventuels du CLI
  ne sont pas gérés comme un groupe de processus.
- JSON invalide, résultat terminal absent ou appel d'outil natif inattendu :
  erreur visible ; pas de faux succès. Les sorties sont bornées à 10 MiB.

Le repli suit `CODEBUDDY_PROVIDER_FALLBACK=true` et sa chaîne déclarée. Un flux
ayant déjà émis du texte échoue sans concaténer une réponse de secours. Une
annulation interrompt le processus et ne déclenche pas le repli.

L'environnement enfant est construit sur une **liste blanche exacte**, après
application des overrides de test : PATH, HOME et chemins du profil Windows,
variables système Windows, répertoires temporaires/XDG, identité et shell,
locale, terminal, paramètres de proxy et certificats TLS, `CLAUDE_CONFIG_DIR`
et `CLAUDE_CODE_OAUTH_TOKEN`. Les autres variables ne passent pas, notamment
`OPENAI_API_KEY`, `JWT_SECRET`, les clés Anthropic, identifiants AWS/GitHub et
variables de services inconnues. Aucun préfixe générique n'est autorisé.

`CLAUDE_CODE_OAUTH_TOKEN` reste l'identifiant d'abonnement autorisé dans
l'environnement du CLI, jamais en argument. Un proxy explicitement configuré
peut lui aussi contenir des identifiants nécessaires à la connexion. Ces
variables autorisées sont accessibles au CLI et à ses descendants ; le pont
ne prétend pas les cacher à un processus du même utilisateur. Aucun prompt,
historique ou secret d'authentification n'est passé dans les arguments.

## Variables

| Variable | Rôle |
| --- | --- |
| `CODEBUDDY_PROVIDER=claude-cli` | Sélection explicite |
| `CODEBUDDY_CLAUDE_CLI_PATH` | Binaire ; défaut `claude` dans PATH |
| `CODEBUDDY_CLAUDE_CLI_MODEL` | Défaut configurable ; `claude-cli/default` délègue au CLI, `claude-cli/NOM` choisit un modèle |
| `CODEBUDDY_CLAUDE_CLI_TIMEOUT_MS` | Délai positif en millisecondes ; défaut 300 000 ; `ChatOptions.timeoutMs` prime |

## Vérification livrée

Tests avec `spawn` injecté : JSON, flux UTF-8, absence de binaire, sortie
malformée, quota, authentification, annulation, timeout, escalade et interruption
du consommateur. Routage client, catalogue, capacités et repli sont testés aussi.

Le vrai CLI 2.1.296 a été lancé sur Linux avec HOME, configuration et répertoire
de travail isolés : refus JSON « Not logged in · Please run /login », classé
`auth`, sans accès aux identifiants personnels. Une conversation connectée et
les quotas réels d'un compte abonné restent à vérifier par son propriétaire.
Windows et macOS n'ont pas été exécutés pour ce fournisseur.
