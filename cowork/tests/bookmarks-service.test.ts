import { describe, expect, it, vi } from 'vitest';
import { BookmarksService } from '../src/main/bookmarks/bookmarks-service';

vi.mock('../src/main/utils/logger', () => ({ logWarn: vi.fn() }));

function setup() {
  const run = vi.fn(() => ({ changes: 1 }));
  const get = vi.fn<() => { id: number } | undefined>(() => ({ id: 1 }));
  const service = new BookmarksService({ raw: { prepare: () => ({ get, run }) } } as never);
  return { service, run, get };
}

describe('bookmark writes', () => {
  const entry = { sessionId: 's', messageId: 'm', preview: 'text' };

  it('distinguishes a failed delete from an unstar', () => {
    const { service, run } = setup();
    run.mockImplementationOnce(() => { throw new Error('busy'); });
    expect(service.toggle(entry)).toMatchObject({ error: expect.any(String) });
    expect(service.toggle(entry)).toEqual({ bookmarked: false });
  });

  it('reports a failed insert', () => {
    const { service, run, get } = setup();
    get.mockReturnValue(undefined);
    run.mockImplementationOnce(() => { throw new Error('busy'); });
    expect(service.toggle(entry)).toMatchObject({ error: expect.any(String) });
    expect(service.toggle(entry)).toEqual({ bookmarked: true });
  });

  it('does not report success for missing rows', () => {
    const { service, run } = setup();
    run.mockReturnValue({ changes: 0 });
    expect(service.updateNote(999, 'note')).toBe(false);
    expect(service.remove(999)).toBe(false);
    expect(service.toggle(entry)).toMatchObject({ error: expect.any(String) });
  });
});
