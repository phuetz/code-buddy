/**
 * New-shell view model (opt-in redesign, cowork/REDESIGN.md) — store primitives.
 * The component layer is a thin shell over these, so the store test is the regression net.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../src/renderer/store';

describe('new shell — store view model', () => {
  beforeEach(() => {
    useAppStore.setState({ primaryView: 'home', primarySection: null, newShellEnabled: false });
  });

  it('defaults primaryView to home (the home surface)', () => {
    expect(useAppStore.getState().primaryView).toBe('home');
  });

  it('setPrimaryView switches the single primary area', () => {
    useAppStore.getState().setPrimaryView('atelier');
    expect(useAppStore.getState().primaryView).toBe('atelier');
    useAppStore.getState().setPrimaryView('fleet');
    expect(useAppStore.getState().primaryView).toBe('fleet');
    // Les anciennes valeurs restent acceptées (le détail est dans rail-e7.test.tsx).
    useAppStore.getState().setPrimaryView('activity');
    expect(useAppStore.getState().primaryView).toBe('threads');
  });

  it('setNewShellEnabled toggles the flag and never throws (localStorage optional)', () => {
    expect(() => useAppStore.getState().setNewShellEnabled(true)).not.toThrow();
    expect(useAppStore.getState().newShellEnabled).toBe(true);
    useAppStore.getState().setNewShellEnabled(false);
    expect(useAppStore.getState().newShellEnabled).toBe(false);
  });
});
