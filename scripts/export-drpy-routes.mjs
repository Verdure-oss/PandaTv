import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const root = new URL('../resources/drpy/', import.meta.url)
const manifestUrl = new URL('official-routes.json', root)
const manifest = JSON.parse((await readFile(manifestUrl, 'utf8')).replace(/^\uFEFF/, ''))
const examples = [
  { key: 'changzhang', name: '厂长资源', type: 3, api: 'assets://panda/drpy.js', scriptFile: 'changzhang.js' },
]
const encode = value => JSON.stringify(value, null, 2) + '\n'
const outputs = new Map()
for (const site of [...manifest.sites, ...examples]) {
  const { key, scriptFile } = site
  if (typeof key !== 'string' || !/^[a-z0-9-]{1,64}$/.test(key) || key === 'official-routes' || outputs.has(key + '.json')) {
    throw new Error('无效或重复的 DRPY 站点标识 ' + key)
  }
  if (scriptFile !== undefined) {
    if (typeof scriptFile !== 'string' || !/^[a-z0-9_-]+\.js$/i.test(scriptFile) || site.api !== 'assets://panda/drpy.js') {
      throw new Error('无效的 DRPY 规则文件 ' + scriptFile)
    }
    const script = (await readFile(new URL(scriptFile, root), 'utf8')).replace(/\r\n/g, '\n')
    site.ext = { ...site.ext, script }
  }
  if (site.api === 'assets://panda/drpy.js') {
    if (!site.ext?.script?.trim()) throw new Error('缺少 DRPY 规则代码 ' + key)
    new Script(site.ext.script, { filename: scriptFile ?? key })
  }
  const { groupId, groupName, enabled, priority, scriptFile: file, ...standalone } = site
  outputs.set(key + '.json', encode({ name: groupName ?? site.name, sites: [standalone] }))
}
outputs.set('official-routes.json', encode(manifest))
const checking = process.argv.includes('--check')
for (const [file, content] of outputs) {
  const url = new URL(file, root)
  if (checking) {
    if ((await readFile(url, 'utf8')).replace(/\r\n/g, '\n') !== content) {
      throw new Error(fileURLToPath(url) + ' 已过期，请运行 npm run export:drpy')
    }
  } else await writeFile(url, content)
}
console.log((checking ? '已校验 ' : '已生成 ') + [...outputs.keys()].join('、'))
