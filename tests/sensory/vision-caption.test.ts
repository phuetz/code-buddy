import { describe, expect, it } from 'vitest';
import {
  baseVisionCaption,
  buildVisionCaption,
  defaultVisionDetailReformulator,
  guardVisionDetail,
  visionSubjectOf,
} from '../../src/sensory/vision-caption.js';

describe('visionSubjectOf', () => {
  it('reads a coarse subject from an English or French description', () => {
    expect(visionSubjectOf('The image features a man wearing a white hoodie')).toBe('person');
    expect(visionSubjectOf('Un chat traverse')).toBe('animal');
    expect(visionSubjectOf('A light source casts a long shadow on the wall')).toBe('light');
    expect(visionSubjectOf('A cloudy day with a gray sky')).toBe('unknown');
  });
});

describe('baseVisionCaption — the detector headcount is authoritative', () => {
  it('only counts people the detector counted', () => {
    expect(baseVisionCaption({ subject: 'person', occupancy: 2 })).toBe(
      'Deux personnes bougent devant la caméra.'
    );
    expect(baseVisionCaption({ subject: 'person', occupancy: 1 })).toBe(
      'Quelqu’un bouge devant la caméra.'
    );
    expect(baseVisionCaption({ subject: 'person', occupancy: 0 })).toBe(
      'Du mouvement devant la caméra, peut-être une personne.'
    );
    expect(baseVisionCaption({ subject: 'light', occupancy: 0 })).toBe(
      'La lumière a changé devant la caméra.'
    );
    expect(baseVisionCaption({ subject: 'unknown', occupancy: 0 })).toBe(
      'Du mouvement devant la caméra.'
    );
  });
});

describe('guardVisionDetail', () => {
  it('keeps one short French factual sentence', () => {
    expect(guardVisionDetail('il regarde son téléphone', 0)).toBe('Il regarde son téléphone.');
    expect(guardVisionDetail('« La personne marche vers la porte. »', 1)).toBe(
      'La personne marche vers la porte.'
    );
  });

  it('drops English, several sentences, hypotheses, décor and counts', () => {
    expect(guardVisionDetail('He is using his phone.', 0)).toBeUndefined();
    expect(guardVisionDetail('Il lit. Il boit.', 0)).toBeUndefined();
    expect(guardVisionDetail('Il semble regarder son téléphone.', 0)).toBeUndefined();
    // Escapes seen on the real night of 20/10 with qwen3:4b-instruct:
    expect(guardVisionDetail("L'homme regarde le camera avec un sourire.", 0)).toBeUndefined();
    expect(
      guardVisionDetail("Un homme parle au téléphone while regardant l'écran.", 0)
    ).toBeUndefined();
    expect(guardVisionDetail("L'homme pense au travail quotidien.", 0)).toBeUndefined();
    expect(guardVisionDetail('Des livres sont éparpillés.', 0)).toBeUndefined();
    expect(guardVisionDetail('Il est assis dans le salon.', 0)).toBeUndefined();
    expect(guardVisionDetail('Une autre personne est visible.', 1)).toBeUndefined();
    expect(guardVisionDetail('Deux hommes discutent.', 1)).toBeUndefined();
    expect(guardVisionDetail('RIEN', 0)).toBeUndefined();
    expect(guardVisionDetail('', 0)).toBeUndefined();
    expect(guardVisionDetail('Il '.repeat(40), 0)).toBeUndefined();
  });

  it('allows a plural only when the detector sees two people or more', () => {
    expect(guardVisionDetail('Deux personnes discutent.', 2)).toBe('Deux personnes discutent.');
  });
});

describe('buildVisionCaption', () => {
  it('without a reformulator, the base sentence stands alone', async () => {
    const c = await buildVisionCaption({ description: 'a man walks', occupancy: 0 });
    expect(c).toEqual({
      text: 'Du mouvement devant la caméra, peut-être une personne.',
      reformulateMs: 0,
      detailKept: false,
    });
  });

  it('measures the reformulation time and survives a failing model', async () => {
    let t = 1000;
    const ok = await buildVisionCaption({
      description: 'a man walks',
      occupancy: 1,
      now: () => t,
      reformulate: async () => {
        t += 420;
        return 'Il marche.';
      },
    });
    expect(ok).toEqual({
      text: 'Quelqu’un bouge devant la caméra. Il marche.',
      reformulateMs: 420,
      detailKept: true,
    });
    const ko = await buildVisionCaption({
      description: 'a man walks',
      occupancy: 1,
      reformulate: async () => {
        throw new Error('timeout');
      },
    });
    expect(ko.text).toBe('Quelqu’un bouge devant la caméra.');
  });
});

describe('defaultVisionDetailReformulator', () => {
  const local = {
    CODEBUDDY_SENSORY_SPEAK_MODEL: 'qwen3:4b-instruct',
    CODEBUDDY_SENSORY_SPEAK_BASE_URL: 'http://127.0.0.1:11435/v1',
  };

  it('is off by default, even with a pinned local voice model (as deployed)', () => {
    expect(defaultVisionDetailReformulator(local)).toBeUndefined();
  });

  it('uses only the pinned local voice model on loopback, once opted in', async () => {
    const on = { CODEBUDDY_VISION_CAPTION_DETAIL: 'true' };
    expect(defaultVisionDetailReformulator(on)).toBeUndefined();
    expect(
      defaultVisionDetailReformulator({
        ...on,
        CODEBUDDY_SENSORY_SPEAK_MODEL: 'auto',
        CODEBUDDY_SENSORY_SPEAK_BASE_URL: 'http://127.0.0.1:11435/v1',
      })
    ).toBeUndefined();
    expect(
      defaultVisionDetailReformulator({
        ...on,
        CODEBUDDY_SENSORY_SPEAK_MODEL: 'qwen3:4b-instruct',
        CODEBUDDY_SENSORY_SPEAK_BASE_URL: 'https://api.example.test/v1',
      })
    ).toBeUndefined();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'Il marche.' } }] }),
      } as Response;
    }) as unknown as typeof fetch;
    const reformulate = defaultVisionDetailReformulator(
      {
        ...on,
        CODEBUDDY_SENSORY_SPEAK_MODEL: 'qwen3:4b-instruct',
        CODEBUDDY_SENSORY_SPEAK_BASE_URL: 'http://127.0.0.1:11435/v1/',
      },
      fakeFetch
    );
    expect(await reformulate!({ description: 'a man walks', occupancy: 0 })).toBe('Il marche.');
    expect(calls[0]!.url).toBe('http://127.0.0.1:11435/v1/chat/completions');
    expect(calls[0]!.body.model).toBe('qwen3:4b-instruct');
  });
});
