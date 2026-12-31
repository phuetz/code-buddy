"""Blind visual assessment on gpu-worker. No author, method or target score disclosed.

Only the supplied reference and anonymous rendered candidate are sent. The saved
request records image hashes instead of duplicating base64 image data.
"""
import argparse
import base64
import hashlib
import json
import os
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--candidate', type=Path, required=True)
    parser.add_argument('--detail', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--model', default='qwen3.8:27b')
    parser.add_argument('--ollama-host', default=os.environ.get('OLLAMA_HOST'))
    args = parser.parse_args()
    if not args.ollama_host:
        parser.error('--ollama-host or OLLAMA_HOST is required; choose a GPU inference server explicitly')
    prompt = '''Tu es un directeur artistique 3D indépendant, exigeant et impartial.
Des images sont jointes. La première est la fiche 2D de référence du personnage.
La seconde montre un candidat 3D anonyme sous quatre angles : face, trois-quarts,
profil et dos. Si une troisième image est jointe, c'est un rendu rapproché du
visage de ce même candidat. Tu ne connais ni son auteur, ni sa méthode, ni son historique.
Compare la forme du visage, les yeux, le sourire, la coiffure, les proportions,
la tenue et les couleurs à la référence. Inspecte la finition : surfaces, texture,
points noirs, coutures, mains, silhouette, relief du visage et cohérence des angles.
Ne confonds pas un éclairage plus flatteur avec une meilleure géométrie.
Donne deux notes séparées sur 20 : ressemblance et finition. Sois précis sur les
défauts visibles, sans inventer ce que les images ne permettent pas d'observer.
Ne juge pas les animations ou les performances, qui ne sont pas montrées.
Réponds uniquement en JSON avec les clés ressemblance_sur_20, finition_sur_20,
points_reussis (liste), defauts_visibles (liste), limites_observation (liste).
'''
    data = [args.reference.read_bytes(), args.candidate.read_bytes()]
    if args.detail:
        data.append(args.detail.read_bytes())
    payload = dict(model=args.model, stream=False, think=False, keep_alive=0,
                   options=dict(temperature=0, num_predict=1800, num_ctx=12000),
                   messages=[dict(role='user', content=prompt,
                                  images=[base64.b64encode(b).decode() for b in data])])
    args.output.parent.mkdir(parents=True, exist_ok=True)
    record = {**payload, 'messages': [{'role': 'user', 'content': prompt,
               'image_sha256': [hashlib.sha256(b).hexdigest() for b in data]}]}
    args.output.with_suffix('.request.json').write_text(json.dumps(record, ensure_ascii=False, indent=2) + '\n')
    request = urllib.request.Request(args.ollama_host.rstrip('/') + '/api/chat',
        data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=900) as response:
        result = json.load(response)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(result['message']['content'], flush=True)


if __name__ == '__main__':
    main()
