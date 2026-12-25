#!/usr/bin/env python3
"""Generate a synthetic French audio corpus; no recorded or cloned voice.

This produces input fixtures, not a latency measurement or a replay harness.
The JSONL manifest deliberately contains no speech transcription.
"""
import argparse
import array
import json
import random
import shutil
import subprocess
import sys
import wave
from pathlib import Path

# Two segments and an internal pause exercise the unfinished-turn path.
CASES = [
    ('conversation', ('Bonjour Lisa.',), 0, 'ordinary'),
    ('conversation', ('Comment vas-tu aujourd’hui ?',), 0, 'ordinary'),
    ('conversation', ('Quel temps fait-il ?',), 0, 'ordinary'),
    ('conversation', ('Raconte-moi une histoire courte.',), 0, 'ordinary'),
    ('conversation', ('Je préfère le bleu, pas le rouge.',), 0, 'negation'),
    ('conversation', ('Combien font vingt-trois plus dix-sept ?',), 0, 'numbers'),
    ('conversation', ('Je pensais que', 'nous pourrions discuter.'), 600, 'pause'),
    ('conversation', ('Je voulais te demander si', 'tu aimais les étoiles.'), 700, 'pause'),
    ('conversation', ('Je me demande si', 'la lune change de forme.'), 500, 'pause'),
    ('conversation', ('Merci beaucoup.',), 0, 'ordinary'),
    ('conversation', ('Peux-tu parler moins vite ?',), 0, 'ordinary'),
    ('conversation', ('Non, je ne veux pas de musique.',), 0, 'negation'),
    ('conversation', ('Attends, je change de question.',), 0, 'overlap'),
    ('conversation', ('Stop, laisse-moi terminer.',), 0, 'overlap'),
    ('conversation', ('J’ai une autre idée.',), 0, 'noise'),
    ('act', ('Ouvre le calendrier.',), 0, 'ordinary'),
    ('act', ('Cherche un fichier nommé exemple.',), 0, 'ordinary'),
    ('act', ('Affiche les tâches en cours.',), 0, 'ordinary'),
    ('act', ('Prépare une liste de courses.',), 0, 'ordinary'),
    ('act', ('Ne supprime aucun fichier.',), 0, 'negation'),
    ('act', ('Ajoute trois pommes et deux poires.',), 0, 'numbers'),
    ('act', ('Recherche dans les documents pour', 'trouver le mot jardin.'), 600, 'pause'),
    ('act', ('Je veux te demander de', 'ouvrir les paramètres.'), 700, 'pause'),
    ('act', ('Commence par', 'afficher les dossiers.'), 500, 'pause'),
    ('act', ('Crée une note de test.',), 0, 'ordinary'),
    ('act', ('Lis le premier résultat.',), 0, 'ordinary'),
    ('act', ('Ne lance pas le programme.',), 0, 'negation'),
    ('act', ('Annule, fais autre chose.',), 0, 'overlap'),
    ('act', ('Compte jusqu’à douze.',), 0, 'numbers'),
    ('act', ('Affiche la météo de demain.',), 0, 'noise'),
]


RATE = 16000
# Ground truth is the thresholded synthetic waveform, not a phonetic annotation.
EDGE_THRESHOLD = 50


def synth(espeak, phrase, voice='fr'):
    proc = subprocess.run([espeak, '-v', voice, '-s', '150', '--stdout', phrase],
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    converted = subprocess.run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-ar', str(RATE),
                                '-ac', '1', '-f', 's16le', 'pipe:1'], input=proc.stdout,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
    samples = array.array('h', converted.stdout)
    if sys.byteorder != 'little':
        samples.byteswap()
    start = next((i for i, sample in enumerate(samples) if abs(sample) > EDGE_THRESHOLD), None)
    end = next((i + 1 for i in range(len(samples) - 1, -1, -1)
                if abs(samples[i]) > EDGE_THRESHOLD), None)
    if start is None or end is None:
        raise RuntimeError('synthesized segment has no audible signal')
    return RATE, samples[start:end]


def silence(rate, ms):
    return array.array('h', [0]) * (rate * ms // 1000)


def save(path, rate, samples):
    if sys.byteorder != 'little':
        samples.byteswap()
    with wave.open(str(path), 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples.tobytes())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='new directory, must not already exist')
    parser.add_argument('--espeak', default='espeak-ng')
    args = parser.parse_args()
    executable = shutil.which(args.espeak)
    if not executable:
        parser.error('espeak-ng introuvable')
    if not shutil.which('ffmpeg'):
        parser.error('ffmpeg introuvable')
    args.output.mkdir(parents=True, exist_ok=False)
    rng = random.Random(7102026)
    reference_rate, assistant = synth(executable, 'Voici une réponse artificielle pour vérifier les interruptions pendant la lecture.', 'fr+m3')
    manifest = []
    for index, (kind, segments, pause_ms, scenario) in enumerate(CASES, 1):
        chunks = []
        for segment in segments:
            rate, chunk = synth(executable, segment, 'fr+f3')
            if rate != reference_rate:
                raise RuntimeError('inconsistent sample rate')
            chunks.append(chunk)
        # Allow the adaptive gate a full second of silence before either track.
        human_start = 2400 * rate // 1000 if scenario == 'overlap' else 1500 * rate // 1000
        human = silence(rate, human_start * 1000 // rate)
        pause_start = pause_end = None
        for n, chunk in enumerate(chunks):
            if n:
                pause_start = len(human)
                human.extend(silence(rate, pause_ms))
                pause_end = len(human)
            human.extend(chunk)
        human_end = len(human)
        assistant_start = 1500 * rate // 1000
        assistant_end = assistant_start + len(assistant)
        total = max(human_end, assistant_end if scenario == 'overlap' else 0) + rate * 3 // 2
        human.extend(array.array('h', [0]) * (total - len(human)))
        reference = array.array('h', [0]) * total
        if scenario == 'overlap':
            for pos, value in enumerate(assistant):
                reference[assistant_start + pos] = value // 2
        samples = array.array('h', (max(-32768, min(32767, h + a)) for h, a in zip(human, reference)))
        if scenario == 'noise':
            for pos, value in enumerate(samples):
                samples[pos] = max(-32768, min(32767, value + rng.randint(-100, 100)))
        filename = f'tour-{index:02}.wav'
        save(args.output / filename, rate, samples)
        entry = {'id': index, 'file': filename, 'category': kind,
                 'scenario': scenario, 'internal_pause_ms': pause_ms,
                 'sample_rate_hz': rate, 'samples': len(samples),
                 'speech_start_sample': human_start, 'last_phoneme_end_sample': human_end,
                 'speech_start_ms': human_start * 1000 / rate,
                 'last_phoneme_ms': human_end * 1000 / rate,
                 'ground_truth': 'thresholded_synthetic_signal_abs_gt_50_not_phonetic'}
        if pause_start is not None:
            entry.update(pause_start_sample=pause_start, pause_end_sample=pause_end,
                         pause_start_ms=pause_start * 1000 / rate,
                         pause_end_ms=pause_end * 1000 / rate)
        if scenario == 'overlap':
            human_file = f'tour-{index:02}-humain.wav'
            assistant_file = f'tour-{index:02}-assistant.wav'
            save(args.output / human_file, rate, human)
            save(args.output / assistant_file, rate, reference)
            entry.update(assistant_start_sample=assistant_start, assistant_end_sample=assistant_end,
                         human_reference_file=human_file, assistant_reference_file=assistant_file)
        manifest.append(entry)
    control = silence(reference_rate, 1500)
    control.extend(assistant)
    control.extend(silence(reference_rate, 1500))
    save(args.output / 'controle-lisa-seule.wav', reference_rate, control)
    noise = array.array('h', (rng.randint(-100, 100) for _ in range(reference_rate * 3)))
    save(args.output / 'controle-bruit.wav', reference_rate, noise)
    with (args.output / 'manifest.jsonl').open('x', encoding='utf-8') as out:
        for entry in manifest:
            out.write(json.dumps(entry, ensure_ascii=False) + '\n')
    print(f'{len(manifest)} tours, 2 contrôles, {reference_rate} Hz, {args.output}')


if __name__ == '__main__':
    main()
