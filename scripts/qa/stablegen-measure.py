"""Mesure des rendus RGBA et planches, sans retoucher les rendus sources."""
import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

VIEWS = ['face', 'trois-quarts', 'profil', 'dos']


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('directory', type=Path)
    parser.add_argument('--label', required=True)
    args = parser.parse_args()
    sheet = Image.new('RGB', (4 * 384, 560), '#fff3e0')
    draw = ImageDraw.Draw(sheet)
    results = {}
    for index, view in enumerate(VIEWS):
        path = args.directory / (view + '.png')
        im = Image.open(path).convert('RGBA')
        data = np.asarray(im)
        mask = data[..., 3] >= 250
        if not mask.any():
            raise ValueError('Personnage absent : ' + str(path))
        rgb = data[..., :3].astype(float) / 255.0
        luminance = rgb @ np.array([0.2126, 0.7152, 0.0722])
        results[view] = {'opaque_pixels': int(mask.sum()),
            'dark_luma_srgb_lt_0_10_pixels': int(((luminance < 0.10) & mask).sum()),
            'dark_luma_srgb_lt_0_10_pct': float(100 * (luminance[mask] < 0.10).mean()),
            'dark_all_rgb_lt_32_pct': float(100 * (data[..., :3][mask].max(axis=1) < 32).mean()),
            'dark_luma_srgb_lt_0_05_pct': float(100 * (luminance[mask] < 0.05).mean())}
        bg = Image.new('RGBA', im.size, '#fff3e0')
        bg.alpha_composite(im)
        frame = bg.convert('RGB').resize((384, 512), Image.Resampling.LANCZOS)
        sheet.paste(frame, (384 * index, 32))
        draw.text((384 * index + 16, 12), args.label + ' / ' + view, fill='#30243a')
        if view == 'face':
            ys, xs = np.where(mask)
            x0, x1, y0, y1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())
            width, height = x1 - x0, y1 - y0
            box = (int(x0 + width * 0.22), int(y0 + height * 0.06), int(x0 + width * 0.78), int(y0 + height * 0.27))
            ImageOps.pad(bg.convert('RGB').crop(box), (512, 512), method=Image.Resampling.LANCZOS, color='#fff3e0').save(args.directory / 'visage.png')
            face_mask = mask[box[1]:box[3], box[0]:box[2]]
            face_luma = luminance[box[1]:box[3], box[0]:box[2]]
            results[view]['face_region_dark_pct'] = float(100 * (face_luma[face_mask] < 0.10).mean())
            results[view]['face_region_box'] = box
    count = sum(v['opaque_pixels'] for v in results.values())
    dark = sum(v['dark_luma_srgb_lt_0_10_pixels'] for v in results.values())
    output = {'definition': 'RGB sRGB du PNG, luminance pondérée Rec.709 < 0.10, alpha >= 250. Fond et bords semi-transparents exclus.',
        'limite': 'Cheveux, costume et chaussures volontairement sombres comptés aussi. Ce taux seul ne mesure pas les défauts.',
        'weighted_dark_pct': 100 * dark / count, 'views': results}
    (args.directory / 'mesures.json').write_text(json.dumps(output, ensure_ascii=False, indent=2))
    sheet.save(args.directory / 'planche.png')
    print(json.dumps(output, ensure_ascii=False))


if __name__ == '__main__':
    main()
