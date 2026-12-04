import { buildIlikeAnyFilter, quotePostgrestValue } from '@/lib/api/postgrest-filter';
import { describe, expect, it } from 'vitest';

describe('PostgREST filter helpers', () => {
  it('keeps an injected condition inside one quoted literal', () => {
    expect(buildIlikeAnyFilter(['title', 'description'], 'x%,id.not.is.null')).toBe(
      'title.ilike."%x%,id.not.is.null%",description.ilike."%x%,id.not.is.null%"'
    );
  });

  it('escapes quotes and backslashes so the literal cannot be closed early', () => {
    expect(quotePostgrestValue('a"),id.eq.1\\')).toBe('"a\\"),id.eq.1\\\\"');
  });
});
