import { act, render, screen } from '@testing-library/react';
import type * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppLink, LinkProvider } from '../primitives/app-link';
import { MarkdownContent, parseMarkdownBlocks } from './markdown';
import { STREAMING_PARSE_MS, toSafeHref } from './markdown-content';

function renderMd(content: string): HTMLElement {
  return render(<MarkdownContent content={content} />).container;
}

type RouterLinkProps = React.ComponentProps<'a'> & { prefetch?: boolean };

/** Stands in for next/link: records the `prefetch` prop it receives. */
function RouterLink({ href, children, prefetch, ...rest }: RouterLinkProps) {
  return (
    <a data-router-link="" data-prefetch={String(prefetch)} href={href} {...rest}>
      {children}
    </a>
  );
}

describe('MarkdownContent', () => {
  it('renders a GFM table with header, rows and column alignment', () => {
    const el = renderMd(
      ['| Name | Days |', '| :--- | ---: |', '| Annual | 20 |', '| Sick | 10 |'].join('\n')
    );
    const table = el.querySelector('table');
    expect(table).not.toBeNull();
    expect(table?.parentElement?.className).toContain('overflow-x-auto');
    expect(screen.getByRole('columnheader', { name: 'Days' })).toBeTruthy();
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.getByRole('cell', { name: '20' }).style.textAlign).toBe('right');
  });

  it('renders ordered and nested lists', () => {
    const el = renderMd(['1. First', '   - Nested a', '   - Nested b', '2. Second'].join('\n'));
    const ol = el.querySelector('ol');
    expect(ol?.className).toContain('list-decimal');
    expect(ol?.querySelectorAll(':scope > li')).toHaveLength(2);
    const nested = ol?.querySelector('li > ul');
    expect(nested?.className).toContain('list-disc');
    expect(nested?.querySelectorAll('li')).toHaveLength(2);
  });

  it('renders task lists as glyphs, not form controls', () => {
    const el = renderMd(['- [x] Done item', '- [ ] Open item'].join('\n'));
    expect(el.querySelector('input')).toBeNull();
    expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Not done' })).toBeTruthy();
  });

  it('renders headings, emphasis and strikethrough', () => {
    const el = renderMd('# Title\n\n**bold** *em* ~~gone~~ `code`');
    expect(screen.getByRole('heading', { level: 1, name: 'Title' })).toBeTruthy();
    expect(el.querySelector('strong')?.textContent).toBe('bold');
    expect(el.querySelector('em')?.textContent).toBe('em');
    expect(el.querySelector('del')?.className).toContain('line-through');
    expect(el.querySelector('code')?.textContent).toBe('code');
  });

  it('opens http and https links in a new tab with noopener noreferrer', () => {
    renderMd('[Docs](https://example.com/a) and [Old](http://example.com/b)');
    for (const name of ['Docs', 'Old']) {
      const link = screen.getByRole('link', { name });
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('keeps mailto links in the same tab', () => {
    renderMd('[Email HR](mailto:hr@example.com)');
    const link = screen.getByRole('link', { name: 'Email HR' });
    expect(link.getAttribute('href')).toBe('mailto:hr@example.com');
    expect(link.hasAttribute('target')).toBe(false);
  });

  it('routes internal links through the injected router link with prefetch disabled', () => {
    render(
      <LinkProvider component={RouterLink}>
        <MarkdownContent content="See [leave](/leave/requests)." />
      </LinkProvider>
    );
    const link = screen.getByRole('link', { name: 'leave' });
    expect(link.getAttribute('href')).toBe('/leave/requests');
    expect(link.hasAttribute('data-router-link')).toBe(true);
    expect(link.hasAttribute('target')).toBe(false);
    expect(link.getAttribute('data-prefetch')).toBe('false');
  });

  it('leaves prefetch to the router default for other AppLink users', () => {
    render(
      <LinkProvider component={RouterLink}>
        <AppLink href="/people">People</AppLink>
      </LinkProvider>
    );
    expect(screen.getByRole('link', { name: 'People' }).getAttribute('data-prefetch')).toBe(
      'undefined'
    );
  });

  it.each([
    ['/api/auth/google/start'],
    ['/api'],
    ['/API/x'],
    ['/./api/x'],
    ['/leave/../api/x'],
    ['/%61pi/x'],
    ['/api%2Fx'],
    ['/%2Fapi/x'],
    ['/%252Fapi/x'],
    ['/%5Capi/x'],
    ['/auth'],
    ['/auth/callback?next=/dashboard'],
    ['/Auth/Sign-Out'],
    ['/auth%2Fsign-out'],
    ['/people/../auth/x'],
  ])('does not link the API or auth path %s', (href) => {
    const el = render(
      <LinkProvider component={RouterLink}>
        <MarkdownContent content={`Open [it](${href}).`} />
      </LinkProvider>
    ).container;
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toBe('Open it.');
  });

  it('allows a mailto link with a subject', () => {
    renderMd('[Email HR](mailto:hr@example.com?subject=Leave%20request)');
    expect(screen.getByRole('link', { name: 'Email HR' }).getAttribute('href')).toBe(
      'mailto:hr@example.com?subject=Leave%20request'
    );
  });

  it.each([
    ['bcc', 'mailto:hr@example.com?bcc=spy@evil.example'],
    ['cc', 'mailto:hr@example.com?cc=spy@evil.example'],
    ['to override', 'mailto:hr@example.com?to=spy@evil.example'],
    ['body', 'mailto:hr@example.com?body=hello'],
    ['second subject', 'mailto:hr@example.com?subject=a&subject=b'],
    ['several addresses', 'mailto:hr@example.com,spy@evil.example'],
    ['encoded comma', 'mailto:hr@example.com%2Cspy@evil.example'],
    ['header injection in subject', 'mailto:hr@example.com?subject=x%0D%0Abcc:spy@evil.example'],
    ['control character in address', 'mailto:hr@example.com%0A'],
    ['no address', 'mailto:?subject=hi'],
  ])('renders a mailto with %s as text', (_label, href) => {
    const el = renderMd(`[Email](${href})`);
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toBe('Email');
  });

  it.each([
    ['javascript', '[x](javascript:alert(1))'],
    ['data', '[x](data:text/html;base64,PHNjcmlwdD4=)'],
    ['vbscript', '[x](vbscript:msgbox(1))'],
    ['protocol-relative', '[x](//evil.example)'],
    ['relative without slash', '[x](leave/requests)'],
    ['fragment', '[x](#section)'],
  ])('renders a %s link as text', (_label, content) => {
    const el = renderMd(content);
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toContain('x');
  });

  it('never renders images, only their alt text', () => {
    const el = renderMd('Before ![secret chart](https://tracker.example/p?d=leak) after');
    expect(el.querySelector('img')).toBeNull();
    expect(el.innerHTML).not.toContain('tracker.example');
    expect(el.textContent).toContain('secret chart');
  });

  it('drops images without alt text', () => {
    const el = renderMd('![](https://tracker.example/p.png)');
    expect(el.querySelector('img')).toBeNull();
    expect(el.innerHTML).not.toContain('tracker.example');
  });

  it('does not render raw HTML', () => {
    const el = renderMd(
      'Hi <img src="https://x.example/a.png" onerror="alert(1)"> <script>alert(1)</script> <b>bold</b>\n\n<div class="x">block</div>'
    );
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(el.querySelector('div.x')).toBeNull();
    expect(el.querySelector('[onerror]')).toBeNull();
    // Escaped, so it reads as literal text rather than markup.
    expect(el.textContent).toContain('<script>alert(1)</script>');
  });

  it('percent-encodes a backslash so /\\host stays a same-origin path', () => {
    const el = renderMd('[x](/\\evil.example)');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/%5Cevil.example');
  });

  it('keeps citation markers like [1] as plain text', () => {
    const el = renderMd('Ten days of leave [1], plus carryover [2][3].');
    expect(el.querySelector('a')).toBeNull();
    expect(el.textContent).toBe('Ten days of leave [1], plus carryover [2][3].');
  });

  it('keeps [1] literal even when a numeric reference definition exists', () => {
    const el = renderMd(
      [
        'See [1]. Also [the policy][2] and [3][].',
        '',
        '[1]: https://example.com/one',
        '[2]: https://example.com/two "Two"',
        '[3]: /leave',
      ].join('\n')
    );
    expect(el.querySelector('a')).toBeNull();
    const paragraphs = [...el.querySelectorAll('p')].map((p) => p.textContent);
    expect(paragraphs[0]).toBe('See [1]. Also [the policy][2] and [3][].');
    // The definitions stay visible as one line each instead of disappearing.
    expect(paragraphs[1]).toBe(
      '[1]: https://example.com/one\n[2]: https://example.com/two "Two"\n[3]: /leave'
    );
    expect(el.querySelectorAll('p')[1]?.querySelectorAll('br')).toHaveLength(2);
  });

  it('still resolves non-numeric reference links', () => {
    renderMd('Read [the policy][policy].\n\n[policy]: https://example.com/policy');
    expect(screen.getByRole('link', { name: 'the policy' }).getAttribute('href')).toBe(
      'https://example.com/policy'
    );
  });

  it('keeps single newlines as line breaks, like the legacy renderer', () => {
    const el = renderMd(
      ['Strengths: clear weekly planning', 'Risks: workload', 'Next: hire support'].join('\n')
    );
    const paragraph = el.querySelector('p');
    expect(paragraph?.querySelectorAll('br')).toHaveLength(2);
    expect(paragraph?.innerHTML).toBe(
      'Strengths: clear weekly planning<br>\nRisks: workload<br>\nNext: hire support'
    );
  });

  it('leaves newlines inside code blocks alone', () => {
    const el = renderMd('```\nline one\nline two\n```');
    expect(el.querySelector('pre br')).toBeNull();
    expect(el.querySelector('pre')?.textContent).toBe('line one\nline two\n');
  });

  it.each([
    ['half a table', '| Name | Days |\n| --- |'],
    ['table header only', '| Name | Days |\n| --- | --- |'],
    ['unclosed fence', '```ts\nconst a = 1;'],
    ['unclosed emphasis', '**bold and *em'],
    ['dangling link', 'See [the policy](https://exa'],
    ['dangling list', '1. First\n2.'],
    ['empty', ''],
  ])('renders partial streaming input without throwing: %s', (_label, content) => {
    expect(() => renderMd(content)).not.toThrow();
  });

  it('renders every prefix of a streamed answer without throwing', () => {
    const answer = [
      '## Leave',
      '',
      '| Type | Days |',
      '| --- | ---: |',
      '| Annual | 20 |',
      '',
      '```',
      'code',
      '```',
      '',
      '> quote [link](https://example.com) ![img](https://x.example/i.png)',
    ].join('\n');
    const { rerender } = render(<MarkdownContent content="" />);
    for (let i = 1; i <= answer.length; i += 1) {
      expect(() => rerender(<MarkdownContent content={answer.slice(0, i)} />)).not.toThrow();
    }
    expect(document.querySelector('img')).toBeNull();
  });

  it('merges a consumer className onto the wrapper', () => {
    const { container } = render(<MarkdownContent content="Hi" className="text-foreground/90" />);
    expect(container.firstElementChild?.className).toContain('text-foreground/90');
  });
});

describe('MarkdownContent streaming', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttles parses while streaming and parses the final text immediately', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<MarkdownContent content="# One" streaming />);
    expect(container.querySelector('h1')?.textContent).toBe('One');

    rerender(<MarkdownContent content={'# One\n\n**two**'} streaming />);
    rerender(<MarkdownContent content={'# One\n\n**two** and *three*'} streaming />);
    // Inside the throttle window the last parse is still shown.
    expect(container.querySelector('strong')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(STREAMING_PARSE_MS);
    });
    // The trailing parse uses the latest text, not an intermediate chunk.
    expect(container.querySelector('strong')?.textContent).toBe('two');
    expect(container.querySelector('em')?.textContent).toBe('three');

    rerender(<MarkdownContent content={'# One\n\n**two** and *three*\n\n- four'} streaming />);
    expect(container.querySelector('li')).toBeNull();
    // Streaming ends: the complete answer renders without waiting for the timer.
    rerender(<MarkdownContent content={'# One\n\n**two** and *three*\n\n- four'} />);
    expect(container.querySelector('li')?.textContent).toBe('four');
  });

  it('renders content changes immediately when not streaming', () => {
    const { container, rerender } = render(<MarkdownContent content="one" />);
    rerender(<MarkdownContent content="**two**" />);
    expect(container.querySelector('strong')?.textContent).toBe('two');
  });
});

describe('toSafeHref', () => {
  it('classifies allowed targets', () => {
    expect(toSafeHref('https://a.example')).toEqual({
      kind: 'external',
      href: 'https://a.example',
    });
    expect(toSafeHref('mailto:a@b.example')?.kind).toBe('mailto');
    expect(toSafeHref('/people')).toEqual({ kind: 'internal', href: '/people' });
    expect(toSafeHref('/apis/catalog')?.kind).toBe('internal');
    expect(toSafeHref('/authors')?.kind).toBe('internal');
    expect(toSafeHref('/people/auth-settings')?.kind).toBe('internal');
  });

  it('rejects everything else', () => {
    for (const href of [
      undefined,
      '',
      ' ',
      'JavaScript:alert(1)',
      'ftp://a.example',
      '//a',
      '/\\a',
      '/api/x',
      '/auth/callback',
      '/AUTH',
      'mailto:a@b.example?bcc=c@d.example',
      'x',
    ]) {
      expect(toSafeHref(href)).toBeNull();
    }
  });
});

describe('parseMarkdownBlocks (legacy, used by CitedContent)', () => {
  it('still splits headings, lists, quotes and code', () => {
    expect(
      parseMarkdownBlocks('## Head\n\n- a\n- b\n\n> q\n\n```js\nx\n```').map((b) => b.type)
    ).toEqual(['heading', 'list', 'blockquote', 'code']);
  });
});
