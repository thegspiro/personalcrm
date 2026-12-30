/**
 * Match a full name typed into a search box.
 *
 * First and last names are separate columns, so "Jane Doe" is contained in
 * neither, and asking each column for the whole phrase found nobody. Every word
 * has to turn up in one of the name columns instead, in any order.
 *
 * Returns a list to spread into an `OR` beside the single-column matches. It is
 * empty for a single word, which those matches already answer.
 */
export function fullNameMatches(search: string) {
  const words = search.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return [];
  return [
    {
      AND: words.map((word) => ({
        OR: [
          { firstName: { contains: word } },
          { lastName: { contains: word } },
          { nickname: { contains: word } },
        ],
      })),
    },
  ];
}
