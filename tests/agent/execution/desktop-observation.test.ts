import { describe, expect, it } from 'vitest';
import { appendDesktopObservation, desktopScreenshot } from '../../../src/agent/execution/desktop-observation.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

describe('desktop screenshot transport', () => {
  const result = { success: true, data: { screenshot: 'aW1n', screenshotContentType: 'image/png' } };
  it.each(['computer_control', 'gui_control'])('extracts a structured image from %s', name => {
    expect(desktopScreenshot(name, result)).toBe('data:image/png;base64,aW1n');
  });
  it('does not promote arbitrary tools, failed captures, URLs, unsupported media, or oversized content', () => {
    expect(desktopScreenshot('read_file', result)).toBeUndefined();
    expect(desktopScreenshot('computer_control', { ...result, success: false })).toBeUndefined();
    for (const data of [
      { screenshot: 'https://example.com/screen.png', screenshotContentType: 'image/png' },
      { screenshot: 'aW1n', screenshotContentType: 'text/html' },
      { screenshot: 'a'.repeat(16 * 1024 * 1024 + 1), screenshotContentType: 'image/png' },
      { screenshot: '', screenshotContentType: 'image/png' },
    ]) expect(desktopScreenshot('computer_control', { success: true, data })).toBeUndefined();
  });
  it('supersedes stale tool screens without removing user attachments or splitting tool results', () => {
    const user: CodeBuddyMessage = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,dXNlcg==' } }] };
    const messages: CodeBuddyMessage[] = [user];
    appendDesktopObservation(messages, 'data:image/png;base64,b2xk');
    messages.push({ role: 'tool', tool_call_id: 'capture2', content: 'Captured' });
    appendDesktopObservation(messages, 'data:image/png;base64,bmV3');
    expect(messages[0]).toBe(user);
    expect(JSON.stringify(messages)).not.toContain('base64,b2xk');
    expect(messages.at(-2)?.role).toBe('tool');
    expect(JSON.stringify(messages.at(-1))).toContain('base64,bmV3');
  });
});
