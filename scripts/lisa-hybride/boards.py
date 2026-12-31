"""Technical contact sheets, no generative image edits or facial retouching."""
import json
import argparse
from pathlib import Path
from PIL import Image,ImageDraw,ImageFont
import numpy as np

parser = argparse.ArgumentParser()
parser.add_argument('--root', type=Path, required=True)
parser.add_argument('--reference', type=Path, required=True)
parser.add_argument('--finished', type=Path, required=True)
args = parser.parse_args()
ROOT, REF, FIN = args.root, args.reference, args.finished
OUT=ROOT/'auteur/planches'
FONT='/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'


def font(size):return ImageFont.truetype(FONT,size)


def opaque(path,bg=(165,161,151)):
    image=Image.open(path).convert('RGBA')
    base=Image.new('RGBA',image.size,bg+(255,));base.alpha_composite(image)
    return base.convert('RGB')


def grid(images,labels,target,columns,cell=(360,486),title=''):
    rows=(len(images)+columns-1)//columns
    w,h=cell;header=50 if title else 0
    board=Image.new('RGB',(columns*w,header+rows*(h+38)),(240,231,216));draw=ImageDraw.Draw(board)
    if title:draw.text((16,12),title,font=font(20),fill=(40,35,30))
    for index,(image,label) in enumerate(zip(images,labels)):
        x=(index%columns)*w;y=header+(index//columns)*(h+38)
        image=image.copy();image.thumbnail(cell,Image.Resampling.LANCZOS)
        board.paste(image,(x+(w-image.width)//2,y+38+(h-image.height)//2))
        draw.text((x+12,y+8),label,font=font(18),fill=(40,35,30))
    board.save(target)


def main():
    OUT.mkdir(parents=True,exist_ok=True)
    # Match top of head and bottom of shoes to passe-4 without stretching.
    reference=Image.open(REF).convert('RGB')
    scale=(908-69)/(1437-44)
    size=(round(reference.width*scale),round(reference.height*scale))
    framed=Image.new('RGB',(720,972),(255,243,222))
    framed.paste(reference.resize(size,Image.Resampling.LANCZOS),
                 (round(360-512*scale),round(69-44*scale)))
    framed.save(OUT/'reference-D2-cadree.png')
    finition=opaque(FIN/'final-face.png')
    finition.save(OUT/'finition-face-cadree.png')
    stable=opaque(ROOT/'auteur/rendus/lisa-stablegen/face.png')
    hybrid=opaque(ROOT/'auteur/rendus/lisa-hybride/face.png')
    for image,name in [(stable,'stablegen-face-cadree'),(hybrid,'hybride-face-cadree')]: image.save(OUT/(name+'.png'))
    labels=['Fiche D2','Finition — passe 4','StableGen A','Hybride B + A']
    images=[framed,finition,stable,hybrid]
    grid(images,labels,OUT/'fiche-D2-finition-StableGen-hybride.png',4,
         title='Lisa — cadrage commun ; reference 2D alignee en hauteur')
    crop=(205,50,515,365)
    grid([im.crop(crop) for im in images],labels,OUT/'visages-D2-finition-StableGen-hybride.png',4,
         cell=(360,366),title='Visages — meme recadrage, sans retouche')
    angles=['face','trois-quarts','profil','dos'];metrics=[]
    for label in ['lisa','tasse','panier']:
        imgs=[];captions=[]
        for angle in angles:
            for variant in ['A','B','hybride']:
                path=ROOT/'auteur/rendus'/(label+'-'+variant)/(angle+'.png')
                im=Image.open(path).convert('RGBA');arr=np.asarray(im)/255
                mask=arr[...,3]>.98
                luma=arr[...,:3]@np.array([.2126,.7152,.0722])
                metrics.append(dict(object=label,variant=variant,angle=angle,
                     opaque_pixels=int(mask.sum()),dark_pixels=int(((luma<.08)&mask).sum()),
                     dark_percent=100*float(((luma<.08)&mask).sum())/max(1,int(mask.sum()))))
                imgs.append(opaque(path));captions.append(angle+' · '+variant)
        grid(imgs,captions,OUT/(label+'-A-B-hybride-4-angles.png'),3,
             cell=(360,486) if label=='lisa' else (360,360),
             title=label+' — A couleurs / B forme / hybride (essai interne)')
    (ROOT/'auteur/preuves/mesures-rendus.json').write_text(json.dumps(dict(
        definition='sRGB luminance < .08 among alpha > .98; includes intentional dark eyes/hair/shoes, not an artifact detector',
        measurements=metrics,reference_framing=dict(scale=scale,reference_head_y=44,reference_feet_y=1437,
            target_head_y=69,target_feet_y=908,stretch=False),
        finition='Exact passe-4 PNGs; original .blend no longer available. Camera, lights and AgX reproduced; reference is 2D, no claim of recovered camera.'),indent=2,ensure_ascii=False)+'\n')
    print('BOARDS',len(list(OUT.glob('*.png'))),'METRICS',len(metrics))


if __name__=='__main__':main()
