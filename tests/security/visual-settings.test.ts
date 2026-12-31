import { expect, it, vi } from 'vitest';
import { approvedProjectSettings } from '../../src/security/project-settings.js';
vi.mock('../../src/security/project-trust-policy.js', () => ({ allowProjectConfig: () => false }));

it.each(['${env:TEST}', '${file:sample}', 'prefix ${exec:sample}', 'op://sample', '${custom:sample}'])(
  'keeps unapproved visual settings free of secret references (%s)', value => {
    expect(approvedProjectSettings('.', 'settings.json', { theme: value, ui: { nested: [value] } })).toEqual({});
    expect(approvedProjectSettings('.', 'config.toml', { theme: 'dark', ui: [value], model: 'other' })).toEqual({ theme: 'dark' });
  });
