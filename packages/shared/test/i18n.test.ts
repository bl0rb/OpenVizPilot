import { describe, expect, it } from 'vitest';
import { getCurrentLocale, normalizeLocale, setLocaleOverride, t } from '../src/i18n';

describe('i18n helpers', () => {
  it('normalizes German and English locales', () => {
    expect(normalizeLocale('de-DE')).toBe('de');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('fr-FR')).toBe('en');
  });

  it('returns translated strings for the requested locale', () => {
    expect(t('composer.placeholder', 'de')).toBe('Frage zum Dashboard… („/“ für Befehle)');
    expect(t('composer.placeholder', 'en')).toBe('Question about the dashboard… ("/" for commands)');
  });

  it('offers the consent and error texts of the extension in both languages', () => {
    for (const key of [
      'app.confirm.mcpMessage', 'app.chat.connectionLost', 'app.chat.middlewareError', 'app.chat.notEventStream', 'app.access.statusUnavailableHttp',
      'login.failed', 'login.foreignRedirect', 'login.windowClosed', 'prefs.saveHttp', 'action.error.worksheetNotFound',
      'message.tool.tableau_datasource_search', 'message.tool.tableau_datasource_fields', 'message.tool.tableau_datasource_query',
    ]) {
      expect(t(key, 'de'), key).not.toBe(key);
      expect(t(key, 'en'), key).not.toBe(key);
      expect(t(key, 'en'), key).not.toBe(t(key, 'de'));
    }
  });

  it('interpolates placeholders', () => {
    expect(t('app.starters.worksheet', 'de', { name: 'Revenue' })).toBe('Was zeigt „Revenue”?');
    expect(t('app.starters.worksheet', 'en', { name: 'Revenue' })).toBe('What does “Revenue” show?');
  });

  it('prefers the language chosen in the extension over the browser language', () => {
    setLocaleOverride('de');
    expect(getCurrentLocale()).toBe('de');
    expect(t('settings.language')).toBe('Sprache');
    setLocaleOverride('en');
    expect(t('settings.language')).toBe('Language');
    setLocaleOverride(null);
  });
});
