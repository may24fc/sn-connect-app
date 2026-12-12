import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AssistantAnswer } from './AssistantAnswer';
import type { Message } from './chatTypes';

const SOURCE_ID = '33333333-3333-4333-8333-333333333333';
const GUIDE = 'https://docs.example.test/handbook';
const sources = [
  {
    n: 1,
    kind: 'knowledge' as const,
    sourceId: SOURCE_ID,
    title: `Handbook ${GUIDE}`,
    locator: '',
  },
];

const draft: Message = {
  id: 'a',
  role: 'assistant',
  v2: true,
  content: `Read [the handbook](${GUIDE}) [1] or [elsewhere](https://evil.example.test/x).`,
  sources,
};
const anchors = (container: HTMLElement) => [...container.querySelectorAll('a')];

describe('a v2 answer moves from draft to final in one render', () => {
  it('shows no link while it is a draft, even when streaming', () => {
    const { container } = render(<AssistantAnswer item={draft} streaming />);
    expect(anchors(container)).toHaveLength(0);
  });

  it('makes only the allowed link live once validated', () => {
    const { container, rerender } = render(<AssistantAnswer item={draft} streaming />);
    rerender(<AssistantAnswer item={{ ...draft, validCitations: [1] }} streaming />);
    expect(anchors(container).map((anchor) => anchor.getAttribute('href'))).toEqual([GUIDE]);
    expect(container.querySelectorAll('button[data-citation]')).toHaveLength(1);
  });

  it('never keeps a link from the replaced draft (the policy and the text switch together)', () => {
    const { container, rerender } = render(<AssistantAnswer item={draft} streaming />);
    // The draft text had a link to an allowed URL; the server replaces the whole text. The old
    // markdown must not render under the new link policy, even for one render.
    rerender(
      <AssistantAnswer
        item={{
          ...draft,
          content: 'I could not find that in the sources you can access.',
          validCitations: [],
        }}
        streaming
      />
    );
    expect(anchors(container)).toHaveLength(0);
    expect(container.textContent).toContain('I could not find that');
    expect(container.textContent).not.toContain('the handbook');
  });
});

describe('a v1 or saved answer follows the same link rule', () => {
  const legacy: Message = {
    id: 'b',
    role: 'assistant',
    content: `Read [the handbook](${GUIDE}) or [elsewhere](https://evil.example.test/x).`,
    citations: [{ id: 1, sourceName: `Handbook ${GUIDE}`, exactQuote: 'Ten days' }],
  };

  it('keeps only a link that a source of the turn names', () => {
    const { container } = render(<AssistantAnswer item={legacy} streaming={false} />);
    expect(anchors(container).map((anchor) => anchor.getAttribute('href'))).toEqual([GUIDE]);
  });

  it('renders every link inert when no source names a URL', () => {
    const { citations: _citations, ...uncited } = legacy;
    const { container } = render(<AssistantAnswer item={uncited} streaming={false} />);
    expect(anchors(container)).toHaveLength(0);
    expect(container.textContent).toContain('the handbook');
  });

  it('does not trust a URL that only appears in the quoted text', () => {
    const { container } = render(
      <AssistantAnswer
        item={{
          ...legacy,
          citations: [{ id: 1, sourceName: 'Handbook', exactQuote: `see ${GUIDE}` }],
        }}
        streaming={false}
      />
    );
    expect(anchors(container)).toHaveLength(0);
  });

  it('keeps links inert while the answer is still streaming', () => {
    const { container } = render(<AssistantAnswer item={legacy} streaming />);
    expect(anchors(container)).toHaveLength(0);
  });
});
