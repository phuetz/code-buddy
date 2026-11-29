require('node:fs').writeFileSync(process.env.TEST_CHILD_PID, String(process.pid));
const mode = process.env.TEST_DAEMON_CHILD;
if (mode === 'private' || mode === 'guard') {
  process.send({ type: 'codebuddy-daemon-startup-failed', reason: mode === 'private' ? 'private-storage' : 'restart-loop', diagnostic: mode === 'private' ? 'Refus privé : chmod 700 sur le chemin. Aucun droit existant n’a été modifié.' : 'Restart loop detected: cinq démarrages instables.' }, () => process.exit(78));
} else if (mode === 'unknown78') {
  process.exit(78);
} else if (mode === 'error') {
  process.exit(1);
} else if (mode === 'ready') {
  setTimeout(() => process.send({ type: 'codebuddy-daemon-ready' }), 100);
  setInterval(() => {}, 1000);
} else {
  setInterval(() => {}, 1000);
}
