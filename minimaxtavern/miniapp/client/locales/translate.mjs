// Source text is the fallback. Replace numbered placeholders once, leaving
// roleplay macros and any placeholders inside user data untouched.
export function translator(catalog) {
  return (source, ...values) => {
    const template = catalog && Object.hasOwn(catalog, source) ? catalog[source] : source;
    return values.length ? template.replace(/\{(\d+)\}/g, (key, i) => i < values.length ? values[i] : key) : template;
  };
}
