"""Juge VLM aveugle sur Ollama gpu-worker. Aucun nom de méthode dans sa requête."""
import argparse
import base64
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import time
import urllib.request

from PIL import Image


def encode(path, max_size):
    im = Image.open(path).convert('RGB')
    im.thumbnail(max_size, Image.Resampling.LANCZOS)
    buffer = BytesIO()
    im.save(buffer, format='PNG')
    return base64.b64encode(buffer.getvalue()).decode('ascii')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--reference', required=True, type=Path)
    parser.add_argument('--sheet', required=True, type=Path)
    parser.add_argument('--face', required=True, type=Path)
    parser.add_argument('--case', required=True)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--model', default='qwen3.8:27b')
    parser.add_argument('--endpoint', default='http://127.0.0.1:11434')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    prompt = ("Tu es un examinateur visuel indépendant de personnages 3D cosy. "
        "Image 1 : fiche de référence validée. Image 2 : quatre rendus du candidat " + args.case +
        ", de gauche à droite face, trois-quarts, profil, dos. Image 3 : détail de son visage. "
        "Compare les rendus à la référence. Examine surtout l'identité et le visage : yeux, "
        "sourire, proportions adultes, coiffure, puis tenue et couleurs. Distingue ressemblance "
        "et finition (surfaces propres, détails lisibles, coutures, défauts). Pour profil et dos, "
        "la fiche de face ne prouve pas la géométrie cachée : indique cette limite. "
        "Ne déduis pas une technique ni un auteur. Note honnêtement sur 20 sans arrondir "
        "vers une note de complaisance. Réponds uniquement en JSON : "
        '{"candidat":"' + args.case + '","vues":['
        '{"vue":"face","ressemblance":0,"finition":0,"observations":"..."},'
        '{"vue":"trois-quarts","ressemblance":0,"finition":0,"observations":"..."},'
        '{"vue":"profil","ressemblance":0,"finition":0,"observations":"..."},'
        '{"vue":"dos","ressemblance":0,"finition":0,"observations":"..."}],'
        '"globale":{"ressemblance":0,"finition":0,"visage":"...","limites":"..."}}')
    payload = {'model': args.model, 'stream': False, 'think': False, 'format': 'json',
        'messages': [{'role': 'user', 'content': prompt,
            'images': [encode(args.reference, (768, 1024)), encode(args.sheet, (1536, 768)), encode(args.face, (512, 512))]}],
        'options': {'temperature': 0, 'num_ctx': 16384, 'num_predict': 2500}, 'keep_alive': '5m'}
    metadata = {**payload, 'messages': [{'role': 'user', 'content': prompt, 'images': ['reference', 'sheet', 'face']}]}
    metadata['images_sha256_after_resize'] = [hashlib.sha256(base64.b64decode(value)).hexdigest() for value in payload['messages'][0]['images']]
    (args.out / (args.case + '-request.json')).write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding='utf-8')
    start = time.monotonic()
    request = urllib.request.Request(args.endpoint + '/api/chat', data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=1200) as response:
        result = json.load(response)
    (args.out / (args.case + '-raw.json')).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    parsed = json.loads(result['message']['content'])
    if len(parsed.get('vues', [])) != 4:
        raise ValueError('Le juge doit examiner les quatre vues')
    for score in parsed['vues'] + [parsed['globale']]:
        for key in ['ressemblance', 'finition']:
            if not isinstance(score[key], (int, float)) or not 0 <= score[key] <= 20:
                raise ValueError('Note invalide')
    parsed['mesure'] = {'seconds': time.monotonic() - start, 'model': result['model'],
        'prompt_eval_count': result.get('prompt_eval_count'), 'eval_count': result.get('eval_count')}
    (args.out / (args.case + '-verdict.json')).write_text(json.dumps(parsed, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(parsed, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
