// :dog: (Lucide) · :vespa: (custom SVG in the icon folder) · :tada: (emoji)
// underscores allowed for emoji shortcodes like :white_check_mark:
// The name needs a letter and the colons must not touch a letter/digit outside, so times and
// ranges (1:46:49, 12:30-7:00, HH:mm:ss) stay text. Costs all-digit, 1-char, and +/- emoji
// like :100:, :1234:, :+1:, :-1:, :a:, :b:, :m:, :o:, :v:, :x:.
export const TOKEN = /^(?=[a-z0-9_-]*[a-z])[a-z0-9][a-z0-9_-]*[a-z0-9]$/;
const RE = /:((?=[a-z0-9_-]*[a-z])[a-z0-9][a-z0-9_-]*[a-z0-9]):(?![\p{L}\p{N}_])/gu;
const WORD = /[\p{L}\p{N}_]/u;

// Leading boundary checked by hand: Obsidian's review forbids regex lookbehind (old iOS lacks it).
export function* shortcodes(text) {
  for (const m of text.matchAll(RE)) if (!m.index || !WORD.test(text[m.index - 1])) yield m;
}
