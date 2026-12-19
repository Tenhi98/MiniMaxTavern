import { translator } from '../../client/locales/translate.mjs';
import english from './en.mjs';

const zh = translator();
const en = translator(english);

export function forLanguage(language) {
  return language === 'en' ? en : zh;
}
