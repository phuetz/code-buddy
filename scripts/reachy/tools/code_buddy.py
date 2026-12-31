"""Outils minces : un outil Reachy par outil Code Buddy autorisé, schéma lu sur le serveur.

Le serveur Code Buddy reste seul juge : contrôles, confirmations et exécution.
Un schéma explicite par outil évite qu'un petit modèle local devine les arguments.
"""
import json
import os
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx
from reachy_mini_conversation_app.tools.core_tools import Tool

CONFIG = json.loads(Path(os.environ["CODEBUDDY_REACHY_CONFIG"]).read_text())
BASE = CONFIG["buddyUrl"].rstrip("/")
URL = urlsplit(BASE)
if URL.scheme != "http" or URL.hostname != "127.0.0.1" or URL.username or URL.password or URL.query or URL.fragment:
    raise ValueError("Serveur Code Buddy hors boucle locale")
# Noms des outils de l'application amont : jamais masqués par un outil Code Buddy.
RESERVED = {"camera", "dance", "forget", "go_to_sleep", "head_tracking", "idle_do_nothing", "move_head",
            "play_emotion", "remember", "robot_status", "stop_dance", "stop_emotion", "sweep_look",
            "task_cancel", "task_status", "volume_control"}


def _headers():
    token = os.environ.get("CODEBUDDY_VOICE_REACHY_TOKEN")
    return {"Authorization": "Bearer " + token} if token else {}


def _describe(name):
    """Lit la définition publiée par le serveur ; un outil inconnu fait échouer le démarrage."""
    with httpx.Client(timeout=10, trust_env=False, follow_redirects=False) as client:
        response = client.get(BASE + "/api/tools/" + quote(name, safe=""), headers=_headers())
        response.raise_for_status()
        info = response.json()
    return str(info.get("description") or name), info.get("parameters") or {"type": "object", "properties": {}}


class CodeBuddyTool(Tool):
    """Base non enregistrée : chaque sous-classe porte le nom exact d'un outil Code Buddy."""

    _auto_register = False
    name = "code_buddy"
    description = ""
    parameters_schema = {"type": "object", "properties": {}}

    async def __call__(self, deps, **kwargs):
        try:
            async with httpx.AsyncClient(timeout=30, trust_env=False, follow_redirects=False) as client:
                response = await client.post(BASE + "/api/tools/" + quote(self.name, safe="") + "/execute",
                                             headers=_headers(), json={"parameters": kwargs, "confirmed": False})
                response.raise_for_status()
                return response.json()
        except (httpx.HTTPError, ValueError) as error:
            return {"error": "Appel Code Buddy échoué : " + type(error).__name__}


for _name in CONFIG["tools"]:
    if _name in RESERVED:
        raise ValueError("Nom d'outil réservé par l'application : " + _name)
    _description, _parameters = _describe(_name)
    globals()["CodeBuddy_" + _name] = type("CodeBuddy_" + _name, (CodeBuddyTool,), {
        "__module__": __name__, "_auto_register": True, "name": _name, "parameters_schema": _parameters,
        "description": _description + " Exécuté par Code Buddy ; une confirmation demandée reste à obtenir.",
    })
