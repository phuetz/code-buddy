// @vitest-environment happy-dom
/** The header menu offers the models of the provider of the session, never those of another one. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelSwitcher } from '../src/renderer/components/ModelSwitcher';

const choices = () => screen.queryAllByTestId('model-switcher-choice').map((node) => node.textContent ?? '');
const show = (props: { provider: 'ollama' | 'chatgpt'; currentModel: string }, listed: Array<{ id: string; name: string }>) => {
  const listModels = vi.fn().mockResolvedValue(listed);
  (window as unknown as { electronAPI: unknown }).electronAPI = { config: { listModels } };
  render(<ModelSwitcher {...props} baseUrl="http://127.0.0.1:9/v1" apiKey="cle" onModelChange={() => undefined} />);
  fireEvent.click(screen.getByTitle(`Model: ${props.currentModel}`));
  return listModels;
};
afterEach(() => { document.body.innerHTML = ''; });

describe('ModelSwitcher', () => {
  it('lists what the local server has, with the current model', async () => {
    const listModels = show({ provider: 'ollama', currentModel: 'modele-actuel:8b' }, [{ id: 'autre:4b', name: 'autre:4b' }]);
    await waitFor(() => expect(choices()).toHaveLength(2));
    expect(listModels).toHaveBeenCalledWith({ provider: 'ollama', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'cle' });
    expect(choices().join()).not.toMatch(/grok|gpt|gemini|claude/i);
  });

  it('opens at once on the known list of a hosted provider', () => {
    show({ provider: 'chatgpt', currentModel: 'gpt-6-sol' }, []);
    expect(choices().length).toBeGreaterThan(1);
    expect(choices().join()).not.toMatch(/grok|gemini|claude/i);
  });
});
