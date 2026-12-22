import { useFilter } from '@/contexts/filter-context';

// Comic replacements for profanity/expletives
const PROFANITY: [RegExp, string][] = [
  [/\bfuck(ing|ed|er|ers|s)?\b/gi,        '$#@!'],
  [/\bshit(ty|head|s|face)?\b/gi,          '$#!+'],
  [/\bbullshit\b/gi,                        '$#!+'],
  [/\bbitch(es|y|ass)?\b/gi,               'b!+©h'],
  [/\basshole(s)?\b/gi,                    '@$$!'],
  [/\bass\b/gi,                             '@$$'],
  [/\bdamn(ed)?\b/gi,                      'd@mn'],
  [/\bcrap(py)?\b/gi,                      'cr@p'],
  [/\bpiss(ed)?\b/gi,                      'p!$$'],
  [/\bdick(s|head)?\b/gi,                 'd!©k'],
  [/\bcock(s|sucker)?\b/gi,               '©0©k'],
  [/\bwhore(s)?\b/gi,                      'wh0r3'],
  [/\bslut(s|ty)?\b/gi,                   '$!u+'],
  [/\bpussy\b/gi,                           'pu$$y'],
  [/\bcunt(s)?\b/gi,                       '©#n+'],
  [/\bwanker(s)?\b/gi,                     'w@nk3r'],
  [/\bbollocks\b/gi,                       'b0ll0©k$'],
  [/\barse\b/gi,                            '@r$3'],
  [/\btwat\b/gi,                            'tw@+'],
  [/\bprick(s)?\b/gi,                      'pr!©k'],
  [/\bdouche(bag)?\b/gi,                   'd0u©h3'],
  [/\bjackass\b/gi,                        'j@©k@$$'],
  [/\bdumbass\b/gi,                        'dumb@$$'],
  [/\bbastard(s)?\b/gi,                    'b@$+@rd'],
  [/\bgoddamn\b/gi,                        'g0dd@mn'],
  [/\bbitchass\b/gi,                       'b!+©h@$$'],
  [/\bmotherfuck(er|ing)?\b/gi,            'm0th3r$#@!'],
  [/\bsonofabitch\b/gi,                    '$#@!0f@b!+©h'],
  [/\bshithead\b/gi,                       '$#!+h3@d'],
  [/\bfuckhead\b/gi,                       '$#@!h3@d'],
  [/\bcockhead\b/gi,                       '©0©kh3@d'],
  [/\bfuckface\b/gi,                       '$#@!f@©3'],
  [/\bassface\b/gi,                        '@$$f@©3'],
  [/\bcraphead\b/gi,                       'cr@ph3@d'],
];

// Fixed slur replacements — deterministic, stable on every render
const SLURS: [RegExp, string][] = [
  // Racial
  [/\bn+i+g+g+[ae]+r+s?\b/gi,        'neighbor'],
  [/\bn+i+g+g+[ae]+\b/gi,             'neighbor'],
  [/\bc+h+i+n+k+s?\b/gi,              'person'],
  [/\bs+p+i+c+k?s?\b/gi,              'friend'],
  [/\bk+i+k+e+s?\b/gi,                'person'],
  [/\bw+e+t+b+a+c+k+s?\b/gi,         'neighbor'],
  [/\bg+o+o+k+s?\b/gi,                'person'],
  [/\bc+o+o+n+s?\b/gi,                'buddy'],
  [/\bc+r+a+c+k+e+r+s?\b/gi,         'person'],
  [/\bz+i+p+p+e+r+h+e+a+d+s?\b/gi,  'neighbor'],
  [/\bs+a+n+d+n+i+g+g+e+r+s?\b/gi,  'neighbor'],
  [/\bt+o+w+e+l+h+e+a+d+s?\b/gi,    'person'],
  [/\br+a+g+h+e+a+d+s?\b/gi,         'person'],
  [/\bc+a+m+e+l+j+o+c+k+e+y+s?\b/gi,'friend'],
  [/\bh+y+k+e+s?\b/gi,               'person'],
  [/\bj+e+w+b+o+y+s?\b/gi,           'buddy'],
  [/\bs+p+o+o+k+s?\b/gi,             'person'],
  [/\bj+i+g+a+b+o+o+s?\b/gi,        'neighbor'],
  [/\bs+a+m+b+o+s?\b/gi,             'buddy'],
  [/\bm+o+o+l+i+e+s?\b/gi,          'person'],
  [/\bp+a+k+i+s?\b/gi,               'friend'],
  [/\bw+o+g+s?\b/gi,                 'person'],
  [/\bw+o+p+s?\b/gi,                 'neighbor'],
  [/\bd+a+g+o+s?\b/gi,               'friend'],
  [/\bg+r+e+a+s+e+r+s?\b/gi,        'person'],
  [/\bc+h+i+n+g+c+h+o+n+g\b/gi,     'person'],
  [/\bp+a+j+e+e+t+s?\b/gi,          'friend'],
  // Homophobic
  [/\bf+a+g+g?o+t+s?\b/gi,          'person'],
  [/\bf+a+g+s?\b/gi,                 'friend'],
  [/\bd+y+k+e+s?\b/gi,              'person'],
  [/\bp+o+o+f+t+e+r+s?\b/gi,       'buddy'],
  [/\bf+u+d+g+e+p+a+c+k+e+r+s?\b/gi,'person'],
  // Ableist
  [/\br+e+t+a+r+d+e+d\b/gi,         'person'],
  [/\br+e+t+a+r+d+s?\b/gi,          'person'],
  [/\bs+p+a+z+z?\b/gi,              'buddy'],
  [/\bm+o+n+g+s?\b/gi,              'person'],
  [/\bi+m+b+e+c+i+l+e+s?\b/gi,     'person'],
  // Misogynistic
  [/\bs+k+a+n+k+s?\b/gi,            'person'],
  [/\bh+a+r+l+o+t+s?\b/gi,         'person'],
];

export function filterText(text: string): string {
  let filtered = text;

  // Replace slurs with fixed humanizing words
  // If the matched word ends in 's', make the replacement plural too
  for (const [pattern, replacement] of SLURS) {
    filtered = filtered.replace(pattern, (match) => {
      return match.endsWith('s') || match.endsWith('S')
        ? replacement + 's'
        : replacement;
    });
  }

  // Replace profanity with comic symbols
  for (const [pattern, replacement] of PROFANITY) {
    filtered = filtered.replace(pattern, replacement);
  }

  return filtered;
}

export function useFilteredText(text: string): string {
  const { isFiltered } = useFilter();
  if (!isFiltered || !text) return text;
  return filterText(text);
}
