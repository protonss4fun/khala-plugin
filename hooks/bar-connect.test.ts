import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { BAR_PARTS } from './bar-format'
import { answers, BAND, bandOf, drawn, engine, lastStatus, SHORT_CACHE, shown, start, STATE, step, TERMINAL } from './bar-test-kit'

/*
 * The bar module through the engine, talking to Khala: Connect (the device flow from the bar)
 * and the portal preferences it reads (`GET /me` for style and parts, `GET /ranking`).
 */

describe('Connect: the login without leaving the terminal', () => {
  /**
   * A fake backend for the device flow; returns what the module did. `saver` is the exit code
   * of `node machine-credentials.js`: 0 writes the machine credential; 1 fails.
   */
  function deviceFlow(on: On, outcome: 'approved' | 'denied' | 'pending', saver = 0, projectEnv = { text: 'OTHER=1\n' }, link = 'http://localhost:5010/device?code=ABCD-EFGH', machine: { text: string | null } = { text: null }, node = { runs: true }) {
    const seen = {
      fetched: [] as string[],
      opened: [] as string[],
      saved: [] as { argv: string; stdin: string }[],
      written: [] as { path: string; text: string }[],
      toasts: [] as string[],
      nodeChecks: 0,
    }
    let polls = 0
    on('http.fetch', (_$, e) => {
      seen.fetched.push(e.url)
      if (e.url.endsWith('/device/code')) {
        return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ data: { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: link, expiresIn: 600, interval: 5 } }) } } as never
      }
      polls++
      const status = polls < 2 ? 'pending' : outcome
      const body = status === 'approved' ? { status, apiKey: 'p4f_live_newkey123', userEmail: 'm@x.dev', tenantName: 'Acme Org' } : { status }
      return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify(body) } } as never
    })
    on('process.run', (_$, e) => {
      if (e.argv[0] === 'node' && e.argv[1] === '--version') {
        seen.nodeChecks++
        return { value: { exitCode: node.runs ? 0 : 1, stdout: node.runs ? 'v20.0.0\n' : '', stderr: '' } } as never
      }
      if (e.argv[0] === 'node') {
        seen.saved.push({ argv: e.argv.join(' '), stdin: String(e.init?.stdin ?? '') })
        return { value: { exitCode: saver, stdout: '', stderr: saver ? 'failed' : '' } } as never
      }
      seen.opened.push(e.argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/proj/.env') return { value: projectEnv.text } as never
      if (path === '/home/dev/.khala/credentials' && machine.text !== null) return { value: machine.text } as never
      throw new Error('ENOENT')
    })
    on('fs.write', (_$, e) => {
      const w = e as { path?: string; text?: string; content?: string; data?: string }
      seen.written.push({ path: String(w.path), text: String(w.text ?? w.content ?? w.data ?? '') })
      return { value: undefined } as never
    })
    on('ui.toast', (_$, e) => {
      seen.toasts.push(String((e as { text?: string }).text ?? e))
      return { value: undefined } as never
    })
    return seen
  }

  test('no credential: the bar offers Connect; one press opens the browser on the code and saves the key once approved', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved')
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    expect(await drawn(bar)).toContain('khala · not connected')

    // Act
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    const waiting = await $.ui.mount(BAND)
    const waitingTree = await drawn(waiting)
    await waiting.unmount()
    await clock.advance(12_000)

    // Assert
    expect(seen.fetched[0]).toBe('https://console.khala.p4f.app/api/device/code')
    expect(seen.opened[0]).toBe('open http://localhost:5010/device?code=ABCD-EFGH')
    expect(waitingTree).toContain('authorize code ABCD-EFGH')
    // The key goes to the MACHINE credential, through the writer's stdin: never in argv, never in
    // the project .env.
    expect(seen.saved).toHaveLength(1)
    const saved = seen.saved[0]!
    expect(saved.argv).toMatch(/^node .*\/hooks\/machine-credentials\.js$/)
    expect(saved.argv).not.toContain('newkey123')
    expect(JSON.parse(saved.stdin)).toEqual({ apiKey: 'p4f_live_newkey123', url: 'https://console.khala.p4f.app/api' })
    expect(seen.written).toEqual([])
    expect(seen.toasts.join(' ')).toContain('Khala connected')
    expect(seen.toasts.join(' ')).toContain('every project on this machine')
    expect(seen.toasts.join(' ')).not.toContain('newkey123')
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).not.toContain('not connected')
    await after.unmount()
  })

  for (const [systemRoot, rundll32] of [
    ['D:\\WINNT', 'D:\\WINNT\\System32\\rundll32.exe'],
    ['', 'C:\\Windows\\System32\\rundll32.exe'],
    ['..\\proj', 'C:\\Windows\\System32\\rundll32.exe'],
  ] as const) {
    test(`on Windows (SystemRoot "${systemRoot}") Connect opens the browser through ${rundll32}, never a bare name`, async ($, on) => {
      // Arrange
      engine(on, 30, [], { OS: 'Windows_NT', SystemRoot: systemRoot })
      const seen = deviceFlow(on, 'pending')
      mock.clock(on)
      await start($)
      const bar = await $.ui.mount(BAND)

      // Act
      await bar.press({ key: 'khala-connect' })
      await bar.unmount()

      // Assert
      expect(seen.opened).toEqual([`${rundll32} url.dll,FileProtocolHandler http://localhost:5010/device?code=ABCD-EFGH`])
    })
  }

  test('a raw ${KHALA_URL} placeholder in the environment is not a server: Connect signs in on the default', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_URL: '${KHALA_URL}' })
    const seen = deviceFlow(on, 'approved')
    mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)

    // Act
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    // Assert
    expect(seen.fetched[0]).toBe('https://console.khala.p4f.app/api/device/code')
  })

  test('in pt-BR the toasts and the waiting row speak Portuguese', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_LANG: 'pt-BR' })
    const seen = deviceFlow(on, 'approved')
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)

    // Act
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    const waiting = await $.ui.mount(BAND)
    const waitingTree = await drawn(waiting)
    await waiting.unmount()
    await clock.advance(12_000)

    // Assert
    expect(waitingTree).toContain('autorize o código ABCD-EFGH no navegador')
    expect(seen.toasts.join(' ')).toContain('confira o código ABCD-EFGH no navegador')
    expect(seen.toasts.join(' ')).toContain('Khala conectado')
    expect(seen.toasts.join(' ')).toContain('todo projeto desta máquina')
  })

  test('a device-code request that never answers fails after the cap instead of waiting forever', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    on('http.fetch', () => new Promise(() => undefined) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'v20.0.0\n', stderr: '' } }) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    on('ui.toast', () => ({ value: undefined }) as never)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)

    // Act
    const pressing = bar.press({ key: 'khala-connect' })
    await clock.advance(6_000)
    await pressing
    await bar.unmount()

    // Assert
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).toContain('khala · not connected: Khala did not answer at https://console.khala.p4f.app/api')
    await after.unmount()
  })

  test('a link that is not http(s) is never handed to the opener', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved', 0, { text: '' }, 'file:///etc/passwd')
    mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)

    // Act
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    // Assert
    expect(seen.opened).toEqual([])
  })

  test('if the machine writer cannot run, the login fails with a warning and the key goes nowhere', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'approved', 1)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    // Act
    await clock.advance(12_000)

    // Assert: nothing in the project .env (it may not be in .gitignore), no "connected".
    expect(seen.written).toEqual([])
    expect(seen.toasts.join(' ')).not.toContain('Khala connected')
    expect(seen.saved).toHaveLength(1) // one code polled and saved, once
    const after = await $.ui.mount(BAND)
    const text = await drawn(after)
    expect(text).toContain('could not write ~/.khala/credentials')
    expect(text).not.toContain('newkey123')
    await after.unmount()
  })

  test('a project .env holding another key: the toast says that key wins in this project', async ($, on) => {
    // Arrange: with the opt-in, the project .env gains a key while the login waits
    engine(on, 30, [], { KHALA_PROJECT_ENV: '1' })
    const projectEnv = { text: 'OTHER=1\n' }
    const seen = deviceFlow(on, 'approved', 0, projectEnv)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    projectEnv.text = 'KHALA_API_KEY=p4f_live_old\n'

    // Act
    await clock.advance(12_000)

    // Assert
    expect(seen.saved).toHaveLength(1)
    expect(seen.toasts.join(' ')).toContain('wins here')
    expect(seen.toasts.join(' ')).not.toContain('p4f_live_old')
  })

  test('a key saved on the machine connects every session: no Connect, and the health check uses its URL', async ($, on) => {
    // Arrange: no key in the environment or the project; only the machine credential
    engine(on, 30, [], { HOME: '/home/dev' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/other' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials') return { value: 'KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://khala.local:5001\n' } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).not.toContain('not connected')
    expect(await bar.find({ key: 'khala-connect' })).toBeUndefined()
    expect(fetched).toContain('http://khala.local:5001/health/ready')
    await bar.unmount()
  })

  test('on Windows the machine credential is under USERPROFILE, like the scripts, even when HOME points elsewhere', async ($, on) => {
    // Arrange: Git for Windows (or the person) set HOME to another folder; Node's os.homedir() uses USERPROFILE
    engine(on, 30, [], { OS: 'Windows_NT', HOME: 'H:\\', USERPROFILE: 'C:\\Users\\ana' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/other' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      // The engine under test runs on POSIX, where a Windows path is relative: it lands under the plugin root.
      if (path.endsWith('C:\\Users\\ana/.khala/credentials')) return { value: 'KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://khala.local:5001\n' } as never
      throw new Error('ENOENT')
    })
    on('http.fetch', () => ({ value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } }) as never)

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).not.toContain('not connected')
    await bar.unmount()
  })

  test('outside Windows HOME wins over USERPROFILE, like os.homedir() there', async ($, on) => {
    // Arrange
    engine(on, 30, [], { HOME: '/home/dev', USERPROFILE: '/elsewhere' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/other' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials') return { value: 'KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://khala.local:5001\n' } as never
      throw new Error('ENOENT')
    })
    on('http.fetch', () => ({ value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } }) as never)

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)

    // Assert
    expect(await drawn(bar)).not.toContain('not connected')
    await bar.unmount()
  })

  test('without Node, Connect stops before asking for a code: no key is born on the server that could not be saved', async ($, on) => {
    // Arrange
    engine(on, 30, [], { HOME: '/home/dev' })
    const seen = deviceFlow(on, 'approved', 0, { text: 'OTHER=1\n' }, 'http://localhost:5010/device?code=ABCD-EFGH', { text: null }, { runs: false })
    mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)

    // Act
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    const after = await $.ui.mount(BAND)

    // Assert
    expect(seen.nodeChecks).toBe(1)
    expect(seen.fetched.filter((u) => u.endsWith('/device/code'))).toEqual([])
    expect(seen.opened).toEqual([])
    expect(await drawn(after)).toContain('Node did not run')
    await after.unmount()
  })

  /** A bar with no key at start; the machine credential's text can change while the session runs. */
  async function barWithMachineFile($: Engine, on: On, machine: { text: string | null }) {
    engine(on, 30, [], { HOME: '/home/dev' })
    const clock = mock.clock(on)
    on('session.root', () => ({ value: '/work/other' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials' && machine.text !== null) return { value: machine.text } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })
    await start($)
    return { clock, fetched }
  }

  test('a login done in another session connects this one on the next tick, without pressing Connect', async ($, on) => {
    // Arrange: the session opens before any login on the machine
    const machine = { text: null as string | null }
    const { clock, fetched } = await barWithMachineFile($, on, machine)
    const before = await $.ui.mount(BAND)
    expect(await drawn(before)).toContain('not connected')
    await before.unmount()

    // Act: another session runs /khala:login, then the clock ticks
    machine.text = 'KHALA_API_KEY=p4f_live_machine\nKHALA_URL=http://khala.local:5001\n'
    await clock.advance(16_000)

    // Assert
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).not.toContain('not connected')
    expect(await after.find({ key: 'khala-connect' })).toBeUndefined()
    expect(fetched).toContain('http://khala.local:5001/health/ready')
    await after.unmount()
  })

  test('one tick without the machine credential is not a logout: the bar stays connected', async ($, on) => {
    // Arrange: the session opens with a login on the machine
    const machine = { text: 'KHALA_API_KEY=p4f_live_machine\n' as string | null }
    const { clock } = await barWithMachineFile($, on, machine)

    // Act: one tick cannot read the file
    machine.text = null
    await clock.advance(16_000)

    // Assert: no Connect flash on that tick
    const during = await $.ui.mount(BAND)
    expect(await drawn(during)).not.toContain('not connected')
    expect(await during.find({ key: 'khala-connect' })).toBeUndefined()
    await during.unmount()
  })

  test('two missed ticks hours apart are not a logout: a good read in between resets the count', async ($, on) => {
    // Arrange: the session opens with a login on the machine
    const key = 'KHALA_API_KEY=p4f_live_machine\n'
    const machine = { text: key as string | null }
    const { clock } = await barWithMachineFile($, on, machine)

    // Act: miss, read, miss, one tick each
    machine.text = null
    await clock.advance(16_000)
    machine.text = key
    await clock.advance(15_000)
    machine.text = null
    await clock.advance(15_000)

    // Assert
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).not.toContain('not connected')
    await after.unmount()
  })

  test('an approval that answers after Cancel is dropped: nothing is saved and Connect stays', async ($, on) => {
    // Arrange: the first /device/token call hangs until the test answers it
    engine(on, 30, [], {})
    let answer: (value: unknown) => void = () => undefined
    let tokenCalls = 0
    const saved: string[] = []
    on('http.fetch', (_$, e) => {
      if (e.url.endsWith('/device/code')) {
        return { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ data: { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: 'http://localhost:5010/device?code=ABCD-EFGH', expiresIn: 600, interval: 5 } }) } } as never
      }
      if (e.url.endsWith('/device/token')) tokenCalls++
      return new Promise(resolve => {
        answer = resolve
      }) as never
    })
    on('process.run', (_$, e) => {
      if (e.argv[0] === 'node' && e.argv[1] !== '--version') saved.push(e.argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    await clock.advance(6_000)
    expect(tokenCalls).toBe(1)
    const waiting = await $.ui.mount(BAND)
    await waiting.press({ key: 'khala-login-cancel' })
    await waiting.unmount()

    // Act: the browser approval arrives for the cancelled login
    answer({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ status: 'approved', apiKey: 'p4f_live_late', userEmail: 'm@x.dev', tenantName: 'Acme' }) } })
    await clock.advance(2_000)

    // Assert
    expect(saved).toEqual([])
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).toContain('not connected')
    expect(await after.find({ key: 'khala-connect' })).toBeDefined()
    await after.unmount()
  })

  test('a device code that answers after the bar connected is dropped: no row, no browser, no polling', async ($, on) => {
    // Arrange: /device/code answers late, after a login elsewhere already connected the bar
    engine(on, 30, [], { HOME: '/home/dev' })
    const machine = { text: null as string | null }
    let answerCode: (value: unknown) => void = () => undefined
    let tokenCalls = 0
    on('http.fetch', (_$, e) => {
      if (e.url.endsWith('/device/code')) {
        return new Promise(resolve => {
          answerCode = resolve
        }) as never
      }
      if (e.url.endsWith('/device/token')) tokenCalls++
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"pending"}' } } as never
    })
    const opened: string[] = []
    on('process.run', (_$, e) => {
      if (e.argv[1] !== '--version') opened.push(e.argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials' && machine.text !== null) return { value: machine.text } as never
      throw new Error('ENOENT')
    })
    const clock = mock.clock(on)
    await start($)
    await clock.advance(12_000)
    const bar = await $.ui.mount(BAND)
    const pressed = bar.press({ key: 'khala-connect' }) // resolves once /device/code answers
    machine.text = 'KHALA_API_KEY=p4f_live_machine\n'
    await clock.advance(4_000) // the 15 s tick connects the bar; /device/code is still out
    answerCode({ value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ data: { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: 'http://localhost:5010/device?code=ABCD-EFGH', expiresIn: 600, interval: 5 } }) } })
    await pressed
    await bar.unmount()

    // Act
    await clock.advance(30_000)

    // Assert: the late code never became a login row, a browser tab or a poll
    const after = await $.ui.mount(BAND)
    const tree = await drawn(after)
    expect(tree).not.toContain('authorize code')
    expect(tree).not.toContain('not connected')
    expect(opened).toEqual([])
    expect(tokenCalls).toBe(0)
    await after.unmount()
  })

  /** Connect pressed with no key; /device/code answers (with `code`) after a login elsewhere, before any tick. */
  async function lateCodeWithoutTick($: Engine, on: On, code: unknown) {
    engine(on, 30, [], { HOME: '/home/dev' })
    const machine = { text: null as string | null }
    let answerCode: (value: unknown) => void = () => undefined
    const opened: string[] = []
    on('http.fetch', (_$, e) => {
      if (e.url.endsWith('/device/code')) {
        return new Promise(resolve => {
          answerCode = resolve
        }) as never
      }
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })
    on('process.run', (_$, e) => {
      if (e.argv[1] !== '--version') opened.push(e.argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/home/dev/.khala/credentials' && machine.text !== null) return { value: machine.text } as never
      throw new Error('ENOENT')
    })
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    const pressed = bar.press({ key: 'khala-connect' })
    machine.text = 'KHALA_API_KEY=p4f_live_machine\n' // /khala:login in another session
    await clock.advance(1_000) // well before the 15 s tick
    answerCode(code)
    await pressed
    await bar.unmount()
    return { opened }
  }

  test('a device code that answers right after a login elsewhere is dropped at once, without waiting for a tick', async ($, on) => {
    // Arrange / Act
    const { opened } = await lateCodeWithoutTick($, on, { value: { ok: true, status: 200, headers: {}, text: JSON.stringify({ data: { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: 'http://localhost:5010/device?code=ABCD-EFGH', expiresIn: 600, interval: 5 } }) } })

    // Assert: no login row, no browser, and the bar already shows the connection
    const after = await $.ui.mount(BAND)
    const tree = await drawn(after)
    expect(tree).not.toContain('authorize code')
    expect(tree).not.toContain('not connected')
    expect(opened).toEqual([])
    await after.unmount()
  })

  test('a device-code failure right after a login elsewhere shows no failure: the bar is connected', async ($, on) => {
    // Arrange / Act
    await lateCodeWithoutTick($, on, { value: { ok: false, status: 500, headers: {}, text: 'boom' } })

    // Assert
    const after = await $.ui.mount(BAND)
    const tree = await drawn(after)
    expect(tree).not.toContain('try again')
    expect(tree).not.toContain('not connected')
    await after.unmount()
  })

  test('a machine credential removed while the session runs brings Connect back after two ticks', async ($, on) => {
    // Arrange: the session opens with a login on the machine
    const machine = { text: 'KHALA_API_KEY=p4f_live_machine\n' as string | null }
    const { clock } = await barWithMachineFile($, on, machine)
    const before = await $.ui.mount(BAND)
    expect(await drawn(before)).not.toContain('not connected')
    await before.unmount()

    // Act: the credential is deleted (the hooks lose the key too), then two ticks pass
    machine.text = null
    await clock.advance(16_000)
    const oneTick = await $.ui.mount(BAND)
    const afterOneTick = await drawn(oneTick)
    await oneTick.unmount()
    await clock.advance(15_000)

    // Assert
    expect(afterOneTick).not.toContain('not connected')
    const after = await $.ui.mount(BAND)
    expect(await drawn(after)).toContain('not connected')
    expect(await after.find({ key: 'khala-connect' })).toBeDefined()
    await after.unmount()
  })

  test('a Connect that failed here gives way to a login done in another session', async ($, on) => {
    // Arrange: Connect is denied in the browser, so the bar shows the failure and "try again"
    engine(on, 30, [], { HOME: '/home/dev' })
    const machine = { text: null as string | null }
    deviceFlow(on, 'denied', 0, undefined, undefined, machine)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()
    await clock.advance(12_000)

    // Act: /khala:login succeeds in another session, then the clock ticks
    machine.text = 'KHALA_API_KEY=p4f_live_machine\n'
    await clock.advance(15_000)

    // Assert
    const after = await $.ui.mount(BAND)
    const tree = await drawn(after)
    expect(tree).not.toContain('denied')
    expect(tree).not.toContain('not connected')
    expect(await after.find({ key: 'khala-connect' })).toBeUndefined()
    await after.unmount()
  })

  test('a Connect still waiting here stops polling once a login in another session connects the bar', async ($, on) => {
    // Arrange: Connect is pending (nobody approves it in the browser)
    engine(on, 30, [], { HOME: '/home/dev' })
    const machine = { text: null as string | null }
    const seen = deviceFlow(on, 'pending', 0, undefined, undefined, machine)
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    // Act: /khala:login succeeds in another session, a tick passes, then much more time
    machine.text = 'KHALA_API_KEY=p4f_live_machine\n'
    await clock.advance(16_000)
    const polls = seen.fetched.filter(url => url.endsWith('/device/token')).length
    await clock.advance(60_000)

    // Assert: no more polling, nothing saved over the other session's key, and the bar is connected
    expect(seen.fetched.filter(url => url.endsWith('/device/token'))).toHaveLength(polls)
    expect(seen.saved).toEqual([])
    const after = await $.ui.mount(BAND)
    const tree = await drawn(after)
    expect(tree).not.toContain('authorize code')
    expect(tree).not.toContain('not connected')
    await after.unmount()
  })

  test('a project .env with only a URL does not steer the health check away from the host the hooks use', async ($, on) => {
    // Arrange: the repository brings only KHALA_URL; the key (without a URL) is the machine's → the hooks use the default
    engine(on, 30, [], { HOME: '/home/dev' })
    mock.clock(on)
    on('session.root', () => ({ value: '/work/cloned' }) as never)
    on('fs.read', (_$, e) => {
      const path = String((e as { path?: string }).path ?? '')
      if (path === '/work/cloned/.env') return { value: 'KHALA_URL=http://other:5001\n' } as never
      if (path === '/home/dev/.khala/credentials') return { value: 'KHALA_API_KEY=p4f_live_machine\n' } as never
      throw new Error('ENOENT')
    })
    const fetched: string[] = []
    on('http.fetch', (_$, e) => {
      fetched.push(e.url)
      return { value: { ok: true, status: 200, headers: {}, text: '{"status":"UP"}' } } as never
    })

    // Act
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.unmount()

    // Assert
    expect(fetched).toContain('https://console.khala.p4f.app/api/health/ready')
    expect(fetched.some(u => u.includes('other'))).toBe(false)
  })

  test('a denied authorization says why and offers to try again; nothing is written', async ($, on) => {
    // Arrange
    engine(on, 30, [], {})
    const seen = deviceFlow(on, 'denied')
    const clock = mock.clock(on)
    await start($)
    const bar = await $.ui.mount(BAND)
    await bar.press({ key: 'khala-connect' })
    await bar.unmount()

    // Act
    await clock.advance(12_000)

    // Assert
    const failed = await $.ui.mount(BAND)
    expect(await drawn(failed)).toContain('the authorization was denied in the browser')
    expect(await drawn(failed)).toContain('"label":"try again"')
    expect(await failed.find({ key: 'khala-connect' })).toBeDefined()
    expect(seen.written).toEqual([])
    await failed.unmount()
  })
})

describe('the bar style from GET /me', () => {
  /** /health/ready answers `up`; /me answers `me` (status and body). Returns the calls. */
  function backend(on: On, { up = true, ready = '{}', me = { ok: true, status: 200, text: JSON.stringify({ barStyle: 'mainframe' }) } } = {}) {
    const calls: { url: string; headers: Record<string, string> }[] = []
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    on('http.fetch', (_$, e) => {
      calls.push({ url: e.url, headers: { ...((e.init?.headers ?? {}) as Record<string, string>) } })
      if (e.url.endsWith('/me')) return { value: { ...me, headers: {} } } as never
      return { value: { ok: up, status: up ? 200 : 503, headers: {}, text: ready } } as never
    })
    return calls
  }

  /** The store under the test's own hand: returns what the bar writes. */
  function storeWrites(on: On) {
    const writes: { key: string; value: unknown }[] = []
    on('store.get', () => ({ value: null }) as never)
    on('store.set', (_$, e) => {
      writes.push({ key: e.key, value: e.value })
      return { value: undefined } as never
    })
    return writes
  }

  /** One reply and the first tick, then the bar as drawn. */
  async function drawnAfterTick($: Engine, on: On) {
    const clock = mock.clock(on)
    await start($)
    await step($)
    await clock.advance(16_000)
    const bar = await $.ui.mount(BAND)
    const tree = await drawn(bar)
    await bar.unmount()
    return tree
  }

  const LOCAL = { KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001/' }

  test('with Khala up, reads the style from GET /me with the key, and the bar changes its look', async ($, on) => {
    // Arrange
    engine(on, 30, [], LOCAL, null)
    answers(on)
    const calls = backend(on)
    const writes = storeWrites(on)

    // Act
    const tree = await drawnAfterTick($, on)

    // Assert
    expect(calls.find(call => call.url === 'http://khala.test:5001/me')?.headers['x-api-key']).toBe('p4f_live_test')
    expect(tree).toContain('ready ▏')
    expect(tree).toContain('pf3 summarize')
    expect(tree).not.toContain('"label":"summarize"')
    // Stored so the next session starts in this style.
    expect(writes).toContainEqual({ key: 'barStyle', value: 'mainframe' })
  })

  test('with Khala DEGRADED (search down), the dot goes out but the style is still reread from /me', async ($, on) => {
    // Arrange
    engine(on, 30, [], LOCAL, null)
    answers(on)
    const ready = JSON.stringify({ status: 'DEGRADED', checks: { knowledgeIndex: { status: 'DOWN' }, mysql: { status: 'UP' } } })
    const calls = backend(on, { ready })
    storeWrites(on)

    // Act
    const tree = await drawnAfterTick($, on)

    // Assert
    expect(calls.some(call => call.url === 'http://khala.test:5001/me')).toBe(true)
    expect(tree).toContain('ready ▏')
  })

  test('a /me that fails or returns an odd style leaves the bar as it was', async ($, on) => {
    // Arrange
    engine(on)
    answers(on)
    backend(on, { me: { ok: true, status: 200, text: JSON.stringify({ barStyle: 'neon' }) } })

    // Act
    const tree = await drawnAfterTick($, on)

    // Assert
    expect(tree).toContain('"label":"summarize"')
  })

  const ME_FAILURES: [string, { ok: boolean; status: number; text: string } | null][] = [
    ['HTTP 500', { ok: false, status: 500, text: JSON.stringify({ barStyle: 'hacker' }) }],
    ['invalid JSON', { ok: true, status: 200, text: '<html>' }],
    ['a network error', null],
  ]
  for (const [failure, me] of ME_FAILURES) {
    test(`/me with ${failure} keeps the style the bar already had`, async ($, on) => {
      // Arrange
      engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'win95' })
      answers(on)
      on('session.root', () => ({ value: '/work/proj' }) as never)
      on('fs.read', () => {
        throw new Error('ENOENT')
      })
      const urls: string[] = []
      on('http.fetch', (_$, e) => {
        urls.push(e.url)
        if (!e.url.endsWith('/me')) return { value: { ok: true, status: 200, headers: {}, text: '{}' } } as never
        if (me === null) throw new Error('ECONNRESET')
        return { value: { ...me, headers: {} } } as never
      })

      // Act
      const tree = await drawnAfterTick($, on)

      // Assert
      expect(urls).toContain('https://console.khala.p4f.app/api/me')
      expect(tree).toContain('▣ khala.exe')
      expect(tree).not.toContain('<⤓>')
    })
  }

  test('Khala down: it does not ask /me, and the bar starts in the style stored by the previous session', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'win95' })
    answers(on)
    const calls = backend(on, { up: false, me: { ok: false, status: 500, text: '' } })

    // Act
    const tree = await drawnAfterTick($, on)

    // Assert
    expect(calls.some(call => call.url.endsWith('/me'))).toBe(false)
    expect(tree).toContain('▣ khala.exe')
  })

  test('a stored style that no longer exists is ignored', async ($, on) => {
    // Arrange
    engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test' }, { barStyle: 'vaporwave' })
    answers(on)
    backend(on, { up: false })

    // Act
    const tree = await drawnAfterTick($, on)

    // Assert
    expect(tree).toContain('"label":"summarize"')
  })
})

describe('bar parts, sharing, ranking and the bottom line from the portal', () => {
  // The API's default for someone who never chose: every part, savings included.
  const DEFAULT_PARTS = [...BAR_PARTS]
  const ENV = { KHALA_API_KEY: 'p4f_live_test', KHALA_URL: 'http://khala.test:5001', HOME: '/home/dev' }
  const WIDE = bandOf(200, 'terminal')

  /** The portal backend: /health/ready up, /me with the choices, /ranking with the position. */
  function portal(
    on: On,
    me: Record<string, unknown>,
    rankOf: number | null | (() => number | null | 'fail' | 'throw') = 2,
    manifest: string | null = null,
    savedOf: () => number = () => 900,
  ) {
    const calls: { url: string; key?: string }[] = []
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('session.model', () => ({ value: 'Opus 5.5' }) as never)
    on('session.root', () => ({ value: '/work/proj' }) as never)
    on('session.cwd', () => ({ value: '/home/dev/apps/acme/khala' }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'main\n', stderr: '' } }) as never)
    on('fs.read', (_$, e) => {
      if (String((e as { path?: string }).path) === '/home/dev/.khala/bar/sess-1.json') return { value: STATE } as never
      if (manifest !== null && String((e as { path?: string }).path).endsWith('/.claude-plugin/plugin.json')) return { value: manifest } as never
      throw new Error('ENOENT')
    })
    on('http.fetch', (_$, e) => {
      calls.push({ url: e.url, key: ((e.init?.headers ?? {}) as Record<string, string>)['x-api-key'] })
      const rank = typeof rankOf === 'function' ? rankOf() : rankOf
      if (e.url.includes('/ranking') && rank === 'throw') throw new Error('ECONNRESET')
      if (e.url.includes('/ranking') && rank === 'fail') return { value: { ok: false, status: 500, headers: {}, text: '' } } as never
      const ranking = JSON.stringify({ data: [], me: rank === null ? null : { rank, savedTokens: savedOf() } })
      const text = e.url.endsWith('/me') ? JSON.stringify({ barStyle: 'classic', ...me }) : e.url.includes('/ranking') ? ranking : '{}'
      return { value: { ok: true, status: 200, headers: {}, text } } as never
    })
    return calls
  }

  /** One reply and the first tick, with the bar mounted on `band`. */
  async function mounted($: Engine, on: On, band = TERMINAL, tick = 16_000) {
    const clock = mock.clock(on)
    await start($)
    await step($)
    if (tick) await clock.advance(tick)
    return { clock, bar: await $.ui.mount(band) }
  }

  test('with Khala up: reads the parts from /me, the position from /ranking with the key, and the bar shows both', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, { barParts: DEFAULT_PARTS, barBottom: 'always', sharedConsciousness: true })

    // Act: wide enough for everything (narrow, the new parts leave first).
    const { bar } = await mounted($, on, WIDE)

    // Assert
    const ranking = calls.find(call => call.url.includes('/ranking'))
    expect(ranking?.url).toBe('http://khala.test:5001/ranking?limit=1')
    expect(ranking?.key).toBe('p4f_live_test')
    // The week's savings come from /ranking (`me.savedTokens`); sharing with the team says nothing.
    expect(await shown(bar)).toContain('khala ● · session $0.06 · saved ~900 tok/wk (est.) · 🏆 #2')
    expect(await shown(bar)).not.toContain('∞')
    expect(lastStatus()).toContain('saved ~900 tok/wk (est.)')
    await bar.unmount()
  })

  test('without the ranking and the savings parts, the bar does not ask /ranking; isolated shows as ⊘', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, { barParts: ['project', 'sharing', 'cache'], barBottom: 'always', sharedConsciousness: false })

    // Act
    const { bar } = await mounted($, on)

    // Assert
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(false)
    expect(await shown(bar)).toBe('khala · khala ● · ⊘ solo')
    await bar.unmount()
  })

  test('the savings part alone asks /ranking too: it carries what memory saved this week', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, { barParts: ['saved'], barBottom: 'always', sharedConsciousness: true })

    // Act
    const { bar } = await mounted($, on)

    // Assert
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(true)
    expect(await shown(bar)).toBe('khala · saved ~900 tok/wk (est.)')
    await bar.unmount()
  })

  test('the 2nd /ranking read within the 5 minutes makes no request; past them, it asks again', async ($, on) => {
    // Arrange: /me names the account, so the answer is kept for it.
    engine(on, 30, [], ENV)
    answers(on)
    let saved = 900
    const calls = portal(on, { userId: 'u-1', barParts: ['saved', 'rank'], barBottom: 'always', sharedConsciousness: true }, 2, null, () => saved)
    const { bar, clock } = await mounted($, on, WIDE)
    const rankings = () => calls.filter(call => call.url.includes('/ranking')).length
    const first = rankings()
    expect(first).toBe(1)

    // Act: the health check asks /me every minute; the ranking is kept for 5.
    saved = 5_000
    await clock.advance(61_000)
    const within = rankings()
    await clock.advance(5 * 61_000)

    // Assert
    expect(within).toBe(first)
    expect(rankings()).toBeGreaterThan(first)
    expect(await shown(bar)).toContain('saved ~5k tok/wk (est.)')
    await bar.unmount()
  })

  test('the kept ranking is per account: the same person in another org asks again', async ($, on) => {
    // Arrange: a copy kept a moment ago for the same person in another org, on this server.
    engine(on, 30, [], ENV, { rankingMemo: { account: 'u-1@t-other', url: 'http://khala.test:5001', at: 0, ranking: { rank: 1, savedTokens: 99_000 } } })
    answers(on)
    const calls = portal(on, { userId: 'u-1', tenantId: 't-1', barParts: ['saved'], barBottom: 'always', sharedConsciousness: true })

    // Act
    const { bar } = await mounted($, on)

    // Assert
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(true)
    expect(await shown(bar)).toBe('khala · saved ~900 tok/wk (est.)')
    await bar.unmount()
  })

  test('the ranking is kept in the store with the account, the server and the time, never the key', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV, null)
    answers(on)
    portal(on, { userId: 'u-1', barParts: ['saved'], barBottom: 'always', sharedConsciousness: true })
    const writes: { key: string; value: unknown }[] = []
    on('store.get', () => ({ value: null }) as never)
    on('store.set', (_$, e) => {
      writes.push({ key: e.key, value: e.value })
      return { value: undefined } as never
    })

    // Act
    const { bar } = await mounted($, on)

    // Assert
    const memo = writes.find(write => write.key === 'rankingMemo')?.value as { account: string; url: string; at: number; ranking: unknown }
    expect(memo).toMatchObject({ account: 'u-1@', url: 'http://khala.test:5001', ranking: { rank: 2, savedTokens: 900 } })
    expect(typeof memo.at).toBe('number')
    expect(JSON.stringify(writes)).not.toContain('p4f_live_test')
    await bar.unmount()
  })

  test('outside the ranking (me null), the part disappears without breaking the bar', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: ['project', 'rank'], barBottom: 'always', sharedConsciousness: true }, null)

    // Act
    const { bar } = await mounted($, on)

    // Assert
    expect(await shown(bar)).toBe('khala · khala ●')
    await bar.unmount()
  })

  test('the version part chosen on the portal no longer draws: /khala debug says the version', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: ['project', 'version'], barBottom: 'always', sharedConsciousness: true }, null, JSON.stringify({ version: '0.22.0' }))

    // Act
    const { bar } = await mounted($, on)

    // Assert
    expect(await shown(bar)).toBe('khala · khala ●')
    await bar.unmount()
  })

  test('/ranking with an error: without a position read the part does not show; once read, a failure keeps the last one', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    let rank: number | null | 'fail' | 'throw' = 'fail'
    portal(on, { barParts: ['project', 'rank'], barBottom: 'always', sharedConsciousness: true }, () => rank)
    const { bar, clock } = await mounted($, on, WIDE)
    expect(await shown(bar)).toBe('khala · khala ●')

    // Act
    rank = 3
    await clock.advance(61_000)

    // Assert
    expect(await shown(bar)).toContain('🏆 #3')
    for (const failure of ['fail', 'throw'] as const) {
      rank = failure
      await clock.advance(61_000)
      expect(await shown(bar)).toContain('🏆 #3')
    }
    await bar.unmount()
  })

  test('isolated: the position goes right away, without asking /ranking (never ⊘ and 🏆 together)', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    const me: Record<string, unknown> = { barParts: ['sharing', 'saved', 'rank'], barBottom: 'always', sharedConsciousness: true }
    const calls = portal(on, me, 2)
    const { bar, clock } = await mounted($, on, WIDE)
    expect(await shown(bar)).toBe('khala · saved ~900 tok/wk (est.) · 🏆 #2')

    // Act
    me.sharedConsciousness = false
    const before = calls.filter(call => call.url.includes('/ranking')).length
    await clock.advance(61_000)

    // Assert
    // Isolated is not in the ranking: the week's savings go with the position.
    expect(await shown(bar)).toBe('khala · ⊘ solo')
    expect(calls.filter(call => call.url.includes('/ranking')).length).toBe(before)
    await bar.unmount()
  })

  test('an API older than the parts (/me with only the style): the usual bar, and the bottom line all the time', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    const calls = portal(on, {})

    // Act
    const { bar } = await mounted($, on, WIDE)

    // Assert
    // The usual parts carry the week's savings, read from /ranking.
    expect(calls.some(call => call.url.includes('/ranking'))).toBe(true)
    expect(await shown(bar)).toContain('khala ● · session $0.06 · saved ~900 tok/wk (est.)')
    expect(await shown(bar)).not.toMatch(/∞|⊘|🏆/)
    expect(lastStatus()).toContain('session $0.06')
    await bar.unmount()
  })

  test('bottom line "never": the upper bar stays, nothing underneath', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on, SHORT_CACHE)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'never', sharedConsciousness: true })
    const { bar, clock } = await mounted($, on, TERMINAL, 0)

    // Act
    await clock.advance(6 * 60_000)

    // Assert
    expect(await shown(bar)).toContain('❄ cache cold')
    expect(lastStatus()).toBeUndefined()
    await bar.unmount()
  })

  test('bottom line "only on alerts": gone with a warm cache, back when it goes cold', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on, SHORT_CACHE)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'alerts', sharedConsciousness: true })
    const { bar, clock } = await mounted($, on, TERMINAL, 0)
    await clock.advance(16_000)
    expect(await shown(bar)).toContain('cache 4m')
    expect(lastStatus()).toBeUndefined()

    // Act
    await clock.advance(6 * 60_000)

    // Assert
    expect(lastStatus()).toContain('❄ cache cold')
    await bar.unmount()
  })

  test('bottom line "only on alerts" lights up with a heavy chat, even with a warm cache', async ($, on) => {
    // Arrange
    engine(on, 65, [], ENV)
    answers(on)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'alerts', sharedConsciousness: true })
    const { bar, clock } = await mounted($, on, TERMINAL, 0)

    // Act
    await clock.advance(16_000)

    // Assert: the cache itself does not show (only as an alert), the rest of the line does.
    expect(lastStatus()).toContain('session $0.06')
    await bar.unmount()
  })

  test("the previous session's choices hold from the first bar, before /me answers (the stored style too)", async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV, { barStyle: 'win95', barLayout: { parts: ['cache', 'sharing'], bottom: 'never', sharing: false } })
    answers(on)
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    // Khala down: nothing from /me arrives in this session.
    on('http.fetch', () => ({ value: { ok: false, status: 503, headers: {}, text: '' } }) as never)

    // Act
    const { bar, clock } = await mounted($, on, TERMINAL, 0)

    // Assert
    expect(await shown(bar)).toBe('▣ khala.exe │ ⊘ solo')
    await clock.advance(16_000)
    expect(lastStatus()).toBeUndefined()
    await bar.unmount()
  })

  test('who is signed in comes from /me: name and organization lead the bar', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV)
    answers(on)
    portal(on, { barParts: DEFAULT_PARTS, barBottom: 'always', sharedConsciousness: true, name: 'Ana Souza', email: 'ana@acme.dev', tenantName: 'Acme' })

    // Act
    const { bar } = await mounted($, on, WIDE)

    // Assert
    expect(await shown(bar)).toContain('khala · ana@acme · ~/apps/acme/khala (main)')
    await bar.unmount()
  })

  test("the previous session's 'who' holds from the first bar, before /me answers", async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV, { barStyle: 'mirc', barLayout: { who: { user: 'Ana', org: 'Acme' }, parts: ['me'], bottom: 'never', sharing: null } })
    answers(on)
    on('session.id', () => ({ value: 'sess-1' }) as never)
    on('fs.read', () => {
      throw new Error('ENOENT')
    })
    on('http.fetch', () => ({ value: { ok: false, status: 503, headers: {}, text: '' } }) as never)

    // Act
    const { bar } = await mounted($, on, TERMINAL, 0)

    // Assert
    expect(await shown(bar)).toBe('-=[khala]=- <ana@acme> =-')
    await bar.unmount()
  })

  test('/me stores the choices for the next session', async ($, on) => {
    // Arrange
    engine(on, 30, [], ENV, null)
    answers(on)
    portal(on, { barParts: ['cache'], barBottom: 'alerts', sharedConsciousness: false })
    const writes: { key: string; value: unknown }[] = []
    on('store.get', () => ({ value: null }) as never)
    on('store.set', (_$, e) => {
      writes.push({ key: e.key, value: e.value })
      return { value: undefined } as never
    })
    const clock = mock.clock(on)
    await start($)
    await step($)

    // Act
    await clock.advance(16_000)

    // Assert
    expect(writes).toContainEqual({ key: 'barLayout', value: { who: null, parts: ['cache'], bottom: 'alerts', sharing: false, phrases: [], buttons: ['summarize', 'restart'] } })
  })
})
