export type CodeTokenKind =
  | 'kw'
  | 'str'
  | 'num'
  | 'com'
  | 'lit'
  | 'fn'
  | 'attr'
  | 'tag'
  | 'op'
  | 'add'
  | 'del'
  | 'hunk'
  | 'meta';

export interface CodeToken {
  text: string;
  kind?: CodeTokenKind;
}

interface LangSpec {
  keywords: Set<string>;
  literals: Set<string>;
  lineComment?: string;
  blockComment?: [string, string];
  tripleQuotes?: boolean;
  templateLiteral?: boolean;
  variables?: boolean;
  caseInsensitiveKeywords?: boolean;
  preprocessor?: boolean;
}

function set(list: string): Set<string> {
  return new Set(list.split(/\s+/).filter(Boolean));
}

const TS_KW = set('import export from as default class extends implements interface type enum namespace function return if else for while do switch case break continue const let var new delete typeof instanceof in of void yield async await try catch finally throw super static public private protected readonly abstract override declare module require this get set keyof infer is asserts satisfies using');
const TS_LIT = set('true false null undefined NaN Infinity');

const PY_KW = set('import from as class def return if elif else for while in is not and or pass break continue lambda with as try except finally raise yield async await with global nonlocal del assert match case');
const PY_LIT = set('True False None self cls');

const SH_KW = set('if then else elif fi for while in do done case esac function select until return export local readonly declare set unset source alias cd echo printf exit trap eval exec shift');
const SH_LIT = set('true false');

const SQL_KW = set('select from where group by order having insert into values update set delete create table drop alter add column index view as join inner left right full outer on union all distinct limit offset and or not in is null like between exists case when then else end primary key foreign references constraint default unique check begin commit rollback transaction grant revoke');
const SQL_LIT = set('true false null');

const GO_KW = set('package import func type struct interface var const map chan go defer return if else for range switch case default break continue fallthrough select goroutine nil true false');
const GO_LIT = set('true false nil iota');

const RS_KW = set('fn let mut const static struct enum trait impl pub use mod crate self super as where for while loop match if else return break continue in ref move unsafe async await dyn type extern');
const RS_LIT = set('true false Some None Ok Err Self');

const JAVA_KW = set('package import public private protected static final class interface extends implements abstract void int long short byte char float double boolean new return if else for while do switch case break continue try catch finally throw throws synchronized volatile transient native instanceof this super enum record var');
const JAVA_LIT = set('true false null');

const C_KW = set('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool class namespace template typename public private protected virtual override new delete this using include');
const C_LIT = set('true false NULL nullptr');

function normalizeLang(lang: string): string {
  const l = (lang || '').trim().toLowerCase().replace(/^\./, '');
  const map: Record<string, string> = {
    typescript: 'ts', tsx: 'ts', javascript: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts',
    python: 'python', py: 'python',
    bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
    yml: 'yaml',
    golang: 'go',
    'c++': 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hpp: 'cpp',
    patch: 'diff',
    scss: 'css',
    xml: 'html', vue: 'html',
  };
  return map[l] ?? l;
}

function pushToken(out: CodeToken[], text: string, kind?: CodeTokenKind): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (!kind && last && !last.kind) last.text += text;
  else out.push(kind ? { text, kind } : { text });
}

function highlightDiff(code: string): CodeToken[] {
  const lines = code.split('\n');
  const out: CodeToken[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) pushToken(out, '\n');
    const line = lines[i]!;
    if (!line) continue;
    let kind: CodeTokenKind | undefined;
    if (line.startsWith('+++') || line.startsWith('---')) kind = 'meta';
    else if (line.startsWith('+')) kind = 'add';
    else if (line.startsWith('-')) kind = 'del';
    else if (line.startsWith('@@')) kind = 'hunk';
    else if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('Binary ') || line.startsWith('+++')) kind = 'meta';
    pushToken(out, line, kind);
  }
  return out;
}

function highlightJson(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === '\\') j += 2;
        else if (code[j] === '"') { j++; break; }
        else j++;
      }
      let k = j;
      while (k < code.length && /[ \t]/.test(code[k]!)) k++;
      const isKey = code[k] === ':';
      pushToken(out, code.slice(i, j), isKey ? 'attr' : 'str');
      i = j;
      continue;
    }
    if (/[0-9-]/.test(c) && /^(?:-?\d)/.test(code.slice(i, i + 2))) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(code.slice(i));
      if (m) { pushToken(out, m[0], 'num'); i += m[0].length; continue; }
    }
    if (/[A-Za-z]/.test(c)) {
      const m = /^[A-Za-z]+/.exec(code.slice(i))!;
      const word = m[0];
      pushToken(out, word, word === 'true' || word === 'false' || word === 'null' ? 'lit' : undefined);
      i += word.length;
      continue;
    }
    pushToken(out, c);
    i++;
  }
  return out;
}

function highlightYaml(code: string): CodeToken[] {
  const lines = code.split('\n');
  const out: CodeToken[] = [];
  for (let li = 0; li < lines.length; li++) {
    if (li > 0) pushToken(out, '\n');
    const line = lines[li]!;
    if (!line) continue;
    let pos = 0;
    const lead = line.match(/^\s*/)?.[0].length ?? 0;
    pushToken(out, line.slice(0, lead));
    pos = lead;
    if (line[pos] === '#') {
      pushToken(out, line.slice(pos), 'com');
      continue;
    }
    // Optional list dash marker
    if (line.startsWith('- ', pos)) {
      pushToken(out, '- ');
      pos += 2;
    }
    // Key before first unquoted ':'
    const rest = line.slice(pos);
    const keyM = /^([A-Za-z0-9_.'" -]+)(:)(\s+|$)/.exec(rest);
    if (keyM && !rest.startsWith('"') && !rest.startsWith("'")) {
      pushToken(out, keyM[1]!, 'attr');
      pushToken(out, ':');
      pos += keyM[1]!.length + 1;
    }
    // Remainder of line: strings, comments, numbers/literals, plain
    while (pos < line.length) {
      const ch = line[pos]!;
      if (ch === '#') {
        pushToken(out, line.slice(pos), 'com');
        pos = line.length;
        break;
      }
      if (ch === '"' || ch === "'") {
        let j = pos + 1;
        while (j < line.length) {
          if (ch === "'" && line[j] === "'" && line[j + 1] === "'") j += 2;
          else if (ch === '"' && line[j] === '\\') j += 2;
          else if (line[j] === ch) { j++; break; }
          else j++;
        }
        pushToken(out, line.slice(pos, j), 'str');
        pos = j;
        continue;
      }
      const wordM = /^[A-Za-z0-9_.+-]+/.exec(line.slice(pos));
      if (wordM) {
        const w = wordM[0];
        if (/^(?:true|false|null|yes|no|on|off)$/i.test(w)) pushToken(out, w, 'lit');
        else if (/^[+-]?\d+(?:\.\d+)?$/.test(w)) pushToken(out, w, 'num');
        else pushToken(out, w);
        pos += w.length;
        continue;
      }
      pushToken(out, ch);
      pos++;
    }
  }
  return out;
}

function highlightMarkup(code: string): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code.startsWith('<!--', i)) {
      const end = code.indexOf('-->', i + 4);
      const stop = end === -1 ? code.length : end + 3;
      pushToken(out, code.slice(i, stop), 'com');
      i = stop;
      continue;
    }
    if (code[i] === '<' && /<[A-Za-z!/]/.test(code.slice(i, i + 3))) {
      let j = i + 1;
      const lt = j;
      pushToken(out, '<');
      // closing slash
      if (code[j] === '/') { pushToken(out, '/'); j++; }
      void lt;
      const tagM = /^[A-Za-z][A-Za-z0-9:_-]*/.exec(code.slice(j));
      if (tagM) {
        pushToken(out, tagM[0], 'tag');
        j += tagM[0].length;
      }
      while (j < code.length && code[j] !== '>') {
        if (/\s/.test(code[j]!)) {
          let k = j;
          while (k < code.length && /\s/.test(code[k]!)) k++;
          pushToken(out, code.slice(j, k));
          j = k;
          continue;
        }
        if (code[j] === '/' && code[j + 1] === '>') {
          pushToken(out, '/>');
          j += 2;
          break;
        }
        const attrM = /^[A-Za-z_:][A-Za-z0-9:._-]*/.exec(code.slice(j));
        if (attrM) {
          pushToken(out, attrM[0], 'attr');
          j += attrM[0].length;
          continue;
        }
        if (code[j] === '"' || code[j] === "'") {
          const q = code[j]!;
          let k = j + 1;
          while (k < code.length && code[k] !== q) k++;
          const stop = k < code.length ? k + 1 : code.length;
          pushToken(out, code.slice(j, stop), 'str');
          j = stop;
          continue;
        }
        pushToken(out, code[j]!);
        j++;
      }
      if (code[j] === '>') { pushToken(out, '>'); j++; }
      i = j;
      continue;
    }
    pushToken(out, code[i]!);
    i++;
  }
  return out;
}

function highlightWithSpec(code: string, spec: LangSpec): CodeToken[] {
  const out: CodeToken[] = [];
  const keywords = spec.caseInsensitiveKeywords ? spec.keywords : spec.keywords;
  const literals = spec.literals;
  let i = 0;

  while (i < code.length) {
    const c = code[i]!;

    if (spec.lineComment && code.startsWith(spec.lineComment, i)) {
      // For '#' in shell, only treat as comment at start of line or after whitespace
      if (spec.lineComment === '#' && i > 0 && !/\s/.test(code[i - 1]!)) {
        pushToken(out, '#');
        i++;
        continue;
      }
      let j = i + spec.lineComment.length;
      while (j < code.length && code[j] !== '\n') j++;
      pushToken(out, code.slice(i, j), 'com');
      i = j;
      continue;
    }

    if (spec.blockComment && code.startsWith(spec.blockComment[0], i)) {
      const closeIdx = code.indexOf(spec.blockComment[1], i + spec.blockComment[0].length);
      const stop = closeIdx === -1 ? code.length : closeIdx + spec.blockComment[1].length;
      pushToken(out, code.slice(i, stop), 'com');
      i = stop;
      continue;
    }

    if (spec.preprocessor && c === '#' && (i === 0 || code[i - 1] === '\n')) {
      let j = i;
      while (j < code.length && code[j] !== '\n') j++;
      pushToken(out, code.slice(i, j), 'meta');
      i = j;
      continue;
    }

    if (spec.tripleQuotes && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
      const q3 = code.slice(i, i + 3);
      const closeIdx = code.indexOf(q3, i + 3);
      const stop = closeIdx === -1 ? code.length : closeIdx + 3;
      pushToken(out, code.slice(i, stop), 'str');
      i = stop;
      continue;
    }

    if (c === '"' || c === "'" || (spec.templateLiteral && c === '`')) {
      const q = c;
      let j = i + 1;
      while (j < code.length) {
        if (q !== '`' && code[j] === '\\') { j += 2; continue; }
        if (q === '`' && code[j] === '\\') { j += 2; continue; }
        if (code[j] === q) { j++; break; }
        if (q !== '`' && code[j] === '\n') break;
        j++;
      }
      pushToken(out, code.slice(i, j), 'str');
      i = j;
      continue;
    }

    if (spec.variables && c === '$') {
      if (code[i + 1] === '{') {
        const close = code.indexOf('}', i + 2);
        const stop = close === -1 ? code.length : close + 1;
        pushToken(out, code.slice(i, stop), 'attr');
        i = stop;
        continue;
      }
      const vm = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\d+)/.exec(code.slice(i));
      if (vm) {
        pushToken(out, vm[0], 'attr');
        i += vm[0].length;
        continue;
      }
      pushToken(out, '$');
      i++;
      continue;
    }

    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(code[i + 1] ?? ''))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)(?:[a-zA-Z%_]+)?/.exec(code.slice(i));
      if (m) {
        pushToken(out, m[0], 'num');
        i += m[0].length;
        continue;
      }
    }

    if (c === '@') {
      const dm = /^@[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(i));
      if (dm) { pushToken(out, dm[0], 'fn'); i += dm[0].length; continue; }
    }

    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(i))!;
      const word = m[0];
      const cmpWord = spec.caseInsensitiveKeywords ? word.toLowerCase() : word;
      if (literals.has(cmpWord)) pushToken(out, word, 'lit');
      else if (keywords.has(cmpWord)) pushToken(out, word, 'kw');
      else if (spec.variables) pushToken(out, word);
      else {
        let k = i + word.length;
        while (k < code.length && code[k] === ' ') k++;
        pushToken(out, word, code[k] === '(' ? 'fn' : undefined);
      }
      i += word.length;
      continue;
    }

    pushToken(out, c);
    i++;
  }

  return out;
}

export function highlightCode(code: string, lang: string): CodeToken[] {
  if (!code) return [];
  const l = normalizeLang(lang);
  if (l === 'diff') return highlightDiff(code);
  if (l === 'json') return highlightJson(code);
  if (l === 'yaml') return highlightYaml(code);
  if (l === 'html') return highlightMarkup(code);
  if (l === 'css') {
    return highlightWithSpec(code, {
      keywords: set('important inherit initial unset none auto solid block flex grid absolute relative fixed inline'),
      literals: set('transparent currentColor'),
      blockComment: ['/*', '*/'],
    });
  }

  if (l === 'python') {
    return highlightWithSpec(code, {
      keywords: PY_KW, literals: PY_LIT, lineComment: '#', tripleQuotes: true,
    });
  }
  if (l === 'sh') {
    return highlightWithSpec(code, {
      keywords: SH_KW, literals: SH_LIT, lineComment: '#', variables: true,
    });
  }
  if (l === 'sql') {
    return highlightWithSpec(code, {
      keywords: SQL_KW, literals: SQL_LIT, lineComment: '--', blockComment: ['/*', '*/'], caseInsensitiveKeywords: true,
    });
  }
  if (l === 'go') {
    return highlightWithSpec(code, {
      keywords: GO_KW, literals: GO_LIT, lineComment: '//', blockComment: ['/*', '*/'], templateLiteral: true,
    });
  }
  if (l === 'rust') {
    return highlightWithSpec(code, {
      keywords: RS_KW, literals: RS_LIT, lineComment: '//', blockComment: ['/*', '*/'],
    });
  }
  if (l === 'java') {
    return highlightWithSpec(code, {
      keywords: JAVA_KW, literals: JAVA_LIT, lineComment: '//', blockComment: ['/*', '*/'],
    });
  }
  if (l === 'cpp') {
    return highlightWithSpec(code, {
      keywords: C_KW, literals: C_LIT, lineComment: '//', blockComment: ['/*', '*/'], preprocessor: true,
    });
  }
  if (l === 'ts') {
    return highlightWithSpec(code, {
      keywords: TS_KW, literals: TS_LIT, lineComment: '//', blockComment: ['/*', '*/'], templateLiteral: true,
    });
  }

  return [{ text: code }];
}
