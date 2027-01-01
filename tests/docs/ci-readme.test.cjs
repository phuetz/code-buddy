const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const assert = require('node:assert/strict');

function checkCiReadme() {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const readme = readFileSync('README.md', 'utf8');
  assert.match(ci, /github\.event_name == 'pull_request' && fromJSON\('\["ubuntu-24\.04","windows-latest"\]'\)/);
  assert.match(ci, /fromJSON\('\["ubuntu-24\.04","windows-latest","macos-latest"\]'\)/);
  assert.match(ci, /os: \$\{\{ \(!startsWith\(github\.head_ref, 'publication\/'\) && github\.event_name == 'pull_request'/);
  assert.ok(/pull requests from a `publication\/\*` branch/i.test(readme), 'README must describe the publication matrix');
  assert.ok(/CI runs Linux and Windows on pull requests/i.test(readme), 'README must describe the pull request matrix');
  assert.ok(/macOS (?:also runs|is added) on pushes to `main` and `develop`/i.test(readme), 'README must describe the push matrix');
}

module.exports = { checkCiReadme };
if (require.main === module) test('README describes the pull request and push CI operating systems', checkCiReadme);
