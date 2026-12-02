import assert from 'node:assert/strict'
import test from 'node:test'

import { GlyphAtlas } from '../src/text/glyph-atlas.ts'

test('uppercase and lowercase glyphs share the same font baseline', () => {
  const calls: Array<{ char: string; baseline: number }> = []
  const context = {
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    fillStyle: '#ffffff',
    measureText(text: string) {
      const upper = text === 'H'
      return {
        width: upper ? 10 : 7,
        actualBoundingBoxAscent: upper ? 12 : 8,
        actualBoundingBoxDescent: upper ? 0 : 2,
      }
    },
    fillText(char: string, _x: number, baseline: number) {
      calls.push({ char, baseline })
    },
    clearRect() {},
  }
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const atlas = new GlyphAtlas(1)
    assert.equal(atlas.fontSizeCss, 17)
    atlas.glyph('H')
    atlas.glyph('a')
    atlas.glyph('g')
    atlas.glyph('É')
    atlas.glyph('é')
    atlas.glyph('ç')
  } finally {
    if (previousDocument) {
      Object.defineProperty(globalThis, 'document', previousDocument)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }

  assert.deepEqual(
    calls.map((call) => call.char),
    ['H', 'a', 'g', 'É', 'é', 'ç'],
  )
  assert.equal(new Set(calls.map((call) => call.baseline)).size, 1)
})

test('text layout preserves case and applies whole-string kerning', () => {
  const widths = new Map([
    ['Hg', 30],
    ['AV', 34],
    ['A', 18],
    ['V', 17],
  ])
  const context = {
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    fillStyle: '#ffffff',
    measureText(text: string) {
      return {
        width: widths.get(text) ?? text.length * 10,
      }
    },
    fillText() {},
    clearRect() {},
  }
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const atlas = new GlyphAtlas(1)
    assert.equal(atlas.measure('AV'), 34)
    const glyphs = atlas.layout('AV')
    assert.deepEqual(glyphs.map((glyph) => glyph.char), ['A', 'V'])
    assert.equal(glyphs[0].x, 0)
    assert.equal(glyphs[1].x, 17)
  } finally {
    restoreGlobal('document', previousDocument)
  }
})

test('text runs rasterize the complete shaped string once', () => {
  const calls: Array<{ text: string; baseline: number }> = []
  const context = {
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    fillStyle: '#ffffff',
    measureText(text: string) {
      return {
        width: text === 'A\u0301V' ? 28 : text.length * 10,
        fontBoundingBoxAscent: 16,
        fontBoundingBoxDescent: 4,
      }
    },
    fillText(text: string, _x: number, baseline: number) {
      calls.push({ text, baseline })
    },
    clearRect() {},
  }
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const atlas = new GlyphAtlas(1)
    const run = atlas.run('A\u0301V')
    assert.ok(run)
    assert.deepEqual(atlas.run('A\u0301V'), run)
    assert.equal(atlas.run(''), null)
    assert.equal(atlas.run('X'.repeat(300)), null)
    assert.equal(atlas.measure('A\u0301V'), 28)
    assert.equal(run.width, 36)
    assert.equal(run.advance, 28)
    assert.deepEqual(calls.map((call) => call.text), ['A\u0301V'])
  } finally {
    restoreGlobal('document', previousDocument)
  }
})

test('remote fonts replace fallback metrics instead of reusing stale values', async () => {
  const runFonts: string[] = []
  const context = {
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    fillStyle: '#ffffff',
    measureText(_text: string) {
      const remoteLoaded = this.font.includes('"Remote Map Sans"')
      return {
        width: 10,
        fontBoundingBoxAscent: remoteLoaded ? 20 : 18,
        fontBoundingBoxDescent: remoteLoaded ? 6 : 4,
        actualBoundingBoxAscent: remoteLoaded ? 15 : 13,
        actualBoundingBoxDescent: remoteLoaded ? 4 : 2,
      }
    },
    fillText() {
      runFonts.push(this.font)
    },
    clearRect() {},
  }
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  const previousFontFace = Object.getOwnPropertyDescriptor(
    globalThis,
    'FontFace',
  )
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
      fonts: {
        ready: Promise.resolve(),
        add() {},
      },
    },
  })
  Object.defineProperty(globalThis, 'FontFace', {
    configurable: true,
    value: class {
      async load() {
        return this
      }
    },
  })
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/manifest.json')) {
        return new Response(JSON.stringify({
          family: 'Remote Map Sans',
          faces: [{
            file: 'remote-500.woff2',
            weight: 500,
          }],
        }))
      }
      return new Response(new Uint8Array([119, 79, 70, 50]))
    },
  })

  try {
    const atlas = new GlyphAtlas(1)
    assert.equal(atlas.ascentCss, 18)
    assert.equal(atlas.descentCss, 4)
    assert.ok(atlas.run('A'))
    await atlas.loadRemoteFonts(
      'https://map.test/manifest.json',
      'https://map.test/fonts',
    )
    assert.equal(atlas.ascentCss, 20)
    assert.equal(atlas.descentCss, 6)
    assert.ok(atlas.run('A'))
    assert.equal(runFonts.length, 2)
    assert.match(runFonts[0], /^500 17px/)
    assert.match(runFonts[1], /Remote Map Sans/)
  } finally {
    restoreGlobal('document', previousDocument)
    restoreGlobal('FontFace', previousFontFace)
    restoreGlobal('fetch', previousFetch)
  }
})

test('map labels request the Organic Maps medium body weight', () => {
  const context = {
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    fillStyle: '#ffffff',
    measureText() {
      return {
        width: 10,
        fontBoundingBoxAscent: 18,
        fontBoundingBoxDescent: 4,
        actualBoundingBoxAscent: 13,
        actualBoundingBoxDescent: 2,
      }
    },
    fillText() {},
    clearRect() {},
  }
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    new GlyphAtlas(1)
  } finally {
    restoreGlobal('document', previousDocument)
  }

  assert.match(context.font, /^500 17px/)
})

function restoreGlobal(
  name: 'document' | 'FontFace' | 'fetch',
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor)
    return
  }
  delete (globalThis as Record<string, unknown>)[name]
}
