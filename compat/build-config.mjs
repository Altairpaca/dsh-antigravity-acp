import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const chatId = '@deepseek-ai/dsh-client-ui-chat'
export const chatVersion = '0.2.2-rc.5'

// The browser's shared module table, verified against rc.5's shipped Chat factory.
export const expectedExternals = new Set([
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@tanstack/react-virtual',
  'react',
  'react-dom',
  'react/jsx-runtime',
])

// rc.5's original map shows these as bundled implementation sources, not
// module-table requests. Guard new value imports instead of externalizing them.
const inlinePackages = /^(?:@deepseek-ai\/(?:cosmokit|schemastery|dsh-(?:brand|error|fs-patch|llm|session|token-meter|util-crypto|util-values|util-workspace-path)))(?:\/|$)/u
const cssPrefix = '\0agy-native-chat-css:'
const assetMarker = '__AGY_NATIVE_CHAT_ASSET_'

async function shippedAssets(sourceDir) {
  const result = new Map()
  for (const path of await readdir(join(sourceDir, 'lib/assets'))) {
    const ext = extname(path)
    const rawName = path.slice(0, -ext.length).replace(/-[a-f0-9]{12}$/u, '') + ext
    if (result.has(rawName)) throw new Error(`Ambiguous shipped asset ${rawName}`)
    result.set(rawName, path)
  }
  return result
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

/** Rebuild only the rc.5 browser half, leaving all other package files pristine. */
export async function buildClient({ rolldown, transformCss, sourceDir, outputDir, resolveInstalled }) {
  const assets = await shippedAssets(sourceDir)
  const cssRoot = join(sourceDir, 'src/client')
  const cssPaths = new Set()
  const assetUrls = new Set()
  const bundle = await rolldown({
    input: { client: join(cssRoot, 'index.ts') },
    cwd: sourceDir,
    platform: 'browser',
    external: source => expectedExternals.has(source),
    transform: {
      jsx: { runtime: 'automatic' },
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        'import.meta.env.MODE': JSON.stringify('production'),
        'import.meta.env': JSON.stringify({ MODE: 'production' }),
      },
    },
    plugins: [{
      name: 'agy-native-chat-rc5-resolution',
      resolveId(source, importer) {
        if (source.endsWith('.module.css') && importer) {
          if (!source.startsWith('.')) throw new Error(`Unexpected nonlocal stylesheet ${source}`)
          return cssPrefix + resolve(dirname(importer), source) + '.mjs'
        }
        if (source.includes('.css') && !isAbsolute(source)) throw new Error(`Unexpected CSS import ${source}`)
        if (expectedExternals.has(source)) return { id: source, external: true }
        if (isBuiltin(source)) throw new Error(`Node builtin ${source} cannot run in Chat`)
        if (inlinePackages.test(source)) return resolveInstalled(source, importer)
        if (source.startsWith('@deepseek-ai/')) throw new Error(`Unexpected Chat runtime dependency ${source}`)
        return null
      },
      async load(id) {
        if (!id.startsWith(cssPrefix)) return null
        const file = id.slice(cssPrefix.length, -'.mjs'.length)
        if (!file.startsWith(cssRoot + sep)) throw new Error(`Style outside the Chat client: ${file}`)
        const name = basename(file)
        if (cssPaths.has(name)) throw new Error(`Duplicate rc.5 Chat style id ${name}`)
        cssPaths.add(name)
        const references = new Map()
        const style = transformCss({
          // A package-relative filename keeps hashed class names deterministic across copies.
          filename: relative(sourceDir, file).split(sep).join('/'),
          code: await readFile(file),
          cssModules: { pattern: '[hash]_[local]' },
          minify: true,
          visitor: { Url(url) {
            if (!url.url.startsWith('../assets/')) return
            const original = basename(url.url)
            if (url.url !== `../assets/${original}` || !assets.has(original)) {
              throw new Error(`No rc.5 asset for ${url.url} in ${name}`)
            }
            const marker = `${assetMarker}${references.size}__`
            references.set(marker, original)
            return { ...url, url: marker }
          } },
        })
        const classes = Object.fromEntries(Object.entries(style.exports ?? {})
          .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
          .map(([key, record]) => {
            if (record.composes.length !== 0) throw new Error(`Unexpected composed class ${key} in ${name}`)
            return [key, record.name]
          }))
        let css = JSON.stringify(style.code.toString())
        for (const [marker, original] of references) {
          const shipped = assets.get(original)
          const shippedPath = join(sourceDir, 'lib/assets', shipped)
          if (hash(await readFile(shippedPath)) !== hash(await readFile(join(dirname(file), '../assets', original)))) {
            throw new Error(`Shipped asset differs from source: ${shipped}`)
          }
          const url = `plugins/${chatId}/assets/${encodeURIComponent(shipped)}`
          if (!css.includes(marker)) throw new Error(`Missing compiled asset substitution: ${shipped}`)
          css = css.replaceAll(marker, `" + require.asset(${JSON.stringify(url)}) + "`)
          assetUrls.add(url)
        }
        const tagId = JSON.stringify(`${chatId}/${name}`)
        return { code: `
          const chatStyleId = ${tagId};
          if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(chatStyleId) + ']') === null) {
            const chatStyle = document.createElement('style');
            chatStyle.dataset.plugin = ${JSON.stringify(chatId)};
            chatStyle.dataset.pluginCss = chatStyleId;
            chatStyle.textContent = ${css};
            document.head.appendChild(chatStyle);
          }
          export default ${JSON.stringify(classes)};
        `, moduleSideEffects: true }
      },
    }],
  })
  try {
    const result = await bundle.write({
      dir: outputDir,
      format: 'cjs',
      codeSplitting: false,
      sourcemap: true,
      sourcemapPathTransform(source) {
        const logical = source.replaceAll('\\', '/')
        const installedPath = logical.lastIndexOf('node_modules/@deepseek-ai/')
        return installedPath < 0 ? logical : `../vendor/${logical.slice(installedPath + 'node_modules/'.length)}`
      },
      minify: { compress: false, mangle: false },
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({id:${JSON.stringify(chatId)},factory:(require)=>{`,
      intro: 'var module={exports:{}};var exports=module.exports;',
      footer: 'return module.exports;}});',
    })
    const chunks = result.output.filter(output => output.type === 'chunk')
    if (chunks.length !== 1 || chunks[0].fileName !== 'client.js' || chunks[0].dynamicImports.length !== 0) {
      throw new Error('Expected one self-contained rc.5 Chat ModuleLoader factory')
    }
    const imports = new Set(chunks[0].imports)
    if (imports.size !== expectedExternals.size || [...imports].some(name => !expectedExternals.has(name))) {
      throw new Error(`Chat ModuleLoader dependencies differ from rc.5: ${[...imports].join(', ')}`)
    }
  } finally {
    await bundle.close()
  }
  return { styles: cssPaths.size, assetUrls: [...assetUrls].sort() }
}
