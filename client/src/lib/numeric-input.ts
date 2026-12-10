const ASCII_NUMBER_RE = /^\d*\.?\d*$/;

/**
 * Converts Arabic-Indic (U+0660-U+0669) and Persian (U+06F0-U+06F9) digits,
 * plus the Arabic decimal (U+066B) and thousands (U+066C) separators, into
 * ASCII characters suitable for `<input type="number">`.
 *
 * Returns `null` when the text has no Arabic/Persian numeric characters,
 * contains unsupported characters, or produces more than one decimal point so
 * callers leave browser defaults untouched. Callers insert the returned text
 * via `document.execCommand("insertText")` rather than mutating `.value`
 * directly because number inputs have no selection API.
 */
export function arabicDigitsToAscii(text: string): string | null {
  let hasArabic = false;
  let out = "";

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x0660 && code <= 0x0669) {
      hasArabic = true;
      out += String.fromCharCode(code - 0x0660 + 48);
    } else if (code >= 0x06f0 && code <= 0x06f9) {
      hasArabic = true;
      out += String.fromCharCode(code - 0x06f0 + 48);
    } else if (code === 0x066b) {
      hasArabic = true;
      out += ".";
    } else if (code === 0x066c) {
      hasArabic = true;
    } else if ((code >= 48 && code <= 57) || code === 46) {
      out += text[i];
    } else {
      return null;
    }
  }

  if (!hasArabic) return null;
  if (!ASCII_NUMBER_RE.test(out)) return null;
  return out;
}
