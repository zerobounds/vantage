import { describe, expect, it } from 'vitest'
import { plainFileRead } from '@deepseek-ai/dsh-agent-pacing/src/bash-reads.ts'

/**
 * The detector decides whether a bash command is only reading one file. A false
 * positive refuses legitimate work, so the negative cases below carry as much
 * weight as the positive ones.
 */
describe('plain single-file reads are recognised', () => {
  it.each([
    ['cat src/index.ts', 'src/index.ts'],
    ['cat -n src/index.ts', 'src/index.ts'],
    ['  cat   -n   src/index.ts  ', 'src/index.ts'],
    ['head drivers/net/core.c', 'drivers/net/core.c'],
    ['head -n 50 drivers/net/core.c', 'drivers/net/core.c'],
    ['head -50 drivers/net/core.c', 'drivers/net/core.c'],
    ['tail -n 20 notes.md', 'notes.md'],
    ['nl -ba Makefile', 'Makefile'],
    ['sed -n 40,80p src/agent.ts', 'src/agent.ts'],
    ['sed -n \'40,80p\' src/agent.ts', 'src/agent.ts'],
    ['sed -n 12p src/agent.ts', 'src/agent.ts'],
    ['cat "a file.txt"', 'a file.txt'],
    ['cat -- -weird-name', '-weird-name'],
  ])('%s', (command, expected) => {
    expect(plainFileRead(command)).toBe(expected)
  })

  // The exact mechanism the audit named: a reader piped into a range selector,
  // both naming or inheriting one file.
  it('catches cat -n piped into a sed range, the form that produced the megabytes', () => {
    expect(plainFileRead('cat -n packages/core/agent-loop/src/agent.ts | sed -n 400,600p'))
      .toBe('packages/core/agent-loop/src/agent.ts')
  })

  it('catches a reader piped into head', () => {
    expect(plainFileRead('cat big.log | head -n 100')).toBe('big.log')
  })
})

describe('anything that is not a plain single-file read is left to bash', () => {
  it.each([
    // Filtering and aggregation: work the read tool cannot do.
    'cat access.log | grep ERROR',
    'cat access.log | wc -l',
    'cat data.json | jq .items',
    'head -n 5 a.csv | awk \'{print $2}\'',
    // sed as a transformation rather than a selection.
    'sed -n /needle/p file.txt',
    // A `$` end-of-file range: legitimate, but `$` has to disqualify outright
    // so that `cat $HOME/x` is never read as a literal path.
    'sed -n \'900,$p\' long.log',
    'sed s/a/b/ file.txt',
    'sed -i s/a/b/ file.txt',
    // Streaming.
    'tail -f server.log',
    'tail --follow server.log',
    // Not a reader at all.
    'ls -la',
    'git log --oneline',
    'rg needle src',
    // Shell structure: chains, redirection, substitution, globs, subshells.
    'cat a.txt && cat b.txt',
    'cat a.txt; cat b.txt',
    'cat a.txt > b.txt',
    'cat a.txt 2>/dev/null',
    'cat $(ls)',
    'cat `ls`',
    'cat *.ts',
    'cat src/?.ts',
    'cat file[12].txt',
    'cat {a,b}.txt',
    'cat a.txt &',
    // Several files: one read call cannot reproduce a concatenation.
    'cat a.txt b.txt',
    'cat -n a.txt | sed -n 1,5p b.txt',
    // No file operand: reading stdin, or nothing.
    'cat',
    'cat -n',
    'head -n 5',
    '',
    '   ',
    // Escapes and unbalanced quoting are not the flat case the guard claims.
    'cat a\\ file.txt',
    'cat "unterminated',
    'cat a.txt |',
    '| cat a.txt',
  ])('%s', (command) => {
    expect(plainFileRead(command)).toBeUndefined()
  })
})
