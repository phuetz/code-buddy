"""Chaque garde doit faire échouer les mêmes tests si elle est retirée.
Ne touche qu'aux nouveaux fichiers de ce lot ; restauration exacte en finally.
"""
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
DEST = Path(os.environ['CODEBUDDY_QUESTIONS_QA_DIR'])
hub = ROOT / 'src/server/questions/question-hub.ts'
route = ROOT / 'src/server/routes/alexa-questions.ts'
mutations = [
    ('concurrence', hub, 'const current = this.tail.then(async () => {', 'const current = Promise.resolve().then(async () => {', 'tests/server/shared-questions.test.ts'),
    ('expiration', hub, 'if (q.expiresAt <= this.now()) {', 'if (false) {', 'tests/server/shared-questions.test.ts'),
    ('inconnu', hub, "if (!q) return { status: 'unknown' };", "if (!q) return { status: 'accepted' };", 'tests/server/shared-questions.test.ts'),
    ('premiere-reponse', hub, "if (q.status !== 'pending') return", 'if (false) return', 'tests/server/shared-questions.test.ts'),
    ('voix', hub, "if (source === 'alexa-voice' && q.classe !== 'info')", 'if (false)', 'tests/server/shared-questions.test.ts'),
    ('argent', hub, "if (source !== 'android' && q.classe === 'argent')", 'if (false)', 'tests/server/shared-questions.test.ts'),
    ('hmac', route, "if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {", 'if (false) {', 'tests/server/alexa-question-route.test.ts'),
]
results = []
for name, file, before, after, test in mutations:
    if len(sys.argv) > 1 and name not in sys.argv[1:]:
        continue
    original = file.read_bytes()
    try:
        source = original.decode()
        assert source.count(before) == 1, name
        file.write_text(source.replace(before, after))
        result = subprocess.run(['lm-resizer', 'exec', '--', 'npm', 'test', '--', test], cwd=ROOT,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        (DEST / ('mutant-' + name + '.txt')).write_bytes(result.stdout)
        results.append({'garde': name, 'code': result.returncode, 'rouge': result.returncode != 0})
        assert result.returncode != 0, name + ' non détecté'
    finally:
        file.write_bytes(original)
print(json.dumps(results, ensure_ascii=False))
