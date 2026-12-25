"""Independent visual judge on gpu-worker; reference calibration precedes pairs."""
import argparse
import base64
import io
import json
import os
import time
import urllib.request
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ENDPOINT = ''
MODEL = 'qwen3.6:35b-a3b-q4_K_M'
REFERENCE: Path


def encode(path):
    image = Image.open(path).convert('RGB')
    image.thumbnail((1800, 1800), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    image.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode()


def call(name, prompt, images, output):
    output.mkdir(parents=True, exist_ok=True)
    payload = dict(model=MODEL, stream=False, think=False,
        messages=[dict(role='user', content=prompt, images=[encode(p) for p in images])],
        options=dict(temperature=0, seed=16, num_ctx=16384, num_predict=1800), keep_alive='5m')
    # Requests include the actual image bytes for reproducibility.
    (output/(name+'-request.json')).write_text(json.dumps(payload))
    req = urllib.request.Request(ENDPOINT+'/api/chat', data=json.dumps(payload).encode(),
                                headers={'Content-Type':'application/json'})
    started = time.time()
    with urllib.request.urlopen(req, timeout=900) as response:
        result = json.load(response)
    (output/(name+'-raw.json')).write_text(json.dumps(result, indent=2, ensure_ascii=False)+'\n')
    content = result.get('message', {}).get('content','')
    (output/(name+'-answer.txt')).write_text(content+'\n')
    print(name, 'seconds', round(time.time()-started,2), content, flush=True)
    return result


def calibrate(out):
    show = urllib.request.Request(ENDPOINT+'/api/show', data=json.dumps(dict(model=MODEL)).encode(),headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(show,timeout=30) as r:
        metadata=json.load(r)
    out.mkdir(parents=True,exist_ok=True)
    (out/'model.json').write_text(json.dumps(metadata,indent=2,ensure_ascii=False))
    call('00-reference', '''Tu es un juge visuel indépendant. Les deux images jointes sont exactement la même fiche de référence D2 approuvée. Évalue d'abord la fiche elle-même : beauté sur 20, finition sur 20 et ressemblance de la seconde image à la première sur 20. Explique les limites de ces notes. Aucune 3D candidate n'est présentée. Réponds en français avec des chiffres et des observations strictement visibles. Si tu ne vois pas les images, dis-le.''', [REFERENCE,REFERENCE], out)


def make_board(paths, labels, target):
    width,height=540,760
    canvas=Image.new('RGB',(3*width,height+45+360),(240,231,216))
    draw=ImageDraw.Draw(canvas)
    font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',24)
    for i,(path,label) in enumerate(zip(paths,labels)):
        source=Image.open(path).convert('RGBA')
        image=Image.new('RGBA',source.size,(165,161,151,255))
        image.alpha_composite(source)
        image=image.convert('RGB')
        detail=image.crop((205,50,515,365))
        detail.thumbnail((width,350),Image.Resampling.LANCZOS)
        canvas.paste(detail,(i*width+(width-detail.width)//2,height+50))
        image.thumbnail((width,height),Image.Resampling.LANCZOS)
        canvas.paste(image,(i*width+(width-image.width)//2,45+(height-image.height)//2))
        draw.text((i*width+20,10),label,fill=(40,35,30),font=font)
    canvas.save(target)


def compare(out, root):
    if not (out/'00-reference-raw.json').exists():
        raise RuntimeError('Reference must be judged first')
    hybrid=root/'auteur/rendus/lisa-hybride/face.png'
    others={'finition':root/'auteur/planches/finition-face-cadree.png',
            'stablegen':root/'auteur/rendus/lisa-stablegen/face.png'}
    mapping=[]
    for label, other in others.items():
        for reverse in [False,True]:
            first,second=(other,hybrid) if reverse else (hybrid,other)
            name=f'{label}-{int(reverse)}'
            prompt='''La seule image jointe est une planche avec trois colonnes étiquetées. Colonne gauche : référence D2. Colonne centrale : candidat X. Colonne droite : candidat Y. La ligne du bas agrandit les visages au même recadrage. Compare uniquement la ressemblance à la fiche D2. Lequel des deux ressemble le plus à la référence ? Examine visage, yeux, cheveux, proportions, tenue et silhouette. Réponds X, Y ou ÉGALITÉ, puis justifie avec des différences précises visibles. Ne devine pas les méthodes de fabrication. Ne donne aucune note absolue et ne privilégie pas une position. Signale si les éclairages/fonds gênent la comparaison. Réponds en français. Si tu ne peux pas voir une image, dis-le.'''
            board=out/(name+'-board.png')
            make_board([root/'auteur/planches/reference-D2-cadree.png',first,second],['Référence D2','X','Y'],board)
            call(name,prompt,[board],out)
            mapping.append(dict(request=name,X=str(first),Y=str(second)))
            (out/'mapping.json').write_text(json.dumps(mapping,indent=2,ensure_ascii=False))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('mode',choices=['calibrate','compare'])
    parser.add_argument('--root',type=Path,required=True)
    parser.add_argument('--reference',type=Path,required=True)
    parser.add_argument('--ollama-host',default=os.environ.get('OLLAMA_HOST'))
    args=parser.parse_args()
    if not args.ollama_host:
        parser.error('--ollama-host or OLLAMA_HOST is required; choose a GPU inference server explicitly')
    ENDPOINT = args.ollama_host.rstrip('/')
    REFERENCE = args.reference
    out=args.root/'auteur/juge'
    if args.mode=='calibrate': calibrate(out)
    else: compare(out,args.root)
