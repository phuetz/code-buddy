#!/usr/bin/env python3
"""Probe the real CLI over stdio; store exact JSON bytes under ignored _qa/."""
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys

root = Path.cwd()
phase = sys.argv[1] if len(sys.argv) > 1 else 'baseline'
built = '--dist' in sys.argv[2:]
qa = root / '_qa/mcp-compact'
artifacts = qa / 'artifacts'
workspace = qa / 'workspace'
if phase == 'compare':
    reference = (artifacts / 'baseline-wire.json').read_bytes()
    different = [name for name in ('after', 'false')
                 if (artifacts / f'{name}-wire.json').read_bytes() != reference]
    print('Different from baseline: ' + ', '.join(different) if different
          else 'after and false match baseline byte for byte')
    raise SystemExit(bool(different))
for directory in (artifacts, workspace, qa / 'home'):
    directory.mkdir(parents=True, exist_ok=True)
(workspace / 'lecture.txt').write_text('MCP compact proof\n')
env = {
    'PATH': os.environ['PATH'], 'HOME': str(qa / 'home'),
    'USERPROFILE': str(qa / 'home'), 'NO_COLOR': '1', 'CI': '1', 'LOG_LEVEL': 'error',
}
if phase.startswith('compact') or phase == 'false':
    env['CODEBUDDY_MCP_COMPACT'] = 'true' if phase.startswith('compact') else 'false'
transcript = []
stderr = (artifacts / f'{phase}-stderr.log').open('wb')
entry = ['node', str(root / 'dist/index.js')] if built else [
    'node', '--import', str(root / 'node_modules/tsx/dist/loader.mjs'), str(root / 'src/index.ts'),
]
child = subprocess.Popen(entry + ['mcp', 'serve'], cwd=workspace, env=env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr)
selector = selectors.DefaultSelector()
selector.register(child.stdout, selectors.EVENT_READ)
sequence = 0


def send(message):
    wire = json.dumps(message, separators=(',', ':')).encode() + b'\n'
    transcript.append(b'IN ' + wire)
    child.stdin.write(wire)
    child.stdin.flush()


def request(method, params=None):
    global sequence
    sequence += 1
    message = {'jsonrpc': '2.0', 'id': sequence, 'method': method}
    if params is not None:
        message['params'] = params
    send(message)
    while True:
        if not selector.select(60):
            raise RuntimeError(f'Timeout: {method}')
        line = child.stdout.readline()
        if not line:
            raise RuntimeError(f'CLI exited: {child.poll()}; see {phase}-stderr.log')
        transcript.append(b'OUT ' + line)
        parsed = json.loads(line)
        if parsed.get('id') == sequence:
            return line.rstrip(b'\r\n'), parsed


try:
    request('initialize', {
        'protocolVersion': '2024-11-05', 'capabilities': {},
        'clientInfo': {'name': 'compact-qa', 'version': '1'},
    })
    send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
    wire, response = request('tools/list')
    if 'result' not in response:
        raise RuntimeError(response)
    result = json.dumps(response['result'], separators=(',', ':'), ensure_ascii=False).encode()
    (artifacts / f'{phase}-wire.json').write_bytes(wire)
    (artifacts / f'{phase}-result.json').write_bytes(result)
    if phase.startswith('compact'):
        for name, arguments in [
            ('tool_search', {'query': 'read_file', 'max_results': 1}),
            ('tool_call', {'name': 'read_file', 'arguments': {'path': str(workspace / 'lecture.txt')}}),
            ('tool_call', {'name': 'create_file', 'arguments': {'path': str(workspace / 'forbidden.txt'), 'content': 'no'}}),
        ]:
            _, outcome = request('tools/call', {'name': name, 'arguments': arguments})
            expected_error = name == 'tool_call' and arguments['name'] == 'create_file'
            assert outcome['result'].get('isError', False) == expected_error, outcome
            if name == 'tool_call' and not expected_error:
                assert 'MCP compact proof' in json.dumps(outcome), outcome
    token_script = "const fs=require('fs'), e=require('tiktoken').get_encoding('o200k_base'); console.log(JSON.stringify(process.argv.slice(1).map(p=>e.encode(fs.readFileSync(p,'utf8')).length)));e.free()"
    tokens = json.loads(subprocess.check_output([
        'node', '-e', token_script, str(artifacts / f'{phase}-wire.json'), str(artifacts / f'{phase}-result.json'),
    ], cwd=root, env=env))
    metrics = {
        'phase': phase, 'tools': [tool['name'] for tool in response['result']['tools']],
        'wireBytes': len(wire), 'wireTokens': tokens[0], 'resultBytes': len(result),
        'resultTokens': tokens[1], 'tokenizer': 'tiktoken/o200k_base',
    }
    (artifacts / f'{phase}-metrics.json').write_text(json.dumps(metrics, indent=2) + '\n')
    print(json.dumps(metrics))
finally:
    child.stdin.close()
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    selector.close()
    stderr.close()
    (artifacts / f'{phase}-transcript.log').write_bytes(b''.join(transcript))
