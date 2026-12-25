import { createRequire } from 'node:module';
import { it } from 'vitest';

const require = createRequire(import.meta.url);
const { checkCiReadme } = require('./ci-readme.test.cjs') as { checkCiReadme: () => void };

it('describes the CI operating systems for pull requests and pushes', checkCiReadme);
