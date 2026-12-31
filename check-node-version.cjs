// Runs before installation, without loading dependencies or modern syntax.
'use strict';
var DEFAULT_MINIMUM = '>=22.23.4';
var rawConstraint = DEFAULT_MINIMUM;
if (typeof require === 'function') {
  try {
    var pkg = require('./package.json');
    if (pkg && pkg.engines && typeof pkg.engines.node === 'string') {
      rawConstraint = pkg.engines.node;
    }
  } catch (_) {
    rawConstraint = DEFAULT_MINIMUM;
  }
}
var parsedMinimum = rawConstraint.match(/^>=(\d+)\.(\d+)\.(\d+)$/);
var minimum = parsedMinimum
  ? parsedMinimum.slice(1).map(Number)
  : [22, 23, 4];
var rawCurrent = String((process && process.versions && process.versions.node) || '0.0.0');
var current = rawCurrent.split('-')[0].split('.').map(Number);
var tooOld =
  current[0] < minimum[0] ||
  (current[0] === minimum[0] &&
    (current[1] < minimum[1] ||
      (current[1] === minimum[1] && current[2] < minimum[2])));
if (tooOld) {
  process.stderr.write(
    'Code Buddy requires Node.js >=' +
      minimum.join('.') +
      ' (found ' +
      rawCurrent +
      '). Upgrade Node.js before installing.\n'
  );
  process.exit(1);
}
