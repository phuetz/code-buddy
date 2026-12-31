# Espaces de validation spéculative

`buddy shadow clean -d <projet>` retire une ombre propre. Si elle contient des
modifications, des fichiers non suivis ou ignorés, la commande la conserve.

Pour libérer son emplacement actif tout en gardant ses données :

```sh
buddy shadow clean --archive -d <projet>
```

L’ombre est déplacée dans le dossier `shadow-archives`, à côté du magasin
`shadow` du profil. La commande affiche sa nouvelle adresse. Elle reste un
worktree enregistré : `git -C <archive> status` et `git -C <archive> diff`
permettent de récupérer le travail. Cette opération n’efface ni les fichiers
ignorés ni les modifications ; elle n’utilise aucune suppression forcée et
ne réduit pas le nombre de worktrees enregistrés.

Une ombre verrouillée ou appartenant à un autre dépôt reste en place si Git
refuse son déplacement. L’espace de travail principal n’est pas déplacé.
