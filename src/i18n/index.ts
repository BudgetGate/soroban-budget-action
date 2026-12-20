import { en, ReportMessages } from './en';
import { es } from './es';

const LANGUAGES: Record<string, Partial<ReportMessages>> = {
  en,
  es,
};

export const AVAILABLE_LANGUAGES = Object.keys(LANGUAGES);

export function resolveLanguage(language?: string): string {
  const normalized = (language ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'default') return 'en';
  if (!Object.prototype.hasOwnProperty.call(LANGUAGES, normalized)) {
    throw new Error(`Unsupported language ${JSON.stringify(language)}. Available languages: ${AVAILABLE_LANGUAGES.join(', ')}`);
  }
  return normalized;
}

export function missingTranslations(language: string): Array<keyof ReportMessages> {
  const lang = resolveLanguage(language);
  const dict = LANGUAGES[lang] ?? en;
  return (Object.keys(en) as Array<keyof ReportMessages>).filter((k) => !dict[k]);
}

export function formatMessage(
  language: string | undefined,
  key: keyof ReportMessages,
  vars?: Record<string, string | number>,
): string {
  const lang = resolveLanguage(language);
  const dict = LANGUAGES[lang] ?? en;
  let template = dict[key] ?? en[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      template = template.split(`{${k}}`).join(String(v));
    }
  }
  return template;
}
