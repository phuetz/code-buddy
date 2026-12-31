#!/usr/bin/env python3
"""Record test playback without accessing an audio device."""
import os
from pathlib import Path
import shutil
import sys
import uuid

root = Path(os.environ['GK23_APLAY_LOG_DIR'])
root.mkdir(parents=True, exist_ok=True)
with (root / 'aplay.log').open('a', encoding='utf-8') as log:
    log.write(' '.join(sys.argv[1:]) + '\n')
for argument in sys.argv[1:]:
    source = Path(argument)
    if source.suffix.lower() == '.wav' and source.is_file():
        shutil.copyfile(source, root / (uuid.uuid4().hex + '.wav'))
