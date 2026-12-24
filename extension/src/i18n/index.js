import en from '../locales/en.json';
import zh from '../locales/zh.json';
import ja from '../locales/ja.json';
import fr from '../locales/fr.json';
import es from '../locales/es.json';

const dictionaries = { en, zh, ja, fr, es };

function detectLocale() {
  if (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage) {
    const ui = chrome.i18n.getUILanguage();
    if (ui) return normalizeLocale(ui);
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return normalizeLocale(navigator.language);
  }
  return 'en';
}

function normalizeLocale(raw) {
  const base = raw.toLowerCase().split('-')[0];
  if (dictionaries[base]) return base;
  return 'en';
}

const currentLocale = detectLocale();
const dict = dictionaries[currentLocale] || dictionaries.en;

export function getLocale() {
  return currentLocale;
}

export function t(key, vars = {}) {
  const lookup = dictionary => key.split('.').reduce((obj, k) => obj?.[k], dictionary);
  let value = lookup(dict);
  // A locale dictionary that has not caught up with new keys yet falls back
  // to English before giving up and showing the raw key to the user.
  if (typeof value !== 'string' && dict !== dictionaries.en) {
    value = lookup(dictionaries.en);
  }
  if (typeof value !== 'string') return key;
  return value.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    return vars[name] !== undefined ? String(vars[name]) : `{{${name}}}`;
  });
}
