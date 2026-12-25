# Corpus synthétique de transcription

Six phrases françaises neutres, sans voix réelle ni donnée personnelle, dites par la voix de synthèse
Piper `fr_FR-siwis-medium` (corpus SIWIS, CC BY 4.0), `--noise_scale 0 --noise_w 0`, puis
rééchantillonnées en 16 kHz mono avec 300 ms de silence final. Le texte de référence est dans
`phrases.json`. Ces fichiers servent aux mesures CPU contre GPU de `scripts/bench-voice-stt.ts`.
