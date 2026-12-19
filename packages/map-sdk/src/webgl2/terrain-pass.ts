/** 在标注之前把已渲染的底图贴到高程曲面。仅在倾斜且有数据时占用纹理。 */
import type { TerrainSurface } from '../core/terrain-surface.ts'

export const TERRAIN_VERTEX = `#version 300 es
layout(location = 0) in vec4 a_surface;
out highp vec2 v_uv;
out highp float v_light;
void main() {
  gl_Position = vec4(a_surface.x * 2.0 - 1.0, 1.0 - a_surface.z * 2.0, 0.0, 1.0);
  v_uv = vec2(a_surface.x, 1.0 - a_surface.y);
  v_light = a_surface.w;
}`

export const TERRAIN_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_map;
in highp vec2 v_uv;
in highp float v_light;
out vec4 color;
void main() {
  vec4 pixel = texture(u_map, v_uv);
  color = vec4(pixel.rgb * v_light, pixel.a);
}`

export class TerrainPass {
  private readonly gl: WebGL2RenderingContext
  private readonly program: WebGLProgram
  private readonly texture: WebGLTexture
  private readonly vao: WebGLVertexArrayObject
  private readonly vertices: WebGLBuffer
  private readonly indices: WebGLBuffer
  private last?: TerrainSurface
  private width = 0
  private height = 0

  constructor(gl: WebGL2RenderingContext, program: WebGLProgram, texture: WebGLTexture) {
    const vao = gl.createVertexArray(), vertices = gl.createBuffer(), indices = gl.createBuffer()
    if (!vao || !vertices || !indices) {
      gl.deleteVertexArray(vao)
      gl.deleteBuffer(vertices)
      gl.deleteBuffer(indices)
      gl.deleteProgram(program)
      gl.deleteTexture(texture)
      throw new Error('无法分配地形绘制缓冲')
    }
    this.gl = gl
    this.program = program
    this.texture = texture
    this.vao = vao
    this.vertices = vertices
    this.indices = indices
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)
  }

  private capture(): void {
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    if (this.width !== gl.drawingBufferWidth || this.height !== gl.drawingBufferHeight) {
      this.width = gl.drawingBufferWidth
      this.height = gl.drawingBufferHeight
      // 普通底图使用不含 alpha 通道的默认帧缓冲，复制目标也必须兼容 RGB。
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, this.width, this.height, 0, gl.RGB, gl.UNSIGNED_BYTE, null)
    }
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, this.width, this.height)
  }

  draw(surface: TerrainSurface): void {
    const gl = this.gl
    this.capture()
    gl.useProgram(this.program)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(this.vao)
    if (surface !== this.last) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vertices)
      gl.bufferData(gl.ARRAY_BUFFER, surface.vertices, gl.DYNAMIC_DRAW)
      if (surface.cols !== this.last?.cols || surface.rows !== this.last?.rows) {
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, surface.indices, gl.STATIC_DRAW)
      }
      this.last = surface
    }
    gl.drawElements(gl.TRIANGLES, surface.indices.length, gl.UNSIGNED_SHORT, 0)
    gl.bindVertexArray(null)
    gl.enable(gl.BLEND)
  }

  destroy(): void {
    const gl = this.gl
    gl.deleteVertexArray(this.vao)
    gl.deleteBuffer(this.vertices)
    gl.deleteBuffer(this.indices)
    gl.deleteTexture(this.texture)
    gl.deleteProgram(this.program)
    this.last = undefined
  }
}
