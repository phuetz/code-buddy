"""Hardware-free probe of the real ear entrypoint, including the historical VAD."""
import importlib.util
import json
import os
import struct
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('ear', 'buddy-vision/ear.py')
ear = importlib.util.module_from_spec(spec)
if os.environ.get('QA_EAR_BASE'):
    import subprocess
    source = subprocess.check_output(['git', 'show', os.environ['QA_EAR_BASE'] + ':buddy-vision/ear.py'], text=True)
    exec(compile(source, 'ear-base.py', 'exec'), ear.__dict__)
else:
    spec.loader.exec_module(ear)
ear.now_ms = lambda: 1000
events = []
ear.ensure_runtime_imports = lambda: None
ear.np = SimpleNamespace(frombuffer=lambda raw, **kw: raw, int16=None)
ear.rms_norm = lambda raw: abs(struct.unpack('<h', raw[:2])[0]) / 32768
ear.write_wav = lambda *args: None
ear.open_arecord = lambda: SimpleNamespace(kill=lambda: None, terminate=lambda: None, wait=lambda **kw: None)
class Bridge:
    def __init__(self, *args): pass
    def connect(self): pass
    def emit(self, kind, salience, payload): events.append({'kind': kind, 'payload': payload})
ear.Bridge = Bridge
pause = int(os.environ['QA_PAUSE_MS']) // 20
frames = iter([b'\0' * 640] * 25 + [struct.pack('<h', 3000) * 320] * 30 +
              [b'\0' * 640] * pause + [struct.pack('<h', 3000) * 320] * 30 + [b'\0' * 640] * 150)
def read(*args):
    try: return next(frames)
    except StopIteration: raise KeyboardInterrupt
ear.read_frame = read
try: ear.main([])
except KeyboardInterrupt: pass
print(json.dumps(events))
