const FROM = 'İIıŞşĞğÜüÖöÇç';
const TO = 'iiissgguuoocc';

/** Same folding as the SQL `norm_text()` function: used here to recognise CSV headers in Turkish or English. */
export function normText(value: string): string {
  let out = '';
  for (const ch of value) {
    const i = FROM.indexOf(ch);
    out += i >= 0 ? TO[i] : ch;
  }
  return out
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
