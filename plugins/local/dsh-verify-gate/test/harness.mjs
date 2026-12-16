/**
 * Minimal fake Cordis context and shell for unit tests. No dependencies.
 */

export function createFakeCtx(services = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    services,
    listeners,
    warnings: [],
    effect(fn) {
      const disposer = fn()
      effects.push(disposer)
      return disposer
    },
    get(name) {
      return services[name]
    },
    inject(deps, callback) {
      if (deps.every(name => services[name] !== undefined)) callback(ctx)
      else (ctx.pendingInject ||= []).push({ deps, callback })
      return { dispose() {} }
    },
    logger: {
      debug() {},
      info() {},
      warn(message) { ctx.warnings.push(String(message)) },
      error(message) { ctx.warnings.push(String(message)) },
    },
    on(name, fn, options) {
      const entry = { fn, prepend: Boolean(options?.prepend) }
      const list = listeners.get(name) ?? []
      if (entry.prepend) list.unshift(entry)
      else list.push(entry)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
      }
    },
    async fireSerial(name, ...args) {
      for (const entry of [...(listeners.get(name) ?? [])]) {
        await entry.fn(...args)
      }
    },
    async fireWaterfall(name, ...args) {
      const inner = args.pop()
      const list = [...(listeners.get(name) ?? [])]
      let index = 0
      const dispatch = async () => {
        const entry = list[index++]
        if (entry === undefined) return inner()
        return entry.fn(...args, dispatch)
      }
      return dispatch()
    },
    disposeEffects() {
      for (const disposer of effects.splice(0)) {
        if (typeof disposer === 'function') disposer()
      }
    },
  }
  return ctx
}

export function createFakeShell(responder) {
  const calls = []
  const shell = {
    calls,
    commands() {
      return calls.filter(call => call.phase === 'resolve').map(call => call.request.command)
    },
    resolve(request) {
      calls.push({ phase: 'resolve', request })
      return { ...request, resolved: true }
    },
    async execute(spec) {
      calls.push({ phase: 'execute', spec })
      const value = typeof responder === 'function' ? responder(spec) : responder
      return { result: async () => value }
    },
  }
  return shell
}

export function runResult({ exitCode = 0, stdout = '', stderr = '', timedOut = false, aborted = false } = {}) {
  return {
    exitCode,
    signal: null,
    timedOut,
    aborted,
    timeoutMs: 1000,
    stdout: { text: stdout, truncated: false },
    stderr: { text: stderr, truncated: false },
  }
}

export function createAgent({ id = 'session-1', cwd = '/workspace/project', delegationDepth = 0 } = {}) {
  const steered = []
  const events = []
  const session = {
    id,
    header: { cwd, delegationDepth },
    events,
    append(type, data) {
      const event = { type, data }
      events.push(event)
      return [event]
    },
  }
  const agent = {
    id,
    session,
    steered,
    steer(message) {
      steered.push(message)
    },
    whenIdle() {
      return Promise.resolve()
    },
  }
  return { agent, session, steered }
}

export function editExec(agent, name = 'edit') {
  return { name, arguments: {}, agent, callId: 'call-1', signal: new AbortController().signal }
}

export function abortSignal() {
  return new AbortController().signal
}
