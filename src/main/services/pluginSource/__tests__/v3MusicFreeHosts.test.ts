import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { detectPluginKind } from '../detect'
import { CeruSourceHost } from '../ceruHost'
import { MusicFreeSourceHost } from '../musicfreeHost'

/**
 * 澜音 v3 / MusicFree 插件回归
 *
 * 澜音 v3 与 v2 共用 `exports.manifest` 容器，但清单结构、Provider 位置、
 * 音质标识与生命周期都变了；MusicFree 则是另一种 CommonJS 协议。
 */

const CERU_V3_PLUGIN = `
exports.manifest = {
  manifestVersion: 3,
  id: 'test.ceru.v3',
  name: '澜音 v3 测试',
  version: '3.1.0',
  engines: { hostApi: '^3.0.0', logicRuntime: 'ceru-js@1' },
  entry: { logic: { module: 'logic.main' } },
  provides: {
    providers: [
      { id: 'catalog', name: '测试曲库', protocols: ['music.search@1'], qualities: ['standard', 'high', 'lossless'] }
    ]
  },
  uses: { permissions: [{ key: 'net', name: 'network.request', reason: '搜索' }] }
};
exports.package = { formatVersion: 2, syntax: 'js', signature: null };

exports.activate = async function (ctx) {
  globalThis.__hostVersion = (await ctx.app.getInfo()).version;
  // v3 常见写法：Provider 注册放在 onEnable 里
  ctx.lifecycle.onEnable(function () {
    ctx.providers.register('catalog', {
      tracks: {
        async search(request, operation) {
          return {
            items: [{
              ref: { pluginId: 'test.ceru.v3', providerId: 'catalog', kind: 'track', id: 't1', scope: 'provider' },
              title: request.query + ':' + request.limit,
              durationMs: 210000,
              metadata: { artists: ['歌手甲'], album: { title: '专辑甲' }, qualities: ['standard', 'lossless'], artworkUrl: 'https://cdn.example.com/c.jpg' }
            }],
            nextCursor: 'cursor-2'
          };
        },
        async resolve(resource, quality) {
          globalThis.__lastQuality = quality;
          return { ok: true, url: 'https://cdn.example.com/' + resource.id + '.flac', requestHeaders: { Referer: 'https://example.com' } };
        },
        async lyrics(resource) {
          return {
            format: 'crlyric', version: 1, track: resource, offsetMs: 0,
            lines: [{ startTimeMs: 1000, text: '第一句', translation: 'line one' }]
          };
        }
      }
    });
  });
};
`

const MUSICFREE_PLUGIN = `
module.exports = {
  platform: '测试 MusicFree 音源',
  version: '2.0.0',
  author: 'tester',
  supportedSearchType: ['music'],
  async search(query, page, type) {
    return {
      isEnd: false,
      data: [{
        id: 'm1',
        title: query + '#' + page + '/' + type,
        artist: '歌手乙',
        album: { title: '专辑乙' },
        artwork: 'https://cdn.example.com/mf.jpg',
        duration: 198000
      }]
    };
  },
  async getMediaSource(item, quality) {
    return { url: 'https://cdn.example.com/' + item.id + '.mp3?q=' + quality, headers: { Referer: 'https://mf.example.com' }, userAgent: 'MF-UA' };
  },
  async getLyric(item) {
    return { rawLrc: '[00:02.00]歌词', translation: '[00:02.00]lyric' };
  }
};
`

describe('插件识别', () => {
  it('manifestVersion: 3 → ceru3，否则仍是 ceru', () => {
    expect(detectPluginKind(CERU_V3_PLUGIN)).toBe('ceru3')
    expect(
      detectPluginKind(
        `exports.manifest = { manifestVersion: 2, id: 'x', name: 'x', version: '1' };\nexports.activate = function () {}`
      )
    ).toBe('ceru')
  })

  it('MusicFree 的 CommonJS 协议被识别', () => {
    expect(detectPluginKind(MUSICFREE_PLUGIN)).toBe('musicfree')
  })
})

describe('澜音 v3 宿主', () => {
  it('从 provides.providers 读能力，并在 onEnable 里拿到 Provider', async () => {
    const host = new CeruSourceHost('C:/plugins/v3.js', CERU_V3_PLUGIN, {}, 'ceru3')
    expect(host.kind).toBe('ceru3')
    expect(host.id).toBe('test.ceru.v3')
    await host.init()

    const caps = host.getCapabilities()
    expect(caps.sources).toHaveLength(1)
    expect(caps.sources[0].key).toBe('catalog')
    expect(caps.sources[0].actions).toEqual(expect.arrayContaining(['search', 'musicUrl', 'lyric']))
    // 插件自定义音质名映射成应用音质等级
    expect(caps.sources[0].qualities).toEqual(['128k', '320k', 'flac'])
    expect(caps.canSearch).toBe(true)
    await host.dispose()
  })

  it('搜索、解析（音质换算为插件标识）与歌词', async () => {
    const host = new CeruSourceHost('C:/plugins/v3.js', CERU_V3_PLUGIN, {}, 'ceru3')
    await host.init()

    const page = await host.search({ providerId: 'catalog', query: '晴天', limit: 20 })
    expect(page.nextCursor).toBe('cursor-2')
    expect(page.items[0]).toMatchObject({
      pluginId: 'test.ceru.v3',
      providerId: 'catalog',
      sourceKey: 'catalog',
      id: 't1',
      title: '晴天:20',
      artist: '歌手甲',
      album: '专辑甲',
      durationMs: 210000,
      coverUrl: 'https://cdn.example.com/c.jpg'
    })
    expect(page.items[0].qualities).toEqual(['128k', 'flac'])

    const resolved = await host.resolveUrl({
      providerId: 'catalog',
      id: 't1',
      ref: page.items[0].ref,
      quality: 'flac'
    })
    expect(resolved.url).toBe('https://cdn.example.com/t1.flac')
    expect(resolved.requestHeaders).toEqual({ Referer: 'https://example.com' })
    // 应用音质 'flac' 必须换算成插件声明的 'lossless'
    expect((host as any).sandbox.global.__lastQuality).toBe('lossless')

    const lyric = await host.lyric({ pluginId: host.id, providerId: 'catalog', id: 't1' })
    expect(lyric?.lyrics).toContain('[00:01.00]第一句')
    expect(lyric?.translatedLyrics).toContain('line one')
    await host.dispose()
  })

  it('v3 的 ctx.http.create().get 直接返回响应体', async () => {
    const plugin = `
exports.manifest = {
  manifestVersion: 3, id: 'test.ceru.v3.http', name: 'v3 http', version: '1.0.0',
  entry: { logic: { module: 'logic.main' } },
  provides: { providers: [{ id: 'catalog', name: '曲库' }] }
};
exports.activate = function (ctx) {
  const client = ctx.http.create({ baseURL: 'https://api.test/', permissionKey: 'net' });
  ctx.providers.register('catalog', {
    tracks: {
      async search() {
        const data = await client.get('tracks', { query: { q: 'x' } });
        return { items: [{ ref: { pluginId: 'test.ceru.v3.http', providerId: 'catalog', kind: 'track', id: 'h1' }, title: data.items[0], metadata: {} }] };
      }
    }
  });
};
`
    const originalFetch = (globalThis as any).fetch
    ;(globalThis as any).fetch = async () =>
      new Response(JSON.stringify({ items: ['来自 http 的标题'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    try {
      const host = new CeruSourceHost('C:/plugins/v3http.js', plugin, {}, 'ceru3')
      await host.init()
      const page = await host.search({ providerId: 'catalog', query: 'x', limit: 10 })
      expect(page.items[0].title).toBe('来自 http 的标题')
      await host.dispose()
    } finally {
      ;(globalThis as any).fetch = originalFetch
    }
  })
})

describe('MusicFree 宿主', () => {
  it('搜索 / 播放地址 / 歌词 / 封面', async () => {
    const host = new MusicFreeSourceHost('C:/plugins/mf.js', MUSICFREE_PLUGIN)
    expect(host.kind).toBe('musicfree')
    expect(host.name).toBe('测试 MusicFree 音源')
    await host.init()

    const caps = host.getCapabilities()
    expect(caps.sources[0].key).toBe('musicfree')
    expect(caps.canSearch).toBe(true)

    const page = await host.search({ query: '夜曲', limit: 30 })
    expect(page.items[0]).toMatchObject({
      pluginId: host.id,
      sourceKey: 'musicfree',
      id: 'm1',
      title: '夜曲#1/music',
      artist: '歌手乙',
      album: '专辑乙',
      coverUrl: 'https://cdn.example.com/mf.jpg',
      durationMs: 198000
    })
    // isEnd: false → 下一页游标
    expect(page.nextCursor).toBe('2')

    const resolved = await host.resolveUrl({
      pluginId: host.id,
      id: 'm1',
      ref: page.items[0].ref,
      quality: '320k'
    })
    expect(resolved.url).toBe('https://cdn.example.com/m1.mp3?q=high')
    expect(resolved.requestHeaders).toMatchObject({
      Referer: 'https://mf.example.com',
      'user-agent': 'MF-UA'
    })

    const lyric = await host.lyric({ pluginId: host.id, id: 'm1', ref: page.items[0].ref })
    expect(lyric).toEqual({
      lyrics: '[00:02.00]歌词',
      translatedLyrics: '[00:02.00]lyric',
      romanLyrics: ''
    })

    const pic = await host.pic({ pluginId: host.id, id: 'm1' })
    expect(pic?.url).toBe('https://cdn.example.com/mf.jpg')
    await host.dispose()
  })

  it('只认领自己的音源，不会抢 QQ / 洛雪的解析', async () => {
    const host = new MusicFreeSourceHost('C:/plugins/mf.js', MUSICFREE_PLUGIN)
    await host.init()
    expect(host.supports('musicfree', 'musicUrl')).toBe(true)
    expect(host.supports('tx', 'musicUrl')).toBe(false)
    expect(host.supports('qq', 'musicUrl')).toBe(false)
    await host.dispose()
  })

  it('注册表可从文件加载 v3 与 MusicFree 插件', async () => {
    const { SourcePluginRegistry } = await import('../registry')
    const registry = new SourcePluginRegistry()
    const dir = tmpdir()
    const v3Path = join(dir, `such-v3-${Date.now()}.js`)
    const mfPath = join(dir, `such-mf-${Date.now()}.js`)
    writeFileSync(v3Path, CERU_V3_PLUGIN, 'utf-8')
    writeFileSync(mfPath, MUSICFREE_PLUGIN, 'utf-8')

    const v3 = await registry.loadFromFile(v3Path, { persist: false })
    expect(v3.kind).toBe('ceru3')
    expect(v3.state).toBe('running')

    const mf = await registry.loadFromFile(mfPath, { persist: false })
    expect(mf.kind).toBe('musicfree')
    expect(mf.capabilities.canSearch).toBe(true)

    const found = registry.findSource('musicfree', 'musicUrl')
    expect(found?.plugin.info.id).toBe(mf.id)

    await registry.remove(v3.id)
    await registry.remove(mf.id)
  })
})
