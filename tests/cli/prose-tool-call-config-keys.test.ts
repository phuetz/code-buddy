/**
 * The "described but not executed tool call" detector (headless exit code 3)
 * matched ANY `name:` / `"name":` / `name =` key whose value is a known tool:
 * a GitHub Actions workflow (`name: deploy`), a package.json
 * (`"name": "browser"`) or a Cargo.toml (`name = "search"`) in a correct
 * answer made the run fail with exit 3. A key only describes a tool call in a
 * tool-call context (a tool_call/function block, or an arguments key).
 */
import { describe, expect, it } from 'vitest';
import { findUnexecutedProseToolCall, resolveHeadlessTurnExitCode } from '../../src/cli/headless-options.js';

const KNOWN = ['create_file', 'deploy', 'browser', 'search'];

describe('config files in an answer are not tool calls', () => {
  it.each([
    ['a GitHub Actions workflow', ['```yaml', 'name: deploy', 'on:', '  push:', '    branches: [main]', 'jobs:', '  build:', '    runs-on: ubuntu-latest', '```'].join('\n')],
    ['a package.json', '```json\n{\n  "name": "browser",\n  "version": "1.0.0",\n  "private": true\n}\n```'],
    ['a Cargo.toml', '```toml\n[package]\nname = "search"\nversion = "0.1.0"\nedition = "2021"\n```'],
  ])('%s', (_label, answer) => {
    expect(findUnexecutedProseToolCall(answer, KNOWN, [])).toBeNull();
    expect(resolveHeadlessTurnExitCode(answer, KNOWN, [])).toBe(0);
  });

  it('still detects key-based tool calls in a tool-call context', () => {
    expect(resolveHeadlessTurnExitCode('{"name":"create_file","arguments":{"path":"hello.txt"}}', KNOWN, [])).toBe(3);
    expect(resolveHeadlessTurnExitCode('tool_call:\n  name: create_file\n  arguments:\n    path: hello.txt', KNOWN, [])).toBe(3);
    expect(resolveHeadlessTurnExitCode('[tool_call]\nname = "create_file"\npath = "hello.txt"', KNOWN, [])).toBe(3);
  });
});
