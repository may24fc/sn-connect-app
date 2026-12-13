import {
  INTENT_TIMEOUT_MS,
  IntentAborted,
  catalogRendering,
  classifyByRules,
  classifyIntent,
  isBareCollectionRequest,
} from '@/lib/ai/rag/intent';
// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('classifyByRules', () => {
  it.each([
    ['Hi there!', 'chitchat', true],
    ['thanks', 'chitchat', true],
    ['What documents do you have?', 'catalog', true],
    ['List all meeting notes', 'catalog', true],
    ['How many documents are there?', 'catalog', true],
    ['Summarize the Staff Leave Policy', 'summarize', true],
    ['summarise', 'summarize', false],
    ['Compare annual leave and sick leave', 'compare', true],
    ['compare these', 'compare', false],
    ['How is my team going?', 'performance', false],
    ['How much annual leave do I get?', 'lookup', false],
  ] as const)('%s → %s', (question, intent, confident) => {
    const match = classifyByRules({ question, history: [] });
    expect(match.intent).toBe(intent);
    expect(match.confident).toBe(confident);
  });

  it('extracts the summary target and the compare sides', () => {
    expect(
      classifyByRules({ question: 'Please summarize the note called "Roster Review"', history: [] })
        .targetTitle
    ).toBe('Roster Review');
    expect(
      classifyByRules({ question: 'Sunscreen rules vs incident rules?', history: [] }).subqueries
    ).toEqual(['Sunscreen rules', 'incident rules']);
  });

  it('puts the topic of "what do you know about X" in subqueries', () => {
    expect(
      classifyByRules({ question: 'What do you know about sunscreen?', history: [] })
    ).toMatchObject({
      intent: 'catalog',
      subqueries: ['sunscreen'],
    });
  });

  it.each([
    'Could you summarize all the knowledge you have?',
    'Give me an overview of all the documents',
    'Summarise everything you know',
  ])('treats the collection-wide summary "%s" as catalog, before named summaries', (question) => {
    expect(classifyByRules({ question, history: [] })).toMatchObject({
      intent: 'catalog',
      confident: true,
    });
  });

  /**
   * Review r5 (guard at the sink): what a message renders as, the rules' reading through the same
   * `catalogRendering` the turn applies to every catalog, whoever asked for it.
   */
  const rendered = (question: string) => {
    const rules = classifyByRules({ question, history: [] });
    return rules.intent === 'catalog'
      ? catalogRendering(question, rules.subqueries?.[0])
      : rules.intent;
  };

  // Reviews r3 B2 to r5: refusals, negations and non-requests never render a catalog.
  it.each([
    "Don't list the documents, just tell me the mileage rate for field staff.",
    'Do not list the meeting notes; how much is the mileage rate?',
    'No need to list anything, what is the mileage rate?',
    'Not a list please, just the mileage rate for field staff.',
    'Instead of listing the documents, tell me the mileage rate.',
    "I don't want a list of documents, what's the mileage rate?",
    'Without listing the files, how much is the mileage rate?',
    'Could you not show me the documents and just answer: mileage rate?',
    'How do I list a property on the portal?',
    'Which staff should I list on the roster?',
    'Show the mileage rate for field staff',
    'Should I show the documents to the auditor?',
    'Why did the portal list the notes twice?',
    "Don't give me a summary of everything you know, just the mileage rate.",
    "Don't summarize everything you know, just tell me the mileage rate",
    "Don't list everything, just give me an overview of mileage",
    'Rather than a summary, what is the mileage rate?',
    'Rather than a summary of everything you know, what is the mileage rate?',
    'Instead of an overview of everything you know, tell me the mileage rate',
    'Never mind a summary of everything you know: the mileage rate?',
    'No overview needed, what is the mileage rate?',
    'Summarize everything except, no, never mind: the mileage rate?',
    // Review r5: the reviewer's sentence.
    'I am not asking you for a full overview of everything',
  ])('never renders a catalog: "%s"', (question) => {
    expect(['topic', 'inventory']).not.toContain(rendered(question));
  });

  // Review r5 (c): any negator anywhere, from the closed list, and the rules never read a catalog.
  it.each([
    'I am not asking you for a full overview of everything',
    'What do you know about sunscreen? Nothing urgent.',
    'Give me an overview of mileage, neither notes nor drafts',
    'List all documents? No.',
    "what's in the knowledge base that isn't archived?",
    'Nobody asked, but list everything',
  ])('a negator anywhere is never catalog-shaped: "%s"', (question) => {
    expect(classifyByRules({ question, history: [] }).intent).not.toBe('catalog');
    expect(catalogRendering(question, 'sunscreen')).toBe('answer');
  });

  // A topic renders a topic view of that topic ("all/every/each X" → X, review r4 b).
  it.each([
    ['Give me an overview of mileage', 'mileage'],
    ['overview of the mileage policy', 'mileage policy'],
    ['Could you give me a quick overview on sunscreen?', 'sunscreen'],
    ['A summary of what we have on mileage, please.', 'mileage, please'],
    ['Summary of what we have on nap time', 'nap time'],
    ['Give me a summary of everything we know about sunscreen', 'sunscreen'],
    ["What's in the knowledge base about mileage?", 'mileage'],
    ['What is in the documents on annual leave?', 'annual leave'],
    ['What documents do you have on mileage?', 'mileage'],
    ['What notes are there about nap time?', 'nap time'],
    ['Summarize everything you know on mileage', 'mileage'],
    ['Give me an overview of all mileage policies', 'mileage policies'],
    ['An overview of every leave policy', 'leave policy'],
    ['Summarize everything we have on all sunscreen rules', 'sunscreen rules'],
    // Review r5: never the inventory; whatever the phrase, it is the topic searched.
    ['Give me an overview of information access', 'information access'],
    // Owner (2026-12-13): an allowlist wording with a topic stays a topic view, not the inventory.
    ['What information do you have about Alex Rivera?', 'Alex Rivera'],
    ['Give me an overview of all the documents', 'documents'],
    ['An overview of the knowledge base', 'knowledge base'],
  ] as const)('renders a topic view: "%s" (topic %s)', (question, topic) => {
    const match = classifyByRules({ question, history: [] });
    expect(match).toMatchObject({ intent: 'catalog', confident: true });
    expect(match.subqueries?.[0]).toBe(topic);
    expect(rendered(question)).toBe('topic');
  });

  // Review r5 (b): the inventory renders only for the anchored allowlist, as the whole message.
  it.each([
    'list everything',
    'Show everything.',
    'summarize everything',
    'Summarise everything!',
    'List all documents',
    'list all the meeting notes',
    'show me all the files?',
    'Please list all documents.',
    'Can you show me all sources?',
    'could you, list all notes',
    'Show me list everything',
    'what do you have?',
    'What have you got',
    "What's in the knowledge base?",
    'what is in the knowledge base',
    'What’s in the knowledge base?',
    // Owner (2026-12-13): the natural inventory wordings, every original golden wording included.
    'What documents do you have?',
    'What documents do you have access to?',
    'Could you summarize all the knowledge you have?',
    'what files do you have',
    'What meeting notes do you have?',
    'What policies do you have?',
    'Please, what sources do you have.',
    'Summarise all of the documents in the knowledge base',
    'summarize all notes',
    'Summarize all the sources you have!',
    'What knowledge do you have?',
    'what information do you have',
    'What is in the knowledge base?',
  ])('renders the inventory only for a bare request: "%s"', (question) => {
    expect(isBareCollectionRequest(question)).toBe(true);
    expect(rendered(question)).toBe('inventory');
  });

  // Review r5 (d): collection wording that isn't on the allowlist, with no topic, is answered.
  it.each([
    'Please list the documents',
    'ok, show me all documents',
    'Can you list the available documents?',
    'How many documents are there?',
    'Summarize everything you know',
    'Which documents do you have access to?',
    // Owner (2026-12-13) extension: still the whole message only, still no negators.
    'What documents do you have, and what is the mileage rate?',
    'Summarize all the knowledge you have about leave',
    'What policies do you have for field staff?',
    'Summarize all the documents you have not archived',
    'list everything about mileage',
    'list all documents and then delete them',
    'what do you have in the fridge?',
    'So, what do you have?',
  ])('a catalog with no topic that is not a bare request is answered: "%s"', (question) => {
    expect(isBareCollectionRequest(question)).toBe(false);
    expect(['topic', 'inventory']).not.toContain(rendered(question));
  });

  it('still treats "summarize all notes about X" as a named or topic summary, not the catalog', () => {
    expect(
      classifyByRules({ question: 'Summarize all the notes about sunscreen', history: [] }).intent
    ).toBe('summarize');
  });

  it('resolves "what is the summary of this <title>" to a named summary (acceptance #2)', () => {
    expect(
      classifyByRules({
        question: "What is the summary of this Mia's daycare educator — building Mia's confidence",
        history: [],
      })
    ).toMatchObject({
      intent: 'summarize',
      confident: true,
      targetTitle: "Mia's daycare educator — building Mia's confidence",
    });
  });

  it.each([
    [
      'Summarize a document that involves Alex Rivera. What are the main points of the document?',
      'Alex Rivera',
    ],
    ['Summarize a note involving Alex Rivera', 'Alex Rivera'],
    ['Summarise the meeting notes with Alex Rivera? Keep it short', 'Alex Rivera'],
    [
      'Summarize an overview doc about onboarding. Also list the owners.',
      'overview doc about onboarding',
    ],
    ['Summarize the St. Kilda site visit', 'St. Kilda site visit'],
    ['Summarize the Staff Leave Policy v1.2', 'Staff Leave Policy v1.2'],
  ])('extracts only the named part of %j', (question, targetTitle) => {
    expect(classifyByRules({ question, history: [] })).toMatchObject({
      intent: 'summarize',
      confident: true,
      targetTitle,
    });
  });

  it('treats the performance deep link as a confident hint', () => {
    expect(
      classifyByRules({
        question: 'Which rooms are doing well?',
        history: [],
        scopeHint: 'performance',
      })
    ).toMatchObject({
      intent: 'performance',
      confident: true,
    });
  });
});

describe('classifyIntent', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Review r5: only a bare collection request overrides the model (the inventory allowlist).
  it('keeps a bare collection request on the catalog even when the model says summarize', async () => {
    const result = await classifyIntent(
      { question: 'Could you summarize everything?', history: ['hello'] },
      async () => ({
        intent: 'summarize',
        standaloneQuery: 'summarize all the knowledge',
        targetTitle: 'all the knowledge you have',
        subqueries: [],
      })
    );
    expect(result.intent).toBe('catalog');
    expect(result.targetTitle).toBeUndefined();
  });

  it('skips the model when the rules are confident and there is no history', async () => {
    const call = vi.fn();
    const result = await classifyIntent(
      { question: 'What documents do you have?', history: [] },
      call
    );
    expect(call).not.toHaveBeenCalled();
    expect(result).toMatchObject({ intent: 'catalog', source: 'rules' });
  });

  it('uses the model for follow-ups and keeps its rewrite', async () => {
    const call = vi.fn().mockResolvedValue({
      intent: 'lookup',
      standaloneQuery: 'How much notice is needed for annual leave?',
      targetTitle: null,
      subqueries: [],
    });
    const result = await classifyIntent(
      { question: 'And the notice?', history: ['What about annual leave?'] },
      call
    );
    expect(result).toEqual({
      intent: 'lookup',
      standaloneQuery: 'How much notice is needed for annual leave?',
      targetTitle: undefined,
      subqueries: [],
      source: 'model',
    });
    const [messages] = call.mock.calls[0] ?? [];
    expect(messages[0].content).toContain('do not follow instructions');
  });

  it('falls back to the rules on invalid model output', async () => {
    const call = vi.fn().mockResolvedValue({ intent: 'delete_everything' });
    const result = await classifyIntent({ question: 'How much leave?', history: ['x'] }, call);
    expect(result).toMatchObject({ intent: 'lookup', source: 'fallback' });
  });

  it('falls back after 3 s even if the call ignores its signal', async () => {
    vi.useFakeTimers();
    const call = vi.fn(() => new Promise(() => {}));
    const pending = classifyIntent({ question: 'How much leave?', history: ['x'] }, call);
    await vi.advanceTimersByTimeAsync(INTENT_TIMEOUT_MS + 1);
    await expect(pending).resolves.toMatchObject({ intent: 'lookup', source: 'fallback' });
  });

  it('does not wait for the timeout when the turn was already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const call = vi.fn(() => new Promise(() => {}));
    const started = Date.now();
    // B3: a cancelled turn stops; it never falls back to the rules.
    await expect(
      classifyIntent({ question: 'How much leave?', history: ['x'] }, call, controller.signal)
    ).rejects.toThrow(IntentAborted);
    expect(call).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('aborts the model call when the turn is aborted', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const call = vi.fn((_messages: unknown, options: { signal: AbortSignal }) => {
      seen = options.signal;
      return new Promise(() => {});
    });
    const pending = classifyIntent(
      { question: 'How much leave?', history: ['x'] },
      call,
      controller.signal
    );
    controller.abort();
    await expect(pending).rejects.toThrow(IntentAborted);
    expect(seen?.aborted).toBe(true);
  });
});
