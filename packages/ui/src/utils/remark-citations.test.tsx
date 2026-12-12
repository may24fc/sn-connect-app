import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MarkdownContent, type MarkdownLinkPolicy } from './markdown';

function renderAnswer(
  content: string,
  options: {
    valid: ReadonlySet<number> | null;
    onSelect?: (n: number) => void;
    linkPolicy?: MarkdownLinkPolicy;
  }
): HTMLElement {
  return render(
    <MarkdownContent
      content={content}
      citations={{ valid: options.valid, onSelect: options.onSelect ?? (() => {}) }}
      linkPolicy={options.linkPolicy}
    />
  ).container;
}

const chips = (container: HTMLElement) => [...container.querySelectorAll('button[data-citation]')];

describe('citation chips', () => {
  it('turns only validated markers into chips and removes the rest', () => {
    const el = renderAnswer('Ten days [1] of leave [2], plus an extra [9].', {
      valid: new Set([1, 2]),
    });
    expect(chips(el).map((chip) => chip.textContent)).toEqual(['1', '2']);
    expect(el.textContent).not.toContain('[9]');
    // The space before the removed marker goes with it.
    expect(el.textContent).toContain('an extra.');
  });

  it('leaves every marker as literal text and nothing clickable while the answer is a draft', () => {
    const el = renderAnswer('Ten days [1] of leave [2].', { valid: null });
    expect(chips(el)).toHaveLength(0);
    expect(el.textContent).toContain('Ten days [1] of leave [2].');
  });

  it('never makes a chip inside inline or fenced code', () => {
    const el = renderAnswer(
      ['Use `[1]` for the first item [1].', '', '```', 'const a = [1];', '```'].join('\n'),
      { valid: new Set([1]) }
    );
    expect(chips(el)).toHaveLength(1);
    expect(el.querySelector('code')?.textContent).toBe('[1]');
    expect(el.querySelector('pre')?.textContent).toContain('const a = [1];');
    expect(el.querySelector('pre button')).toBeNull();
    expect(el.querySelector('p code button')).toBeNull();
  });

  it('splits a combined marker into one chip per valid number and drops the invalid one', () => {
    const el = renderAnswer('A shared claim [1, 7, 2].', { valid: new Set([1, 2]) });
    expect(chips(el).map((chip) => chip.textContent)).toEqual(['1', '2']);
    expect(el.textContent).not.toContain('7');
  });

  it('puts one space between chips that follow each other and none between a chip and punctuation', () => {
    const el = renderAnswer('Claim [1, 2][3].', { valid: new Set([1, 2, 3]) });
    expect(el.textContent).toBe('Claim 1 2 3.');
  });

  it('treats a marker that parses as a reference link (a [n]: url definition) as a marker', () => {
    const el = renderAnswer(
      'See [1] and [5].\n\n[1]: https://example.test/a\n[5]: https://x.test',
      {
        valid: new Set([1]),
      }
    );
    expect(chips(el).map((chip) => chip.textContent)).toEqual(['1']);
    expect(el.querySelector('a')).toBeNull();
  });

  it('keeps a valid marker literal inside a link, where a button would nest in an anchor', () => {
    const el = renderAnswer('[the policy [1]](https://example.test/policy)', {
      valid: new Set([1]),
    });
    expect(chips(el)).toHaveLength(0);
    expect(el.textContent).toContain('the policy [1]');
  });

  it('calls onSelect with the source number', () => {
    const onSelect = vi.fn();
    renderAnswer('Claim [2].', { valid: new Set([2]), onSelect });
    fireEvent.click(screen.getByRole('button', { name: 'Source 2' }));
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it('ignores an absurd marker number instead of building a chip', () => {
    const el = renderAnswer('Claim [99999].', { valid: new Set([99999]) });
    expect(chips(el)).toHaveLength(0);
  });
});

describe('link policy', () => {
  const content =
    'Read [the guide](https://docs.example.test/guide) or [other](https://evil.test/x).';

  it('renders every link as text while the answer is a draft', () => {
    const el = renderAnswer(content, { valid: null, linkPolicy: 'inert' });
    expect(el.querySelectorAll('a')).toHaveLength(0);
    expect(el.textContent).toContain('the guide');
  });

  it('keeps only links whose exact URL is in the allowed set', () => {
    const el = renderAnswer(content, {
      valid: new Set<number>(),
      linkPolicy: { allowedHrefs: new Set(['https://docs.example.test/guide']) },
    });
    const links = [...el.querySelectorAll('a')];
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://docs.example.test/guide',
    ]);
    expect(el.textContent).toContain('other');
  });

  it('does not accept a near match: a different path, scheme or trailing slash', () => {
    const el = renderAnswer(
      '[a](https://docs.example.test/guide/) [b](http://docs.example.test/guide) [c](https://docs.example.test/guide?x=1)',
      {
        valid: new Set<number>(),
        linkPolicy: { allowedHrefs: new Set(['https://docs.example.test/guide']) },
      }
    );
    expect(el.querySelectorAll('a')).toHaveLength(0);
  });

  it('still refuses an allowed href that fails the safe-link rules', () => {
    const el = renderAnswer('[x](javascript:alert(1))', {
      valid: new Set<number>(),
      linkPolicy: { allowedHrefs: new Set(['javascript:alert(1)']) },
    });
    expect(el.querySelectorAll('a')).toHaveLength(0);
  });

  it('is unchanged when no policy is given', () => {
    const el = render(<MarkdownContent content={content} />).container;
    expect(el.querySelectorAll('a')).toHaveLength(2);
  });
});
