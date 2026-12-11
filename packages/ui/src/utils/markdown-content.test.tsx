import { render, screen } from '@testing-library/react';
import type * as React from 'react';
import { describe, expect, it } from 'vitest';
import { LinkProvider } from '../primitives/app-link';
import { MarkdownContent, parseMarkdownBlocks } from './markdown';
import { toSafeHref } from './markdown-content';

function renderMd(content: string): HTMLElement {
  return render(<MarkdownContent content={content} />).container;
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

  it('routes internal links through the injected router link', () => {
    const RouterLink = ({ href, children, ...rest }: React.ComponentProps<'a'>) => (
      <a data-router-link="" href={href} {...rest}>
        {children}
      </a>
    );
    render(
      <LinkProvider component={RouterLink}>
        <MarkdownContent content="See [leave](/leave/requests)." />
      </LinkProvider>
    );
    const link = screen.getByRole('link', { name: 'leave' });
    expect(link.getAttribute('href')).toBe('/leave/requests');
    expect(link.hasAttribute('data-router-link')).toBe(true);
    expect(link.hasAttribute('target')).toBe(false);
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

describe('toSafeHref', () => {
  it('classifies allowed targets', () => {
    expect(toSafeHref('https://a.example')).toEqual({
      kind: 'external',
      href: 'https://a.example',
    });
    expect(toSafeHref('mailto:a@b.example')?.kind).toBe('mailto');
    expect(toSafeHref('/people')).toEqual({ kind: 'internal', href: '/people' });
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
