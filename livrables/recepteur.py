#!/usr/bin/env python3
"""Boîte d'entrée Alexa → Lisa (7/11/2026).

Alexa dépose messages et ordres dans deux boîtes distinctes. Elle lit seulement
les réponses et l'état déjà préparés. Aucun outil, modèle ni ordre n'est exécuté ici.

Écoute 127.0.0.1 seulement (Tailscale Funnel, s'il est activé, est le seul
passage depuis Internet, et sur le seul chemin /alexa/entree).

Contrôles, dans l'ordre : chemin, taille, signature HMAC-SHA256 du corps +
horodatage (secret partagé avec la Lambda), fraîcheur (5 min), rejeu
(identifiant de requête Alexa déjà vu), débit (20 / min), longueur du texte.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

DOSSIER = Path(os.environ.get("LISA_ENTREE_DOSSIER", Path.home() / ".local/share/lisa-entree-alexa"))
BOITE = DOSSIER / "boite.jsonl"
JOURNAL = DOSSIER / "journal.log"
CHEMIN = "/alexa/entree"
HOTE = os.environ.get("LISA_ENTREE_HOTE", "127.0.0.1")
PORT = int(os.environ.get("LISA_ENTREE_PORT", "8790"))
TAILLE_MAX = 4096
TEXTE_MAX = 500
FRAICHEUR_S = 300
DEBIT_PAR_MIN = 20

_verrou = Lock()
_vus: deque[str] = deque(maxlen=2000)
_recents: deque[float] = deque()


def lire_secret() -> bytes:
    return (DOSSIER / "secret").read_text().strip().encode()


def signature(secret: bytes, horodatage: str, corps: bytes) -> str:
    return hmac.new(secret, horodatage.encode() + b"." + corps, hashlib.sha256).hexdigest()


def journal(ligne: str) -> None:
    with open(JOURNAL, "a", encoding="utf-8") as f:
        f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {ligne}\n")


def verifier(entetes, corps: bytes, secret: bytes, maintenant: float) -> tuple[int, str, dict | None]:
    """Rend (code HTTP, motif, message). Fonction pure, testée à part."""
    code, motif = verifier_signature(entetes, corps, secret, maintenant)
    if code != 200:
        return code, motif, None
    try:
        msg = json.loads(corps)
    except (ValueError, UnicodeError):
        return 400, "JSON illisible", None
    if not isinstance(msg, dict):
        return 400, "objet attendu", None
    if "lecture" in msg:
        lectures = ("etat", "reponse", "questions") if os.environ.get("CODEBUDDY_ALEXA_QUESTIONS") == "true" else ("etat", "reponse")
        if set(msg) != {"lecture"} or msg["lecture"] not in lectures:
            return 400, "lecture refusée", None
        return 200, "ok", msg
    if "question" in msg:
        if (os.environ.get("CODEBUDDY_ALEXA_QUESTIONS") != "true" or
                set(msg) != {"question", "choix", "mode"} or
                not isinstance(msg["question"], str) or not re.fullmatch(r"[a-f0-9-]{36}", msg["question"]) or
                not isinstance(msg["choix"], str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,40}", msg["choix"]) or
                msg["mode"] not in ("toucher", "voix")):
            return 400, "réponse refusée", None
        return 200, "ok", msg
    if set(msg) - {"texte", "requete", "locale", "destination"}:
        return 400, "champ refusé", None
    destination = msg.get("destination", "lisa")
    if destination not in ("lisa", "flotte"):
        return 400, "destination refusée", None
    texte = msg.get("texte", "")
    ident = msg.get("requete", "")
    if not isinstance(texte, str) or not isinstance(ident, str):
        return 400, "texte et identifiant attendus", None
    texte = texte.strip()
    if not texte:
        return 400, "texte vide", None
    if len(texte) > TEXTE_MAX or len(ident) > 512:
        return 413, "texte ou identifiant trop long", None
    if not ident:
        return 400, "identifiant absent", None
    return 200, "ok", {"texte": texte, "requete": ident, "locale": str(msg.get("locale", ""))[:10],
                        "destination": destination}


def verifier_signature(entetes, corps: bytes, secret: bytes, maintenant: float) -> tuple[int, str]:
    horodatage = entetes.get("X-Lisa-Horodatage", "")
    sig = entetes.get("X-Lisa-Signature", "")
    if not horodatage or not sig:
        return 401, "signature absente"
    attendue = signature(secret, horodatage, corps)
    if not re.fullmatch(r"[a-fA-F0-9]{64}", sig) or not hmac.compare_digest(attendue, sig):
        return 401, "signature fausse"
    try:
        stamp = float(horodatage)
        if not math.isfinite(stamp) or abs(maintenant - stamp) > FRAICHEUR_S:
            return 401, "horodatage périmé"
    except ValueError:
        return 400, "horodatage illisible"
    return 200, "ok"


def lire_prepare(lecture: str) -> dict:
    """Allowlist only. No write, cursor, arbitrary path or subprocess on this route."""
    if lecture not in ("etat", "reponse"):
        raise ValueError("lecture refusée")
    fichier = DOSSIER / ("etat-court.json" if lecture == "etat" else "reponses.jsonl")
    try:
        with fichier.open("rb") as stream:
            data = stream.read(256 * 1024 + 1)
        if len(data) > 256 * 1024:
            return {}
        if lecture == "etat":
            etat = json.loads(data)
            if not isinstance(etat, dict) or set(etat) != {"version", "genere", "actifs", "verdicts", "quotas", "lignes", "texte"}:
                return {}
            if not isinstance(etat["genere"], int) or not 0 <= time.time() - etat["genere"] <= 900:
                return {}  # A stopped timer must never claim the fleet is current.
            lignes = etat["lignes"]
            if not isinstance(lignes, list) or not 3 <= len(lignes) <= 5:
                return {}
            if not all(isinstance(s, str) and len(s) <= 160 and not re.search(r"[<>/@\\]|CCAS|https?", s, re.I) for s in lignes):
                return {}
            return {"texte": " ".join(lignes)[:300], "lignes": lignes}
        responses = {}
        for line in data.split(b"\n")[:-1]:
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or len(row) != 1:
                    continue
                request, answer = next(iter(row.items()))
                if not isinstance(answer, dict):
                    continue
                text, order = answer.get("texte"), answer.get("ordre")
                if (isinstance(text, str) and 0 < len(text) <= 300 and
                        not re.search(r"[<>\x00-\x1f]", text) and isinstance(order, int) and order > 0):
                    responses[request] = {"requete": request, "texte": text, "ordre": order}
            except (ValueError, UnicodeError):
                continue
        ordered = sorted(responses.values(), key=lambda row: row["ordre"], reverse=True)[:64]
        return {**ordered[0], "reponses": ordered} if ordered else {}
    except (OSError, ValueError, UnicodeError, TypeError):
        return {}


def lire_question() -> dict:
    """Projection d'un instantané atomique écrit uniquement par Lisa."""
    if os.environ.get("CODEBUDDY_ALEXA_QUESTIONS") != "true":
        return {}
    try:
        with (DOSSIER / "questions.json").open("rb") as stream:
            raw = stream.read(256 * 1024 + 1)
        if len(raw) > 256 * 1024:
            return {}
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("questions"), list):
            return {}
        for q in data["questions"][:128]:
            if (not isinstance(q, dict) or q.get("status") != "pending" or
                    not isinstance(q.get("expiresAt"), int) or q["expiresAt"] <= time.time() * 1000):
                continue
            if (not isinstance(q.get("id"), str) or not re.fullmatch(r"[a-f0-9-]{36}", q["id"]) or
                    q.get("classe") not in ("info", "confirmation", "irreversible", "argent") or
                    not isinstance(q.get("texte"), str) or not 0 < len(q["texte"]) <= 300 or
                    re.search(r"[<>\x00-\x1f]", q["texte"]) or not isinstance(q.get("choix"), list) or
                    not 2 <= len(q["choix"]) <= 4):
                continue
            choices = q["choix"]
            if not all(isinstance(c, dict) and isinstance(c.get("id"), str) and
                       re.fullmatch(r"[a-zA-Z0-9_-]{1,40}", c["id"]) and
                       isinstance(c.get("texte"), str) and 0 < len(c["texte"]) <= 80 and
                       not re.search(r"[<>\x00-\x1f]", c["texte"]) for c in choices):
                continue
            return {"id": q["id"], "texte": q["texte"], "classe": q["classe"],
                    "expiresAt": q["expiresAt"], "choix": choices if q["classe"] != "argent" else []}
    except (OSError, ValueError, UnicodeError, TypeError):
        pass
    return {}


def transmettre_reponse(corps: bytes, entetes) -> tuple[int, dict]:
    """Même corps/HMAC vers Lisa, loopback seulement ; aucune écriture ici."""
    port = os.environ.get("CODEBUDDY_ALEXA_QUESTIONS_SERVER_PORT", "3000")
    if not port.isdigit() or not 1 <= int(port) <= 65535:
        return 503, {"ok": False, "status": "unavailable"}
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/alexa/questions/reponse", corps,
        {"Content-Type": "application/json", "X-Lisa-Horodatage": entetes.get("X-Lisa-Horodatage", ""),
         "X-Lisa-Signature": entetes.get("X-Lisa-Signature", "")}, method="POST")
    try:
        try:
            response = urllib.request.urlopen(req, timeout=0.4)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            payload = json.loads(response.read(4097))
            status = payload.get("status")
            if status not in ("accepted", "already_answered", "expired", "cancelled", "unknown",
                              "invalid_choice", "voice_forbidden", "money_forbidden"):
                return 503, {"ok": False, "status": "unavailable"}
            return response.code, {"ok": status == "accepted", "status": status}
    except (OSError, ValueError, TypeError):
        return 503, {"ok": False, "status": "unavailable"}


class Gestionnaire(BaseHTTPRequestHandler):
    server_version = "lisa-entree"
    sys_version = ""

    def log_message(self, *args):  # pas de journal du serveur HTTP (il cite le chemin, pas le texte)
        pass

    def _repondre(self, code: int, motif: str) -> None:
        self._json(code, {"ok": code == 200, "motif": motif})

    def _json(self, code: int, payload: dict) -> None:
        corps = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(corps)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(corps)

    def do_GET(self):
        self._repondre(404, "introuvable")

    def do_POST(self):
        # « / » : Tailscale Funnel avec --set-path retire le préfixe avant de transmettre.
        if self.path not in (CHEMIN, "/"):
            return self._repondre(404, "introuvable")
        try:
            taille = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self._repondre(400, "taille illisible")
        if taille <= 0 or taille > TAILLE_MAX:
            return self._repondre(413, "taille refusée")
        self.connection.settimeout(2)
        corps = self.rfile.read(taille)
        maintenant = time.time()
        code, motif, msg = verifier(self.headers, corps, lire_secret(), maintenant)
        if msg is None:
            journal(f"REFUS {code} {motif}")
            return self._repondre(code, motif)
        with _verrou:
            while _recents and maintenant - _recents[0] > 60:
                _recents.popleft()
            if len(_recents) >= DEBIT_PAR_MIN:
                journal("REFUS 429 débit")
                return self._repondre(429, "trop de messages")
            _recents.append(maintenant)
            if "lecture" in msg:
                donnees = lire_question() if msg["lecture"] == "questions" else lire_prepare(msg["lecture"])
                return self._json(200, {"ok": True, "donnees": donnees})
            if "question" in msg:
                code, payload = transmettre_reponse(corps, self.headers)
                return self._json(code, payload)
            if msg["requete"] in _vus:
                journal("REFUS 409 rejeu")
                return self._repondre(409, "déjà reçu")
            ligne = {
                "recu": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "source": "alexa:flotte" if msg["destination"] == "flotte" else "alexa:lisa-maison",
                "texte": msg["texte"],
                "locale": msg["locale"],
                "requete": msg["requete"],
                "lu": False,
            }
            boite = DOSSIER / "flotte.jsonl" if msg["destination"] == "flotte" else BOITE
            fd = os.open(boite, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as f:
                f.write(json.dumps(ligne, ensure_ascii=False) + "\n")
                f.flush()
                os.fsync(f.fileno())
            _vus.append(msg["requete"])
        journal(f"DÉPÔT {len(msg['texte'])} caractères")
        self._repondre(200, "transmis")


def main() -> int:
    DOSSIER.mkdir(parents=True, exist_ok=True)
    lire_secret()  # échoue tôt si le secret manque
    serveur = ThreadingHTTPServer((HOTE, PORT), Gestionnaire)
    journal(f"DÉMARRAGE {HOTE}:{PORT}{CHEMIN}")
    try:
        serveur.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
