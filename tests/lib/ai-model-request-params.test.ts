import { AI_MODELS, defaultReasoningEffort, modelRequestParams } from '@hr-portal/ai';
import { describe, expect, it } from 'vitest';

describe('modelRequestParams', () => {
  it('turns reasoning off for the fast model and keeps the requested temperature', () => {
    expect(modelRequestParams(AI_MODELS.fast, { temperature: 0.2 })).toEqual({
      reasoning_effort: 'none',
      temperature: 0.2,
    });
  });

  it('uses low reasoning for the strong model and drops the temperature', () => {
    expect(modelRequestParams(AI_MODELS.strong, { temperature: 0.3 })).toEqual({
      reasoning_effort: 'low',
    });
  });

  it('drops the fast model temperature once reasoning is turned back on', () => {
    expect(modelRequestParams(AI_MODELS.fast, { temperature: 0, reasoningEffort: 'low' })).toEqual({
      reasoning_effort: 'low',
    });
  });

  it('leaves unknown model ids exactly as the caller asked', () => {
    expect(modelRequestParams('custom-model', { temperature: 0.5 })).toEqual({ temperature: 0.5 });
    expect(modelRequestParams('custom-model')).toEqual({});
    expect(defaultReasoningEffort('custom-model')).toBeUndefined();
  });

  it('rejects turning reasoning off for the strong model, which would return a 400', () => {
    expect(() => modelRequestParams(AI_MODELS.strong, { reasoningEffort: 'none' })).toThrow(
      /does not support reasoning_effort "none"/
    );
    expect(modelRequestParams(AI_MODELS.strong, { reasoningEffort: 'high' })).toEqual({
      reasoning_effort: 'high',
    });
  });

  it('sends no temperature when none is requested', () => {
    expect(modelRequestParams(AI_MODELS.fast)).toEqual({ reasoning_effort: 'none' });
  });
});
