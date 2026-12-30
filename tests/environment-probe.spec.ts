/**
 * The environment probe's judgement: every item bounded and isolated, and the four "not ready" answers kept distinct.
 * Every probe here is a fake — no process, socket or disk is touched.
 */
import { describe, expect, it } from 'vitest'
import { probeEnvironment, sshHost, kaliFromCtfConfig, mcpUrlFromPatch, type EnvironmentDeps, type EnvironmentItem } from '../src/app/environment.ts'

const base = (over: Partial<EnvironmentDeps> = {}): EnvironmentDeps => ({
  now: () => new Date('2026-12-08T00:00:00Z'), env: {}, version: 'v22.19.0',
  readText: async () => undefined, isFile: async () => false,
  tcp: async () => false, run: async () => ({ ok: false, stdout: '', stderr: '' }),
  disk: async () => ({ free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 }),
  ...over,
})
const item = (items: readonly EnvironmentItem[], id: EnvironmentItem['id']): EnvironmentItem =>
  items.find(entry => entry.id === id)!

describe('environment probe — the four "not ready" answers stay distinct', () => {
  it('says 未配置 when there is nothing to probe, never 失败', async () => {
    const view = await probeEnvironment(base())
    expect(item(view.items, 'kali')).toMatchObject({ status: 'unconfigured', reason: { code: 'kali.no-config' } })
    expect(item(view.items, 'paddleocr')).toMatchObject({ status: 'unconfigured', fix: { code: 'paddleocr.configure' } })
  })

  it('says 未部署 when configured but not there, and 探测失败 when the probe itself throws', async () => {
    const down = await probeEnvironment(base({ tcp: async () => false }))
    expect(item(down.items, 'dsh')).toMatchObject({ status: 'undeployed', reason: { code: 'dsh.not-listening' } })
    expect(item(down.items, 'proxy')).toMatchObject({ status: 'undeployed' })
    const broken = await probeEnvironment(base({ tcp: async () => { throw new Error('boom') } }))
    expect(item(broken.items, 'dsh')).toMatchObject({ status: 'failed', reason: { code: 'probe.error' } })
  })

  it('says 部分可用 when python runs but a package is missing', async () => {
    const view = await probeEnvironment(base({
      run: async (program, args) => {
        if (program === 'python' && args[0] === '-V') return { ok: true, stdout: 'Python 3.12.0', stderr: '' }
        if (program === 'python') return { ok: true, stdout: 'paramiko,', stderr: '' }
        return { ok: false, stdout: '', stderr: '' }
      },
    }))
    expect(item(view.items, 'runtime')).toMatchObject({ status: 'partial', reason: { code: 'runtime.missing-packages' } })
    expect(item(view.items, 'runtime').detail?.missing).toBe('paramiko')
  })

  it('says 已就绪 when the whole item answers', async () => {
    const view = await probeEnvironment(base({ run: async () => ({ ok: true, stdout: '', stderr: '' }),
      tcp: async () => true, disk: async () => ({ free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 }) }))
    expect(item(view.items, 'gh')).toMatchObject({ status: 'ready' })
    expect(item(view.items, 'proxy')).toMatchObject({ status: 'ready' })
    expect(item(view.items, 'disk')).toMatchObject({ status: 'ready' })
  })

  it('counts loaded modules and keeps a low disk as 部分可用', async () => {
    const view = await probeEnvironment(base({
      moduleService: { states: async () => ({ a: { state: 'running' }, b: { state: 'running' }, c: { state: 'not-loaded' }, p: { isolation: 'process', state: 'not-loaded', listening: false } }) },
      disk: async () => ({ free: 2 * 1024 ** 3, total: 500 * 1024 ** 3 }),
    }))
    // The process module does not answer on its port, so it is not loaded: loaded counts ports, not isolations.\n    expect(item(view.items, 'module-layer')).toMatchObject({ status: 'partial', detail: { loaded: 2, total: 4 } })
    expect(item(view.items, 'disk')).toMatchObject({ status: 'partial', reason: { code: 'disk.low' } })
  })

  it('marks the module layer unknown when its service is absent', async () => {
    const view = await probeEnvironment(base())
    expect(item(view.items, 'module-layer')).toMatchObject({ status: 'unknown', reason: { code: 'module-layer.service-absent' } })
  })
})

describe('configuration resolution — env first, then the project files, then ssh config', () => {
  it('reads Host kali from ssh config', () => {
    expect(sshHost('Host other\n  HostName 10.0.0.1\nHost kali\n  HostName 192.168.70.145\n  Port 2222\n  User kali\n'))
      .toEqual({ host: '192.168.70.145', port: 2222, user: 'kali' })
  })

  it('reads ctf_agent config, with or without a kali wrapper', () => {
    expect(kaliFromCtfConfig(JSON.stringify({ host: 'a', port: 22, user: 'kali' }))).toEqual({ host: 'a', port: 22, user: 'kali' })
    expect(kaliFromCtfConfig(JSON.stringify({ kali: { host: 'b', port: '2200', username: 'k' } }))).toEqual({ host: 'b', port: 2200, user: 'k' })
    expect(kaliFromCtfConfig('not json')).toEqual({})
  })
})
describe('MCP urls from the forensics patch — one entry reads only its own url', () => {
  const patch = [
    'plugins:',
    '  - name: lovelymem',
    '    config:',
    '      url: http://127.0.0.1:17621/mcp',
    '  - name: jadx',
    '    config:',
    '      url: http://127.0.0.1:8651/mcp',
  ].join('\n')
  it('keeps the two ports apart', () => {
    expect(mcpUrlFromPatch(patch, ['lovelymem', 'lovely'])).toBe('http://127.0.0.1:17621/mcp')
    expect(mcpUrlFromPatch(patch, ['jadx'])).toBe('http://127.0.0.1:8651/mcp')
    expect(mcpUrlFromPatch(undefined, ['jadx'])).toBeUndefined()
  })
})