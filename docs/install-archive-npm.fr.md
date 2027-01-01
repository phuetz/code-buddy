# Installer l’archive locale avec npm 11 sous Linux

Pour installer l’archive produite par `npm pack` dans un préfixe neuf, npm 11
applique la politique de scripts du poste. Sur Linux x64, l’archive et les dix dépendances
ci-dessous demandent un script d’installation. Cette commande limite
l’autorisation à cette installation et fait échouer npm si une dépendance
supplémentaire demande un script. Le premier élément, `file:$archive`,
autorise le contrôle de version Node de l’archive locale par son chemin.

```sh
archive="$PWD/phuetz-code-buddy-2.4.1.tgz"
prefix="$PWD/prefix-buddy"
mkdir -p "$prefix/lib/node_modules"
scripts='better-sqlite3,node-pty,tesseract.js,tree-sitter,tree-sitter-bash,tree-sitter-typescript,tree-sitter-javascript,usearch,onnxruntime-node,protobufjs'
ONNXRUNTIME_NODE_INSTALL=skip npm install -g --prefix "$prefix" \
  --strict-allow-scripts --allow-scripts="file:$archive,$scripts" "$archive"
"$prefix/bin/buddy" --version
"$prefix/bin/buddy" doctor --offline
```

`ONNXRUNTIME_NODE_INSTALL=skip` sélectionne les bibliothèques ONNX déjà
livrées pour le CPU et évite le téléchargement des composants CUDA depuis
NuGet. Pour une installation hors ligne, ajouter `--offline` et préparer
le cache npm avec les métadonnées et les archives des dépendances. Si une
extension native doit être compilée, prévoir Python, make, un compilateur
C++ et les en-têtes de la version de Node utilisée.
