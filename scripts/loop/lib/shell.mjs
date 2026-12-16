// Reads a shell command line into the simple commands it runs, close enough
// to how bash reads it for the guard to judge each one: quotes and escapes,
// ;, &, &&, ||, |, newlines, ( ), { }, $( ), backticks, <( ), redirections,
// heredocs and here-strings. A command inside a substitution is listed as a
// command of its own. Nothing is run.
//
// Each command is { words, redirects, heredoc, piped }:
//   words      [{ text, loose, dynamic, quoted }]. text is the word with its
//              quotes taken off; loose is the same with every expansion ($X,
//              ${X}, $( ), backticks) written as *, so a file name pattern can
//              be tested against it; dynamic is true when part of the word is
//              only known when the shell runs; quoted when any part was quoted.
//   redirects  [{ op, target }], target a word. &> is read as >.
//   heredoc    the text fed on stdin by << or <<<, or null.
//   piped      true when stdin comes from a pipe.
//
// The list also has .deep set when substitutions nest past MAX_DEPTH.

const MAX_DEPTH = 8

export function parseShell(source) {
  const out = []
  out.deep = false
  parseList({ s: String(source ?? ''), i: 0 }, null, out, 0)
  return out
}

const blank = (piped = false) => ({ words: [], redirects: [], heredoc: null, piped })

function parseList(p, close, out, depth) {
  if (depth > MAX_DEPTH) out.deep = true
  let cmd = blank()
  let word = null
  let redirect = null
  const heredocs = []

  const start = () => (word ??= { text: '', loose: '', dynamic: false, quoted: false })
  const add = (text, loose = text) => {
    start()
    word.text += text
    word.loose += loose
  }
  const endWord = () => {
    if (!word) return
    if (redirect) {
      if (redirect === '<<' || redirect === '<<-')
        heredocs.push({ cmd, delim: word.text, strip: redirect === '<<-' })
      else if (redirect === '<<<') cmd.heredoc = `${cmd.heredoc ?? ''}${word.text}\n`
      else cmd.redirects.push({ op: redirect, target: word })
      redirect = null
    } else cmd.words.push(word)
    word = null
  }
  const endCmd = (pipedNext = false) => {
    endWord()
    if (cmd.words.length || cmd.redirects.length || cmd.heredoc !== null || heredocs.some((h) => h.cmd === cmd))
      out.push(cmd)
    cmd = blank(pipedNext)
  }
  const readHeredocs = () => {
    for (const h of heredocs.splice(0)) {
      let body = ''
      while (p.i < p.s.length) {
        const nl = p.s.indexOf('\n', p.i)
        const line = p.s.slice(p.i, nl < 0 ? p.s.length : nl)
        p.i = nl < 0 ? p.s.length : nl + 1
        if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break
        body += `${line}\n`
      }
      h.cmd.heredoc = `${h.cmd.heredoc ?? ''}${body}`
    }
  }
  // A substitution inside a word: its commands are listed, the word itself
  // only knows that something goes here.
  const nested = (closeWith) => {
    parseList(p, closeWith, out, depth + 1)
    start()
    word.text += closeWith === '`' ? '`…`' : '$(…)'
    word.loose += '*'
    word.dynamic = true
  }
  const dollar = () => {
    const s = p.s
    const next = s[p.i + 1]
    if (next === '(' && s[p.i + 2] === '(') {
      p.i = skipBalanced(s, p.i + 1, '(', ')')
      add('$((…))', '*')
      word.dynamic = true
      return
    }
    if (next === '(') {
      p.i += 2
      nested(')')
      return
    }
    if (next === '{') {
      p.i = skipBalanced(s, p.i + 1, '{', '}')
      add('${…}', '*')
      word.dynamic = true
      return
    }
    if (next === "'") {
      const { text, end } = ansiC(s, p.i + 2)
      p.i = end
      add(text)
      word.quoted = true
      return
    }
    const name = /^([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(p.i + 1))
    if (name) {
      p.i += 1 + name[0].length
      add(`$${name[0]}`, '*')
      word.dynamic = true
      return
    }
    add('$')
    p.i++
  }

  while (p.i < p.s.length) {
    const s = p.s
    const c = s[p.i]
    if (close === '`' && c === '`') {
      p.i++
      endCmd()
      return
    }
    if (close === ')' && c === ')') {
      p.i++
      endCmd()
      return
    }
    if (c === '\\') {
      if (s[p.i + 1] === '\n') p.i += 2
      else {
        add(s[p.i + 1] ?? '')
        word.quoted = true
        p.i += 2
      }
      continue
    }
    if (c === "'") {
      const end = s.indexOf("'", p.i + 1)
      add(s.slice(p.i + 1, end < 0 ? s.length : end))
      word.quoted = true
      p.i = end < 0 ? s.length : end + 1
      continue
    }
    if (c === '"') {
      p.i++
      start()
      word.quoted = true
      while (p.i < s.length && s[p.i] !== '"') {
        const d = s[p.i]
        if (d === '\\') {
          const n = s[p.i + 1]
          if (n === '\n') {
            p.i += 2
            continue
          }
          add('$`"\\'.includes(n) ? n : `\\${n ?? ''}`)
          p.i += 2
        } else if (d === '$') dollar()
        else if (d === '`') {
          p.i++
          nested('`')
        } else {
          add(d)
          p.i++
        }
      }
      p.i++
      continue
    }
    if (c === '`') {
      p.i++
      nested('`')
      continue
    }
    if (c === '$') {
      dollar()
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      p.i++
      continue
    }
    if (c === '\n') {
      endCmd()
      p.i++
      readHeredocs()
      continue
    }
    if (c === '#' && !word) {
      while (p.i < s.length && s[p.i] !== '\n') p.i++
      continue
    }
    if (c === ';') {
      endCmd()
      p.i += s[p.i + 1] === ';' ? 2 : 1
      continue
    }
    if (c === '&' && s[p.i + 1] === '>') {
      endWord()
      p.i += s[p.i + 2] === '>' ? 3 : 2
      redirect = '>'
      continue
    }
    if (c === '&') {
      endCmd()
      p.i += s[p.i + 1] === '&' ? 2 : 1
      continue
    }
    if (c === '|') {
      const or = s[p.i + 1] === '|'
      endCmd(!or)
      p.i += or || s[p.i + 1] === '&' ? 2 : 1
      continue
    }
    if (c === '(') {
      endWord()
      p.i++
      parseList(p, ')', out, depth + 1)
      continue
    }
    if (c === ')') {
      endCmd()
      p.i++
      continue
    }
    if (c === '<' || c === '>') {
      if (s[p.i + 1] === '(') {
        p.i += 2
        nested(')')
        continue
      }
      // A file descriptor number in front of a redirection (2>, 1>&2).
      if (word && /^\d+$/.test(word.text) && !word.quoted) word = null
      else endWord()
      const op = /^(<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)/.exec(s.slice(p.i))[0]
      p.i += op.length
      if (op === '>&' || op === '<&') {
        const fd = /^\s*(\d+|-)(?=[\s;&|)<>]|$)/.exec(s.slice(p.i))
        if (fd) {
          p.i += fd[0].length
          continue
        }
      }
      redirect = op === '>|' || op === '>&' ? '>' : op === '<&' ? '<' : op
      continue
    }
    add(c)
    p.i++
  }
  endCmd()
}

function skipBalanced(s, i, open, shut) {
  let level = 0
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === open) level++
    else if (s[i] === shut && --level === 0) return i + 1
  }
  return s.length
}

// $'…' quoting, with the escapes that matter for spelling a word.
function ansiC(s, i) {
  let text = ''
  while (i < s.length && s[i] !== "'") {
    if (s[i] !== '\\') {
      text += s[i++]
      continue
    }
    const n = s[i + 1]
    const simple = { n: '\n', t: '\t', r: '\r', e: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
    let m
    if (n in simple) {
      text += simple[n]
      i += 2
    } else if ((m = /^x([0-9a-fA-F]{1,2})/.exec(s.slice(i + 1)))) {
      text += String.fromCharCode(parseInt(m[1], 16))
      i += 1 + m[0].length
    } else if ((m = /^u([0-9a-fA-F]{1,4})/.exec(s.slice(i + 1))) || (m = /^U([0-9a-fA-F]{1,8})/.exec(s.slice(i + 1)))) {
      text += String.fromCodePoint(parseInt(m[1], 16))
      i += 1 + m[0].length
    } else if ((m = /^0?([0-7]{1,3})/.exec(s.slice(i + 1)))) {
      text += String.fromCharCode(parseInt(m[1], 8))
      i += 1 + m[0].length
    } else {
      text += `\\${n ?? ''}`
      i += 2
    }
  }
  return { text, end: i + 1 }
}

// String literals in a piece of program code (JavaScript, Python, Ruby, Perl),
// with the plain escapes decoded. Literals that sit in one argument list
// ('git', ['push', 'origin']) come back joined as one group as well, so a
// command spelled as an array is read as the command it runs.
export function codeLiterals(code) {
  const found = []
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g
  let m
  while ((m = re.exec(code))) {
    const raw = m[1] ?? m[2] ?? m[3]
    const text = raw
      .replace(/\$\{[^}]*\}/g, '*')
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\(.)/g, '$1')
    found.push({ text, start: m.index, end: m.index + m[0].length })
  }
  const groups = []
  let group = []
  for (const [k, lit] of found.entries()) {
    if (k && /^[\s,[\]()]*$/.test(code.slice(found[k - 1].end, lit.start))) group.push(lit.text)
    else {
      if (group.length > 1) groups.push(group.join(' '))
      group = [lit.text]
    }
  }
  if (group.length > 1) groups.push(group.join(' '))
  return { literals: found.map((l) => l.text), groups }
}
