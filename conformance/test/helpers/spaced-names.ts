// Names with spaces in them, for init-prose.test.ts and mysql/init-prose.test.ts (ruling
// R6-PROSE-1): init wraps its prose at spaces, and folds runs of them.

/** Forty-eight characters: a run of two spaces, then words that no other text holds. */
export const spaced = (letter: string): string => `${letter}a  ${Array.from({ length: 9 }, (_, i) => `${letter}${String.fromCharCode(98 + i)}zz`).join(' ')}`;

/** The lines of an output that hold a part of a name and not the whole of it, as it is spelled. */
export function broken(where: string, output: string, letters: string): string[] {
  const out: string[] = [];
  for (const line of output.split('\n')) {
    for (const letter of letters) {
      const name = spaced(letter);
      const rest = line.split(name).join('');
      if (name.split(/ +/).slice(1).some((word) => new RegExp(`\\b${word}\\b`).test(rest))) out.push(`${where}: the name ${letter} is split or its spaces are folded: ${line.trim()}`);
    }
  }
  return [...new Set(out)];
}

/** How many times an output holds these names whole: a case where it is none shows nothing. */
export const whole = (output: string, letter: string): number => output.split(spaced(letter)).length - 1;
