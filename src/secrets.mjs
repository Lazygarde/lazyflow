// Hides secrets in evidence before it is stored. docs/EVIDENCE.md.
// Only a known format or a name that says "secret" counts. Never "long and random": that is also what a commit id looks like.
// Every pattern is linear: anchored on a literal, or bounded. Bounded repeats also keep the regexp stack small.
import { basename } from 'node:path';

export const HIDDEN = '[secret hidden]';

const PASS = 'password|passwd|passphrase|passcode|store[_-]?pass|key[_-]?pass|[_-]pass|[_-]pwd';
const NAME = `(?:${PASS}|token|secret|secret[_-]?key|api[_-]?key|access[_-]?key(?:[_-]?id)?|account[_-]?key|private[_-]?key|signing[_-]?key`
  + '|encryption[_-]?key|x-(?:amz|goog)-signature|authorization|_auth)(?:_base(?:64)?|_b64|[_-](?:prod|dev|test|staging|live)|_?\\d{1,2})?';
/** Up to the closing quote, also when the line ends before it; else up to a space or the end of the item. */
const VALUE = '(?:(\\\\{1,7}["\'])(?:(?!\\\\{1,7}["\'])[^\\n]){0,50000}|"(?:\\\\.|[^"\\\\\\n]){0,50000}|\'(?:\\\\.|[^\'\\\\\\n]){0,50000}|`[^`\\n]{0,50000}'
  + '|(?:[^\\s"\'`&,;)}\\]\\\\]|\\\\(?!["\'nrt])|&(?![\\w.-]{1,40}=)|[,;)}\\]](?=[^\\s"\'`,;)}\\]\\\\])){1,50000})';

const PEM = '-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----';
/** A word starts here; also after an escaped line break, an URL escape, a colour code or the minus of a diff line. */
const START = '(?:(?<![\\w-])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2})|(?<=(?<![^\\n])-)|(?<=\\x1b\\[[\\d;]{0,20}m))';
const FORMATS = [
  'gh[pousr]_[A-Za-z0-9]{20,20000}', 'github_pat_\\w{20,20000}', 'gl(?:pat|dt|rt|cbt|ptt|ft|oas|soat|agent)-[\\w.-]{20,20000}',
  'sk-(?=[\\w-]{0,200}\\d)[\\w-]{20,20000}', '[srp]k_(?:live|test)_[A-Za-z0-9]{16,20000}', 'whsec_[A-Za-z0-9+/=]{20,20000}',
  '(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])',
  'AIza[\\w-]{35}', 'GOCSPX-[\\w-]{20,20000}', 'ya29\\.[\\w.-]{20,20000}', '1//0[\\w-]{30,20000}',
  'xox[a-z]-[\\w-]{10,20000}', 'xapp-\\d-[\\w-]{10,20000}', 'npm_[A-Za-z0-9]{36}', 'pypi-[\\w-]{50,20000}', 'hf_[A-Za-z0-9]{30,20000}',
  'SG\\.[\\w-]{16,20000}\\.[\\w-]{16,20000}', 'do[opr]_v1_[a-f0-9]{64}', 'shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}', 'sbp_[a-f0-9]{40}',
  '(?:gsk_|xai-|lin_api_)[A-Za-z0-9]{32,20000}', 'AGE-SECRET-KEY-1[A-Z0-9]{50,20000}', '\\d{8,10}:AA[\\w-]{33}',
  'eyJ[\\w-]{8,20000}(?:\\.[\\w-]{0,20000}){2,4}',
].join('|');

// [what, instead, true when a sentence can look the same]
const RULES = [
  [new RegExp(`(${PEM})(?:(?:(?!-----)[\\s\\S]){0,12000}-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:(?:\\s|\\\\[nr]){1,8}[A-Za-z0-9+/=]{16,2000}){1,2000})`, 'g'), `$1 ${HIDDEN}`],
  // A number right after the colon is a port, not a password.
  [/(:\/\/[^\s:/@?#"'<>]{0,200}:)(?!\d{1,5}(?:[/?#]|$))(?:[^\s/"'<>]{1,400}|[^\s@"'<>]{1,400})@/gm, `$1${HIDDEN}@`],
  [/((?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\/)[\w/-]{20,2000}/g, `$1${HIDDEN}`],
  // Any other scheme: the parts after it are not known, so the whole header goes.
  [/(authorization\\{0,7}["']?[ \t]{0,8}[:=][ \t]{0,8}")(?!(?:bearer|basic|token) )(?=[\w-]{1,40} {1,4}[^\s"'])(?:\\.|[^"\\\r\n]){1,8000}/gi, `$1${HIDDEN}`, true],
  [/(authorization\\{0,7}["']?[ \t]{0,8}[:=][ \t]{0,8}(?:'|\\{1,7}["'])?)(?!(?:bearer|basic|token) )(?=[\w-]{1,40} {1,4}[^\s"'])[^\r\n'\\]{1,8000}/gi, `$1${HIDDEN}`, true],
  [/(cookie\\?["']?[ \t]{0,8}:[ \t]{0,8})\[(?!secret hidden)(?=[^\]]{0,200}=)[^\]]{1,8000}\]?/gi, `$1${HIDDEN}`],
  [/(cookie\\?["']?[ \t]{0,8}:[ \t]{0,8}\\?["']?)(?=[^\s=]{1,100}=)[^\r\n"']{1,50000}/gi, `$1${HIDDEN}`],
  [/(\bcurl\b[^\n]{0,500}?\s(?:-u|--user)[ =]?["']?[^\s:"']{1,100}:)(?!\[secret hidden)[^\s"']{1,2000}/g, `$1${HIDDEN}`],
  [/(\blogin\s{1,8}\S{1,100}\s{1,8}password\s{1,8})(?!\[secret hidden)\S{1,2000}/g, `$1${HIDDEN}`, true],
  [new RegExp(`(<[\\w:.-]{0,40}?${NAME}>)[^<\\n]{1,20000}(?=</)`, 'gi'), `$1${HIDDEN}`],
  [new RegExp(`${START}(?:${FORMATS})`, 'g'), HIDDEN],
  [/\b([Bb]earer|[Bb]asic)( {1,4})(?=[\w.~+/-]{0,200}[\dA-Z=])[\w.~+/-]{16,20000}={0,4}/g, `$1$2${HIDDEN}`],
];
const SCHEME = '(?:(?:Bearer|Basic|Token|Digest) {1,4})?';
const PAIR_RE = new RegExp(`(${NAME})((?:\\\\{0,7}["'\`])?[ \\t]{0,8}(?::=|:(?!:)|=(?![=>~])|=>(?=[ \\t]{0,8}["']))[ \\t]{0,8}${SCHEME})(${VALUE})`, 'gi');
const FLAG_RE = new RegExp(`((?<![\\w-])--?[\\w-]{0,40}?${NAME})( )(?!-)(${VALUE})`, 'gi');

const PASS_RE = new RegExp(`(?:${PASS})`, 'i');
const NOT_A_VALUE_RE = /^(?:null|undefined|true|false|none|nil|string|str|number|int|boolean|bool|any|unknown|required|optional|missing|empty)\??$/i;
const VARIABLE_RE = /^(?:\$[A-Z_][A-Z0-9_]*|\$?\{[^{}]*\}?|\{\{.*|<[\w -]+>|%[sd])$/;
const COUNT_RE = /^[\d.:,_%]{1,15}$/;
const PROSE_RE = /^(?:is|are|was|to|and|or|for|must|not|in|from|with|flag|option|value|requires?)$/i;
const COMPLAINT_RE = /(?:unexpected|invalid|illegal|expected|missing|unknown|wrong|bad) $/i;

function hideValue(all, name, between, value, escaped, at, text) {
  const open = escaped ?? (/^["'`]/.test(value) ? value[0] : '');
  const inner = value.slice(open.length);
  if (/^\[(?:secret|cut)\b/.test(inner) || !/[\p{L}\p{N}]/u.test(inner)) return all;
  if (NOT_A_VALUE_RE.test(inner) || VARIABLE_RE.test(inner)) return all;
  if (COUNT_RE.test(inner) && !PASS_RE.test(name)) return all;
  // "Unexpected token: foo" is an error message, not a value.
  if (!open && /^\D{1,15}$/.test(inner) && COMPLAINT_RE.test(text.slice(Math.max(0, at - 12), at))) return all;
  return name + between + open + HIDDEN;
}

/** In a sentence "token: expired" is prose; a value there is quoted, assigned with "=" or has a digit. */
const hideInSentence = (...m) => (/:\s*(?:(?:bearer|basic|token|digest) +)?$/i.test(m[2]) && !/^["'`\\]|\d/.test(m[3]) ? m[0] : hideValue(...m));

/** The same text with every known secret replaced. Hiding twice changes nothing more. `sentence`: written by a person or an agent, not by a program. */
export function hideSecrets(text, { sentence = false } = {}) {
  let out = text;
  for (const [re, to, loose] of RULES) {
    out = out.replace(re, sentence && loose ? (all, start) => (/\d/.test(all.slice(start.length)) ? start + HIDDEN : all) : to);
  }
  return out.replace(PAIR_RE, sentence ? hideInSentence : hideValue)
    .replace(FLAG_RE, (...m) => (PROSE_RE.test(m[3]) ? m[0] : hideValue(...m)));
}

/** The same for every text inside the arguments of a command. */
export function hideInArgs(value) {
  if (typeof value === 'string') return hideSecrets(value, { sentence: true });
  if (Array.isArray(value)) return value.map(hideInArgs);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, x]) => [key, hideInArgs(x)])) : value;
}

const FLAG_WORD_RE = new RegExp(`^--?[\\w-]{0,60}?${NAME}$`, 'i');
const PAIR_WORD_RE = new RegExp(`^([\\w.-]{0,60}?${NAME}=)[\\s\\S]+$`, 'i');

/** The words of a command: here the limits of each value are known, so spaces and quotes in it do not matter. */
export function hideWords(words) {
  return words.map((word, i) => {
    const before = words[i - 1] ?? '';
    if (FLAG_WORD_RE.test(before) && !word.startsWith('--')) return HIDDEN;
    if (words.slice(0, i).some((w) => basename(w) === 'curl')) {
      if (/^(?:-\w*u|--user)$/.test(before)) return word.replace(/:[\s\S]*$/, `:${HIDDEN}`);
      if (/^(?:-u|--user=)[^:]+:/.test(word)) return word.replace(/:[\s\S]*$/, `:${HIDDEN}`);
    }
    if (!/^-\w*c$/.test(before) && PAIR_WORD_RE.test(word)) return word.replace(PAIR_WORD_RE, `$1${HIDDEN}`);
    return hideSecrets(word);
  });
}
