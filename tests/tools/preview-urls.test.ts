import { expect, it } from 'vitest';
import { cleanPreviewValue } from '../../src/tools/tool-preview.js';

it.each([
  'https://registry.npmjs.org/@babel/core',
  'https://example.test/@reader/guide',
  'https://example.test?email=a@b.test',
  'https://example.test/#@reader',
  'https://localhost:8080/users/a@b.test',
  'https://[::1]:8080/@team',
  'https://example.test/a@b.test',
  'https://example.test/?next=https://docs.test/@guide',
  JSON.stringify(['https://first.test/a', 'https://second.test/@scope/pkg']),
  JSON.stringify(['https://esm.sh/react@18', 'https://esm.sh/react-dom@18']),
  JSON.stringify(['https://registry.npmjs.org/@babel/core', 'https://registry.npmjs.org/@babel/parser']),
  'const a="https://esm.sh/pkg@2",b="https://esm.sh/pkg@3";',
])('keeps public URL text %s', text => {
  expect(cleanPreviewValue(text)).toBe(text);
});

it.each([
  'marker@host', 'marker:example@host', 'sample:part@marker@host',
  'sample:part/marker@host', 'sample:part?marker@host', 'sample:part#marker@host',
  'marker/name:example@host', 'marker?name:example@host', 'marker#name:example@host',
  'sample:part%2Fmarker@host', 'marker/name@host', 'sample:123/marker@host',
])('protects URL user information %s', userHost => {
  const input = JSON.stringify(['https://docs.test/page', 'demo://' + userHost + '/page']);
  expect(cleanPreviewValue(input)).toBe(JSON.stringify(['https://docs.test/page', 'demo://[REDACTED]@host/page']));
});

it.each([
  'import "https://esm.sh/react@18";',
  'https://cdn.jsdelivr.net/npm/@scope/pkg@1.2.3/index.js',
  '{"url":"https://example.com/docs","email":"ops@example.com"}',
  '["https://api.example.test/v1","mailto:ops@example.test"]',
  '<a href="https://example.com/docs">ops@example.com</a>',
  'const a="https://api.test/",b="https://esm.sh/pkg@2";',
])('keeps public imports and adjacent literals verbatim in %s', text => {
  expect(cleanPreviewValue(text)).toBe(text);
});

it.each([
  '"//registry.example.test/:_auth=fixture-marker"',
  '{"url":"https://example.test","other":"https://user:fixture-marker@host"}',
  'https://example.test/?next=https://user:fixture-marker@host',
  JSON.stringify(['https://esm.sh/pkg@2', 'demo://user:fixture-marker@host']),
  JSON.stringify(['demo://user:fixture-marker@host', 'https://esm.sh/pkg@2']),
])('protects credentials in quoted configuration and redirects in %s', text => {
  expect(cleanPreviewValue(text)).not.toContain('marker');
});
