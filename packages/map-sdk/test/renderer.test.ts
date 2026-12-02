import assert from 'node:assert/strict'
import test from 'node:test'

import { WebGL2Renderer } from '../src/webgl2/renderer.ts'

test('renderer creates its glyph atlas at the active device pixel ratio', () => {
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        const context = createCanvasContext()
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const canvas = {
      width: 1,
      height: 1,
      style: {},
      getContext: (type: string) =>
        type === 'webgl2' ? createWebGL2Context() : null,
    }
    const renderer = new WebGL2Renderer(
      canvas as unknown as HTMLCanvasElement,
      { pixelRatio: 2 },
    )
    const atlas = (
      renderer as unknown as { atlas: { pixelRatio: number } }
    ).atlas
    assert.equal(atlas.pixelRatio, 2)
    renderer.resize(100, 100, 1)
    const resizedAtlas = (
      renderer as unknown as { atlas: { pixelRatio: number } }
    ).atlas
    assert.equal(resizedAtlas.pixelRatio, 2)
  } finally {
    if (previousDocument) {
      Object.defineProperty(globalThis, 'document', previousDocument)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }
})

test('renderer keeps high-resolution glyphs on a one-pixel display', () => {
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        const context = createCanvasContext()
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const canvas = {
      width: 1,
      height: 1,
      style: {},
      getContext: (type: string) =>
        type === 'webgl2' ? createWebGL2Context() : null,
    }
    const renderer = new WebGL2Renderer(
      canvas as unknown as HTMLCanvasElement,
      { pixelRatio: 1 },
    )
    const atlas = (
      renderer as unknown as { atlas: { pixelRatio: number } }
    ).atlas
    assert.equal(atlas.pixelRatio, 2)
  } finally {
    if (previousDocument) {
      Object.defineProperty(globalThis, 'document', previousDocument)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }
})

test('renderer measures labels at the MapCSS base size', () => {
  withMockRenderer((renderer) => {
    const atlas = (
      renderer as unknown as {
        atlas: {
          measure: (text: string) => number
        }
      }
    ).atlas
    atlas.measure = () => 17

    assert.equal(renderer.measureLabel('Boulevard', 1), 13)
    assert.ok(Math.abs(renderer.measureLabel('Boulevard', 14 / 13) - 14) < 1e-9)
  })
})

test('renderer reports the MapCSS line height', () => {
  withMockRenderer((renderer) => {
    assert.ok(Math.abs(renderer.getLabelLineHeight() - 17.55) < 1e-9)
  })
})

interface MockGlyphRuntime {
  char: string
  u0: number
  v0: number
  u1: number
  v1: number
  width: number
  height: number
  advance: number
  offsetX: number
  offsetY: number
}

interface MockRendererRuntime {
  atlas: {
    fontSizeCss: number
    lineHeightCss: number
    ascentCss: number
    descentCss: number
    pixelRatio: number
    glyph: (char: string) => MockGlyphRuntime
    layout: (text: string) => ReadonlyArray<{
      char: string
      x: number
    }>
    run: (text: string) => {
      text: string
      u0: number
      v0: number
      u1: number
      v1: number
      width: number
      height: number
      advance: number
      offsetX: number
      offsetY: number
    } | null
  }
  buildGlyphVertices: (labels: ReadonlyArray<{
    id: string
    text: string
    x: number
    y: number
    priority: number
    left: number
    top: number
    width: number
    height: number
    scale: number
    path?: ReadonlyArray<{ x: number; y: number }>
  }>) => { vertices: number[]; count: number }
}

const GLYPH_STRIDE = 5 // x, y, u, v, opacity
const QUAD_VERTICES = 6

test('renderer draws atlas glyphs at the MapCSS base scale', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    const result = runtime.buildGlyphVertices([{
      id: 'label',
      text: 'A',
      x: 100,
      y: 100,
      priority: 1,
      left: 90,
      top: 90,
      width: 13,
      height: 17.55,
      scale: 1,
    }])

    assert.equal(result.count, 1)
    assert.ok(Math.abs(result.vertices[GLYPH_STRIDE] - result.vertices[0] - 13) < 1e-9)
    const expectedHeight = 46 / 2 * 13 / 17
    assert.ok(
      Math.abs(result.vertices[2 * GLYPH_STRIDE + 1] - result.vertices[1] - expectedHeight) < 1e-9,
    )
  })
})

test('renderer places glyphs using whole-string shaped offsets', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    runtime.atlas.layout = (text) => Array.from(
      text,
      (char, index) => ({ char, x: index * 30 }),
    )
    const result = runtime.buildGlyphVertices([{
      id: 'label',
      text: 'AV',
      x: 100,
      y: 100,
      priority: 1,
      left: 90,
      top: 90,
      width: 26,
      height: 17.55,
      scale: 1,
    }])

    const secondGlyphLeft = result.vertices[QUAD_VERTICES * GLYPH_STRIDE]
    const expectedOffset = 30 / 2 * 13 / 17
    assert.equal(result.count, 2)
    assert.ok(
      Math.abs(secondGlyphLeft - 90 - expectedOffset) < 1e-9,
    )
  })
})

test('renderer uses one run quad for combining text', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    runtime.atlas.run = mockRun
    const result = runtime.buildGlyphVertices([{
      id: 'combining',
      text: 'A\u0301V',
      x: 100,
      y: 100,
      priority: 1,
      left: 90,
      top: 90,
      width: 28,
      height: 17.55,
      scale: 1,
    }])

    assert.equal(result.count, 1)
    assert.ok(Math.abs(result.vertices[2] - 0.1) < 1e-9)
  })
})

test('renderer prefers shaped runs for ordinary labels', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    runtime.atlas.run = mockRun
    const result = runtime.buildGlyphVertices([{
      id: 'street',
      text: 'Boulevard',
      x: 100,
      y: 100,
      priority: 1,
      left: 90,
      top: 90,
      width: 58.2,
      height: 17.55,
      scale: 1,
    }])

    assert.equal(result.count, 1)
    assert.ok(Math.abs(result.vertices[2] - 0.1) < 1e-9)
  })
})

test('renderer rotates simple glyphs along a curved path', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    const result = runtime.buildGlyphVertices([{
      id: 'curved-road',
      text: 'ABC',
      x: 200,
      y: 100,
      priority: 1,
      left: 180.5,
      top: 91.225,
      width: 39,
      height: 17.55,
      scale: 1,
      path: [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 200, y: 200 },
      ],
    }])

    assert.equal(result.count, 3)
    assert.ok(
      Math.abs(result.vertices[(2 * QUAD_VERTICES + 1) * GLYPH_STRIDE] - result.vertices[2 * QUAD_VERTICES * GLYPH_STRIDE]) < 1e-9,
    )
    assert.ok(Math.abs(
      result.vertices[(2 * QUAD_VERTICES + 1) * GLYPH_STRIDE + 1] - result.vertices[2 * QUAD_VERTICES * GLYPH_STRIDE + 1] - 13,
    ) < 1e-9)
  })
})

test('renderer keeps shaped runs straight on complex-script paths', () => {
  withMockRenderer((renderer) => {
    const runtime = configureMockAtlas(renderer)
    runtime.atlas.run = mockRun
    const result = runtime.buildGlyphVertices([{
      id: 'arabic-road',
      text: '\u0627\u0644\u0639\u0631\u0628\u064a\u0629',
      x: 200,
      y: 100,
      priority: 1,
      left: 180,
      top: 91,
      width: 40,
      height: 17.55,
      scale: 1,
      path: [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 200, y: 200 },
      ],
    }])

    assert.equal(result.count, 1)
    assert.ok(Math.abs(result.vertices[2] - 0.1) < 1e-9)
  })
})

function configureMockAtlas(renderer: WebGL2Renderer): MockRendererRuntime {
  const runtime = renderer as unknown as MockRendererRuntime
  runtime.atlas.fontSizeCss = 17
  runtime.atlas.lineHeightCss = 22.95
  runtime.atlas.ascentCss = 16
  runtime.atlas.descentCss = 4.5
  runtime.atlas.pixelRatio = 2
  runtime.atlas.glyph = (char) => ({
    char,
    u0: 0,
    v0: 0,
    u1: 0.1,
    v1: 0.1,
    width: 34,
    height: 46,
    advance: 34,
    offsetX: 0,
    offsetY: 0,
  })
  runtime.atlas.layout = (text) => Array.from(
    text,
    (char, index) => ({ char, x: index * 34 }),
  )
  runtime.atlas.run = () => null
  return runtime
}

function mockRun(
  text: string,
): ReturnType<MockRendererRuntime['atlas']['run']> {
  return {
    text,
    u0: 0.1,
    v0: 0.2,
    u1: 0.3,
    v1: 0.4,
    width: 56,
    height: 46,
    advance: 42,
    offsetX: -7,
    offsetY: -7,
  }
}

function withMockRenderer(
  run: (renderer: WebGL2Renderer) => void,
): void {
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        const context = createCanvasContext()
        return {
          width: 0,
          height: 0,
          getContext: () => context,
        }
      },
    },
  })

  try {
    const canvas = {
      width: 1,
      height: 1,
      style: {},
      getContext: (type: string) =>
        type === 'webgl2' ? createWebGL2Context() : null,
    }
    run(new WebGL2Renderer(
      canvas as unknown as HTMLCanvasElement,
      { pixelRatio: 2 },
    ))
  } finally {
    if (previousDocument) {
      Object.defineProperty(globalThis, 'document', previousDocument)
    } else {
      delete (globalThis as { document?: unknown }).document
    }
  }
}

function createCanvasContext(): Record<string, unknown> {
  const context: Record<string, unknown> = {
    measureText() {
      return {
        width: 10,
        fontBoundingBoxAscent: 18,
        fontBoundingBoxDescent: 4,
        actualBoundingBoxAscent: 13,
        actualBoundingBoxDescent: 2,
      }
    },
  }
  for (const name of [
    'arc', 'beginPath', 'bezierCurveTo', 'clearRect', 'closePath',
    'drawImage', 'fill', 'fillRect', 'fillText', 'lineTo', 'moveTo',
    'quadraticCurveTo', 'restore', 'roundRect', 'save', 'stroke',
    'translate',
  ]) {
    context[name] = () => undefined
  }
  return context
}

function createWebGL2Context(): Record<string, unknown> {
  const gl: Record<string, unknown> = {
    BLEND: 1,
    SRC_ALPHA: 2,
    ONE_MINUS_SRC_ALPHA: 3,
    ARRAY_BUFFER: 4,
    TEXTURE_2D: 5,
    TEXTURE0: 6,
    RGBA: 7,
    UNSIGNED_BYTE: 8,
    LINEAR: 9,
    TEXTURE_MIN_FILTER: 10,
    TEXTURE_MAG_FILTER: 11,
    TEXTURE_WRAP_S: 12,
    TEXTURE_WRAP_T: 13,
    CLAMP_TO_EDGE: 14,
    VERTEX_SHADER: 15,
    FRAGMENT_SHADER: 16,
    COMPILE_STATUS: 17,
    LINK_STATUS: 18,
    COLOR_BUFFER_BIT: 19,
    TRIANGLES: 20,
    POINTS: 21,
  }
  const noop = () => undefined
  for (const name of [
    'attachShader', 'bindBuffer', 'bindTexture', 'blendFunc',
    'compileShader', 'deleteShader', 'disable', 'enable',
    'linkProgram', 'shaderSource', 'texImage2D', 'texParameteri',
    'uniform1i', 'uniform2f', 'uniform3f', 'uniform4f', 'useProgram',
    'viewport',
  ]) {
    gl[name] = noop
  }
  gl.createShader = () => ({})
  gl.createProgram = () => ({})
  gl.createBuffer = () => ({})
  gl.createTexture = () => ({})
  gl.getShaderParameter = () => true
  gl.getProgramParameter = () => true
  gl.getShaderInfoLog = () => ''
  gl.getProgramInfoLog = () => ''
  gl.getUniformLocation = () => ({})
  return gl
}
