import { translator } from './locales/translate.mjs';
import english from './locales/en.js';

// The original Chinese copy is both the lookup key and the fallback.
const catalogs = { en: translator(english), 'zh-CN': translator() };
let locale = 'zh-CN';

export function tr(source, ...values) {
  return catalogs[locale](source, ...values);
}

export function setLocale(language) {
  locale = Object.hasOwn(catalogs, language) ? language : 'zh-CN';
}

export function getLocale() {
  return locale;
}

export function loreReason(reason = '') {
  const suffix = ' · 超出预算';
  const over = reason.endsWith(suffix);
  const base = over ? reason.slice(0, -suffix.length) : reason;
  const hit = /^命中「([\s\S]+)」$/.exec(base);
  return (hit ? tr('命中「{0}」', hit[1]) : tr(base)) + (over ? tr(suffix) : '');
}
