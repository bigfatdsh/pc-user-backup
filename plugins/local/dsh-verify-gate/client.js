/**
 * Client half of the verify-gate bundle.
 *
 * One compact row in the composer dock while the current turn has at least
 * one verification result:
 *
 *   ● 验收通过 · 3 通过 · 0 失败 · 0 跳过 · 自动验收 · 19:42
 *
 * Clicking it expands the failed/skipped check names. The data comes from the
 * `verifyGate` session projection, which the Host fills from durable
 * `verify-gate/result` session events, so it survives reloads and shows the
 * same result to every open client on the Session.
 */
window.__ModuleLoader__.load({
  id: 'dsh-verify-gate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'verify-gate'
    const SLOT = 'conversation.composer.dock'
    const PROJECTION_KEY = 'verifyGate'

    const zh = {
      'verify.status.passed': '验收通过',
      'verify.status.failed': '验收失败',
      'verify.status.notRun': '验收未运行',
      'verify.summary': '{passed} 通过 · {failed} 失败 · {skipped} 跳过',
      'verify.source.gate': '自动验收',
      'verify.source.manual': '手动 /verify',
      'verify.attempt': '第 {attempt} 次',
      'verify.failed': '失败检查',
      'verify.skipped': '跳过检查',
      'verify.clean': '没有失败或跳过的检查',
      'verify.show': '查看验收详情',
      'verify.hide': '收起验收详情',
      'verify.passedOnly': '全部检查通过',
      'verify.notRun': '所有检查都被跳过，未能验证',
    }
    const en = {
      'verify.status.passed': 'Verification passed',
      'verify.status.failed': 'Verification failed',
      'verify.status.notRun': 'Verification did not run',
      'verify.summary': '{passed} passed · {failed} failed · {skipped} skipped',
      'verify.source.gate': 'automatic gate',
      'verify.source.manual': 'manual /verify',
      'verify.attempt': 'attempt {attempt}',
      'verify.failed': 'Failed checks',
      'verify.skipped': 'Skipped checks',
      'verify.clean': 'No failed or skipped checks',
      'verify.show': 'Show verification details',
      'verify.hide': 'Hide verification details',
      'verify.passedOnly': 'All checks passed',
      'verify.notRun': 'Every check was skipped; nothing was verified',
    }
    const FALLBACK = en

    function translate(t, key, vars) {
      let text
      if (typeof t === 'function') {
        try {
          const value = t(key, vars)
          if (typeof value === 'string' && value !== key) text = value
        } catch {
          // Fall through to the bundled dictionary.
        }
      }
      if (text === undefined) text = FALLBACK[key] ?? key
      if (vars) {
        for (const [name, value] of Object.entries(vars)) {
          text = text.split(`{${name}}`).join(String(value))
        }
      }
      return text
    }

    function formatTime(at) {
      try {
        return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    const styles = {
      wrapper: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: '4px',
        maxWidth: '100%',
        padding: '2px 2px 0',
        fontSize: '12px',
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        maxWidth: '100%',
        minWidth: 0,
        padding: '2px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
      },
      dot: (color) => ({
        display: 'inline-block',
        flex: '0 0 auto',
        width: '7px',
        height: '7px',
        borderRadius: '50%',
        background: color,
      }),
      title: {
        flex: '0 0 auto',
        fontWeight: 600,
      },
      meta: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-secondary)',
      },
      chevron: {
        flex: '0 0 auto',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '10px',
      },
      panel: {
        boxSizing: 'border-box',
        display: 'grid',
        gap: '4px',
        maxWidth: '100%',
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      detailRow: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: '4px 8px',
        alignItems: 'baseline',
        color: 'var(--dsw-alias-label-secondary)',
      },
      detailLabel: {
        flex: '0 0 auto',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      names: {
        minWidth: 0,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        overflowWrap: 'anywhere',
      },
      note: {
        margin: 0,
        color: 'var(--dsw-alias-label-secondary)',
      },
    }

    /**
     * @param props - session-scoped slot props; every callback is optional in
     * a degraded host.
     */
    function VerifyStatus({ useProjection, t }) {
      const [open, setOpen] = React.useState(false)
      let value = null
      if (typeof useProjection === 'function') {
        try {
          value = useProjection(PROJECTION_KEY)
        } catch {
          value = null
        }
      }
      if (value === null || typeof value !== 'object' || typeof value.status !== 'string') return null

      const status = value.status === 'failed'
        ? 'failed'
        : value.status === 'not-run' ? 'notRun' : 'passed'
      const passed = Number.isFinite(value.passed) ? value.passed : 0
      const failed = Array.isArray(value.failed) ? value.failed.map(String) : []
      const skipped = Array.isArray(value.skipped) ? value.skipped.map(String) : []
      const source = value.source === 'manual'
        ? translate(t, 'verify.source.manual')
        : translate(t, 'verify.source.gate')
      const attempt = typeof value.attempt === 'number'
        ? translate(t, 'verify.attempt', { attempt: value.attempt })
        : ''
      const time = typeof value.at === 'number' ? formatTime(value.at) : ''
      const meta = [
        translate(t, 'verify.summary', { passed, failed: failed.length, skipped: skipped.length }),
        source,
        attempt,
        time,
      ].filter(Boolean).join(' · ')
      const tone = status === 'failed'
        ? 'var(--dsw-alias-state-error-primary)'
        : status === 'notRun'
          ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-state-success-primary)'
      const label = status === 'failed'
        ? translate(t, 'verify.status.failed')
        : status === 'notRun'
          ? translate(t, 'verify.status.notRun')
          : translate(t, 'verify.status.passed')

      const rows = []
      if (failed.length > 0) {
        rows.push(h('div', { key: 'failed', style: styles.detailRow },
          h('span', { style: styles.detailLabel }, translate(t, 'verify.failed')),
          h('span', { style: styles.names }, failed.join(', ')),
        ))
      }
      if (skipped.length > 0) {
        rows.push(h('div', { key: 'skipped', style: styles.detailRow },
          h('span', { style: styles.detailLabel }, translate(t, 'verify.skipped')),
          h('span', { style: styles.names }, skipped.join(', ')),
        ))
      }
      if (rows.length === 0) {
        rows.push(h('p', { key: 'clean', style: styles.note },
          status === 'notRun'
            ? translate(t, 'verify.notRun')
            : translate(t, 'verify.clean'),
        ))
      }

      return h('div', { style: styles.wrapper },
        h('button', {
          type: 'button',
          style: styles.pill,
          'aria-expanded': open,
          title: translate(t, open ? 'verify.hide' : 'verify.show'),
          onClick: () => setOpen(previous => !previous),
        },
          h('span', { style: styles.dot(tone), 'aria-hidden': true }),
          h('span', { style: styles.title }, label),
          h('span', { style: styles.meta }, meta),
          h('span', { style: styles.chevron, 'aria-hidden': true }, open ? '▴' : '▾'),
        ),
        open ? h('div', { style: styles.panel, role: 'region' }, rows) : null,
      )
    }

    const inject = ['slots', 'locale']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'verify-gate: dictionaries')
      ctx.slots.inject(SLOT, () => ctx.slots.register(
        { name: SLOT, id: 'verify-gate-status', order: 20, locale: NS },
        VerifyStatus,
      ))
    }

    return { inject, apply }
  },
})
