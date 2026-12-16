export const CONCEPT_LIMIT = 20;

export function conceptLength(value: string) {
  return Array.from(value.trim()).length;
}

export function validConcept(value: string) {
  const text = value.trim();
  return conceptLength(text) <= CONCEPT_LIMIT && /[^\s\p{Cf}]/u.test(text)
    && !/[\p{Cc}\u2028\u2029]/u.test(text);
}
