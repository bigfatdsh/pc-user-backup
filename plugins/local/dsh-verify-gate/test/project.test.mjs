import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { detectChecks, findProjectConfig, resolveCheckPlan } from '../lib/project.js'
import { resolveConfig } from '../lib/schema.js'

function tempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'verify-gate-test-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function withEmptyPath(fn) {
  const previous = process.env.PATH
  const empty = mkdtempSync(path.join(tmpdir(), 'verify-gate-path-'))
  process.env.PATH = empty
  try {
    return fn()
  } finally {
    process.env.PATH = previous
    rmSync(empty, { recursive: true, force: true })
  }
}

test('detects package.json scripts in preference order and skips npm placeholders', () => {
  withEmptyPath(() => tempDir(dir => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: {
        test: 'echo "Error: no test specified" && exit 1',
        typecheck: 'tsc --noEmit',
        lint: 'eslint .',
      },
    }))
    const checks = detectChecks(dir, undefined)
    assert.deepEqual(checks, [{ name: 'npm typecheck', command: 'npm run typecheck' }])
  }))
})

test('prefers test when it is real', () => {
  withEmptyPath(() => tempDir(dir => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: { test: 'node --test', typecheck: 'tsc --noEmit' },
    }))
    const checks = detectChecks(dir, undefined)
    assert.deepEqual(checks, [{ name: 'npm test', command: 'npm run test' }])
  }))
})

test('uses bundled pnpm fallback when no manager is on PATH', () => {
  withEmptyPath(() => tempDir(dir => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
    const runtime = {
      nodeExe: '/Applications/App/Contents/Resources/node',
      nodeDir: '/Applications/App/Contents/Resources/node/bin',
      pnpmEntry: '/Applications/App/Contents/Resources/pnpm.mjs',
    }
    const checks = detectChecks(dir, runtime)
    assert.equal(checks.length, 1)
    assert.match(checks[0].command, /pnpm\.mjs/) 
    assert.match(checks[0].command, /run test$/)
  }))
})

test('detects python, rust and go markers', () => {
  withEmptyPath(() => tempDir(dir => {
    writeFileSync(path.join(dir, 'pyproject.toml'), '[tool.pytest.ini_options]\n')
    writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\n')
    writeFileSync(path.join(dir, 'go.mod'), 'module example.com/x\n')
    const checks = detectChecks(dir, undefined)
    assert.deepEqual(checks.map(c => c.command), [
      'python3 -m pytest -q',
      'cargo check --all-targets',
      'go test ./...',
    ])
  }))
})

test('project config is found upward and validated', () => {
  tempDir(root => {
    const nested = path.join(root, 'packages', 'app')
    mkdirSync(nested, { recursive: true })
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({
      checks: [{ name: 'root check', command: 'echo ok' }],
      maxAttempts: 3,
    }))
    const found = findProjectConfig(nested, '.dsh-verify.json')
    assert.equal(found.dir, root)
    assert.equal(found.config.maxAttempts, 3)
    assert.equal(found.config.checks[0].name, 'root check')
  })
})

test('malformed project config is ignored with a warning', () => {
  tempDir(root => {
    writeFileSync(path.join(root, '.dsh-verify.json'), '{ not json')
    const warnings = []
    const found = findProjectConfig(root, '.dsh-verify.json', message => warnings.push(message))
    assert.equal(found, undefined)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /invalid JSON/)
  })
})

test('invalid project config fields are ignored with a warning', () => {
  tempDir(root => {
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({ maxAttempts: 99 }))
    const warnings = []
    const found = findProjectConfig(root, '.dsh-verify.json', message => warnings.push(message))
    assert.equal(found, undefined)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /maxAttempts/)
  })
})

test('plan precedence: row checks beat project checks; project beats detection', () => {
  withEmptyPath(() => tempDir(root => {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({
      checks: [{ name: 'project', command: 'echo project' }],
    }))
    const rowConfig = resolveConfig({ checks: [{ name: 'row', command: 'echo row' }] })
    const rowPlan = resolveCheckPlan(rowConfig, root)
    assert.equal(rowPlan.source, 'config')
    assert.deepEqual(rowPlan.checks.map(c => c.name), ['row'])
    assert.equal(rowPlan.checks[0].workdir, root)

    const projectConfig = resolveConfig({})
    const projectPlan = resolveCheckPlan(projectConfig, root)
    assert.equal(projectPlan.source, 'project')
    assert.deepEqual(projectPlan.checks.map(c => c.name), ['project'])
  }))
})

test('project enabled:false disables the workspace', () => {
  tempDir(root => {
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({ enabled: false, checks: [{ name: 'x', command: 'ls' }] }))
    const plan = resolveCheckPlan(resolveConfig({ checks: [{ name: 'row', command: 'ls' }] }), root)
    assert.equal(plan.source, 'project-disabled')
    assert.deepEqual(plan.checks, [])
  })
})

test('project maxAttempts and timeout override row defaults', () => {
  tempDir(root => {
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({
      maxAttempts: 5,
      timeoutMs: 90000,
      maxOutputChars: 1234,
      checks: [{ name: 'x', command: 'ls', cwd: 'sub' }],
    }))
    const plan = resolveCheckPlan(resolveConfig({ checks: [] }), root)
    assert.equal(plan.maxAttempts, 5)
    assert.equal(plan.timeoutMs, 90000)
    assert.equal(plan.maxOutputChars, 1234)
    assert.equal(plan.checks[0].workdir, path.join(root, 'sub'))
  })
})

test('project-file checks resolve cwd relative to the config directory', () => {
  tempDir(root => {
    const nested = path.join(root, 'nested')
    mkdirSync(nested)
    writeFileSync(path.join(root, '.dsh-verify.json'), JSON.stringify({
      checks: [{ name: 'x', command: 'ls', cwd: 'src' }],
    }))
    const plan = resolveCheckPlan(resolveConfig({}), nested)
    assert.equal(plan.checks[0].workdir, path.join(root, 'src'))
  })
})

test('detection runs when no explicit checks exist', () => {
  withEmptyPath(() => tempDir(root => {
    writeFileSync(path.join(root, 'go.mod'), 'module example.com/x\n')
    const plan = resolveCheckPlan(resolveConfig({}), root)
    assert.equal(plan.source, 'detected')
    assert.deepEqual(plan.checks.map(c => c.command), ['go test ./...'])
  }))
})

test('autoDetect false and no explicit checks yields no checks', () => {
  tempDir(root => {
    writeFileSync(path.join(root, 'go.mod'), 'module example.com/x\n')
    const plan = resolveCheckPlan(resolveConfig({ autoDetect: false }), root)
    assert.equal(plan.source, 'none')
    assert.deepEqual(plan.checks, [])
  })
})
