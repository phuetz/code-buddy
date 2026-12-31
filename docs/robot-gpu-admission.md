# Admission VRAM de Lisa

`CODEBUDDY_ROBOT_GPU_BUDGET=true` active l’admission pour les lanceurs volontaires. Fournir l’UUID NVIDIA complet dans `CODEBUDDY_ROBOT_GPU_UUID` au processus opérateur qui lance `buddy server`. Les deux variables sont réservées à l’opérateur. Avec le drapeau absent ou `false`, Reachy démarre comme auparavant.

## Politique

Les valeurs livrées sont dans `src/config/data/local-model-policy.json` et peuvent être ajustées via le champ `robotGpuAdmission` de `~/.codebuddy/models/local-model-policy.json`. Le profil peut durcir le plafond de 13 312 Mio ou la marge de 3 072 Mio. La réservation Reachy par défaut est de 4 586 Mio, l’enveloppe voix du relevé du 2 décembre. Adapter cette estimation au profil utilisé.

`getRobotGpuAdmission()` rend l’arbitre partagé dans le processus Buddy lorsque l’opérateur active le drapeau. Un client soumet à `start` un rôle (`voice`, `eyes`, `vlm`, `fleet`), sa réservation en Mio et éventuellement un `AbortSignal`. Son callback crée un enfant direct sur l’UUID fourni. La file départage selon l’ordre voix, yeux, VLM, flotte puis selon l’ordre d’arrivée à priorité égale. La lecture NVML précède immédiatement la réservation et le démarrage. Un refus rejette la promesse avec `RobotGpuAdmissionError.reason`. `getState()` expose la file, le total réservé, le nombre de charges actives et la dernière décision. Une annulation en file retire la demande. Pour un enfant démarré, elle envoie `SIGTERM` et conserve la réservation jusqu’à la sortie. Un échec de démarrage restitue aussi la réservation.

Sur 16 303 Mio, préserver 3 072 Mio donne au plus 13 231 Mio occupés sur la carte. La décision utilise le minimum entre `memory.free` et `memory.total − memory.used`. Elle déduit la demande et la part encore non allouée des réservations actives. Les PID enfants directs sont rapprochés des compteurs NVML de calcul. Leur mémoire mesurée fait déjà partie de l’occupation globale. Un dépassement mesuré de la réservation compte dans le plafond des charges gérées. Quand une mesure par PID manque, la réservation reste entière dans la projection. Une sonde en échec ferme l’admission.

## Couverture

Reachy enregistre son enfant Python comme charge voix. Les clients yeux, VLM et flotte peuvent utiliser l’API du même processus à mesure qu’ils intègrent leurs lanceurs. Le moteur Realtime, les runners Ollama, les autres processus Buddy et les descendants non suivis sont visibles dans la mémoire globale de la carte. La file ne s’étend pas à ces processus. L’admission contrôle le démarrage. Une allocation ultérieure ou une charge extérieure peut consommer la marge après le relevé. Les mesures globales et par PID viennent de deux lectures successives. La carte et les services tiers ne reçoivent aucune commande de limitation ni de nettoyage.

## Banc privé

Confirmer le créneau hors jour rouge auprès du pilote. Dans la copie de travail, renseigner `HOME_QA` avec le HOME isolé, `UUID_GPU` avec l’UUID de la RTX 5070 Ti et `VERROU_GPU` avec le verrou convenu entre les intervenants. `flock -n` conserve le verrou jusqu’à la sortie du banc.

```sh
export HOME="$HOME_QA"
export CODEBUDDY_ROBOT_GPU_BUDGET=true CODEBUDDY_ROBOT_GPU_UUID="$UUID_GPU"
flock -n "$VERROU_GPU" \
  npx --no-install tsx scripts/qa/robot-gpu-admission-bench.ts
```

Le banc lance deux petits processus CUDA privés. Il attend la fin spontanée de la charge hors admission, puis relève les compteurs. Les sorties agrégées associent des alias aux PID possédés. Si un autre banc consulte `/api/ps`, rapprocher le modèle résident et le runner NVML sur la même fenêtre. Garder ses octets VRAM comme deuxième mesure du même poste. L’attribution d’un appel demande une corrélation horodatée à un client identifié.
