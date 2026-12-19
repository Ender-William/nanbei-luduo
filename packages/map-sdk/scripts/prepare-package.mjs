/** Normalize declaration imports for consumers and include licenses of bundled code. */
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function normalizeDeclarations(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, item.name)
    if (item.isDirectory()) await normalizeDeclarations(file)
    else if (item.name.endsWith('.d.ts')) {
      const input = await readFile(file, 'utf8')
      await writeFile(file, input.replace(/(from\s+['"][^'"]+)\.ts(['"])/g, '$1.js$2'))
    }
  }
}
await normalizeDeclarations('dist/types')
const notices = []
for (const name of ['@mapbox/vector-tile', '@mapbox/point-geometry', 'earcut', 'pbf']) {
  const dir = join('node_modules', name)
  const license = (await readdir(dir)).find(file => /^license(?:\.txt)?$/i.test(file))
  notices.push(name + '\n' + await readFile(join(dir, license), 'utf8'))
}
await writeFile('THIRD-PARTY-NOTICES.txt', notices.join('\n\n'))
