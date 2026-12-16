import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isReadOnlyBash, shellCallMayModify } from '../lib/classify.js'

test('read-only bash commands are recognized', () => {
  const safe = [
    'ls -la',
    'cat package.json',
    'git status',
    'git diff --stat HEAD~1',
    'git log --oneline -5',
    'git show HEAD:README.md',
    'echo hello',
    'echo hello > /dev/null',
    'cat a | grep b | wc -l',
    'ls && pwd',
    'cd src && ls',
    'FOO=1 BAR=2 ls',
    'rg "foo" src',
    'grep -rn "x" . 2>/dev/null',
    'test -f README.md',
    '[ -f README.md ]',
    'printf "a > b\\n"',
    'cat "file with space.txt"',
    'ls 2>&1',
    'ls >/dev/null 2>&1',
    'cat a || true',
    'FOO=1',
    'sleep 1',
    'ls # comment',
    'echo "rm -rf /"',
    "echo '$(rm -rf /)'",
    'cat a < input.txt',
    'git status; pwd',
  ]
  for (const command of safe) {
    assert.equal(isReadOnlyBash(command), true, command)
  }
})

test('mutating or uncertain bash commands are not treated as read-only', () => {
  const unsafe = [
    'rm -rf build',
    'echo hi > out.txt',
    'cat a >> b.log',
    'git commit -am x',
    'git status && npm test',
    'sed -i "s/a/b/" f',
    'find . -delete',
    'cat $(echo file)',
    'cat `ls`',
    'echo hi | tee out.txt',
    'python3 -c "open(\'x\',\'w\')"',
    'node script.js',
    'npm install',
    'pip install x',
    'ls; touch x',
    'sudo ls',
    'curl -o out url',
    'git diff --output=patch.diff',
    'git diff --ext-diff',
    'git -C repo status',
    'cat <<EOF',
    "cat <<< 'x'",
    'diff <(ls) <(pwd)',
    'xargs rm',
    'cp a b',
    'mv a b',
    'mkdir -p x',
    'echo hi >/tmp/out.txt',
    'ls &> out',
    'date -s "2020-01-01"',
    'cat file 2>err.log',
    'echo "unclosed',
    'echo "$(date)"',
    "bash -c 'ls'",
    'make check',
    '/bin/ls',
    'command -v node',
    'env ls',
  ]
  for (const command of unsafe) {
    assert.equal(isReadOnlyBash(command), false, command)
  }
})

test('empty or malformed input is handled conservatively', () => {
  assert.equal(isReadOnlyBash(''), true)
  assert.equal(isReadOnlyBash('   '), true)
  assert.equal(isReadOnlyBash(undefined), false)
  assert.equal(isReadOnlyBash(42), false)
})

test('shell tool mutation classification', () => {
  assert.equal(shellCallMayModify('bash', { command: 'git status' }), false)
  assert.equal(shellCallMayModify('bash', { command: 'npm test' }), true)
  assert.equal(shellCallMayModify('pwsh', { command: 'Get-ChildItem' }), true)
  assert.equal(shellCallMayModify('terminal_send', {}), true)
  assert.equal(shellCallMayModify('read', { file: 'a' }), false)
})
