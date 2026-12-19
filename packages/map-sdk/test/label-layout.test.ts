import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutLabels } from '../src/text/label-layout.ts'

const measure = (text: string) => text.length * 10
const options = {
  viewportWidth: 400,
  viewportHeight: 300,
  lineHeight: 16,
  padding: 2,
}

test('an offscreen duplicate cannot suppress a visible name', () => {
  const result = layoutLabels([
    { id: 'outside', text: 'Monaco', x: -300, y: 60, priority: 0 },
    { id: 'inside', text: 'Monaco', x: 90, y: 60, priority: 1 },
  ], measure, options)
  assert.deepEqual(result.map(row => row.id), ['inside'])
})

test('higher priority label wins a collision', () => {
  const labels = layoutLabels([
    { id: 'b', text: '次要', x: 100, y: 100, priority: 20 },
    { id: 'a', text: '主要', x: 100, y: 100, priority: 1 },
  ], measure, options)
  assert.equal(labels[0].id, 'a')
  assert.equal(labels[0].left, 90)
  assert.equal(labels[0].top, 80)
  assertNoOverlap(labels)
})

test('non-overlapping labels are all placed', () => {
  const labels = layoutLabels([
    { id: 'a', text: 'A', x: 40, y: 60, priority: 1 },
    { id: 'b', text: 'B', x: 300, y: 60, priority: 2 },
  ], measure, options)
  assert.equal(labels.length, 2)
})

test('duplicate text keeps only the first candidate', () => {
  const labels = layoutLabels([
    { id: 'a', text: 'Monaco', x: 80, y: 100, priority: 1 },
    { id: 'b', text: ' monaco ', x: 300, y: 100, priority: 2 },
  ], measure, options)
  assert.equal(labels.length, 1)
  assert.equal(labels[0].id, 'a')
})

test('labels outside the viewport are dropped', () => {
  const labels = layoutLabels([
    { id: 'a', text: '边缘', x: -200, y: -200, priority: 1 },
  ], measure, options)
  assert.equal(labels.length, 0)
})

test('labels near an edge shift inside the viewport', () => {
  const labels = layoutLabels([
    { id: 'a', text: '边缘', x: 2, y: 40, priority: 1 },
  ], measure, options)
  assert.equal(labels.length, 1)
  assert.ok(labels[0].left >= 0)
  assert.ok(labels[0].left + labels[0].width <= options.viewportWidth)
})

test('max labels caps the result', () => {
  const inputs = Array.from({ length: 20 }, (_, index) => ({
    id: `label-${index}`,
    text: `L${index}`,
    x: 20 + index * 18,
    y: 40 + (index % 2) * 30,
    priority: index,
  }))
  const labels = layoutLabels(inputs, measure, {
    ...options,
    maxLabels: 3,
  })
  assert.equal(labels.length, 3)
})

test('label scale enlarges both measured width and line height', () => {
  const labels = layoutLabels([{
    id: 'capital',
    text: 'Monaco',
    x: 200,
    y: 150,
    priority: 1,
    scale: 1.5,
  }], (text, scale = 1) => text.length * 10 * scale, options)
  assert.equal(labels.length, 1)
  assert.equal(labels[0].width, 90)
  assert.equal(labels[0].height, 24)
  assert.equal(labels[0].scale, 1.5)
})

test('rotated labels reserve their rotated screen bounds', () => {
  const labels = layoutLabels([{
    id: 'road',
    text: 'Road',
    x: 150,
    y: 120,
    priority: 1,
    rotation: 45,
  }], measure, options)
  assert.equal(labels.length, 1)
  const label = labels[0]
  assert.ok(label)
  assert.equal(label.rotation, 45)
  assert.ok(label.boxWidth !== undefined)
  assert.ok(label.boxHeight !== undefined)
  assert.ok(Math.abs(label.boxWidth - (40 + 16) / Math.sqrt(2)) < 1e-9)
  assert.ok(label.boxHeight > label.height)
})

test('rotated line labels center on their path anchor', () => {
  const labels = layoutLabels([{
    id: 'road',
    text: 'Road',
    x: 150,
    y: 120,
    priority: 1,
    rotation: 45,
    placement: 'center',
  }], measure, options)
  assert.equal(labels.length, 1)
  const label = labels[0]
  assert.ok(label)
  assert.equal(label.placement, 'center')
  assert.ok(Math.abs(label.left + label.width / 2 - 150) < 1e-9)
  assert.ok(Math.abs(label.top + label.height / 2 - 120) < 1e-9)
})

test('curved path labels expose their actual screen bounds', () => {
  const labels = layoutLabels([{
    id: 'curved-road',
    text: 'Road',
    x: 200,
    y: 100,
    priority: 1,
    path: [
      { x: 100, y: 100 },
      { x: 200, y: 100 },
      { x: 200, y: 200 },
    ],
  }], measure, options)
  assert.equal(labels.length, 1)
  const label = labels[0]
  assert.ok(label)
  assert.deepEqual(label.bounds, {
    left: 180,
    top: 92,
    width: 28,
    height: 28,
  })
})

test('curved labels are dropped when the path cannot cover their width', () => {
  const labels = layoutLabels([{
    id: 'short-path',
    text: 'Too long for path',
    x: 25,
    y: 100,
    priority: 1,
    path: [{ x: 0, y: 100 }, { x: 50, y: 100 }],
  }], measure, options)
  assert.equal(labels.length, 0)
})

test('curved bounds block labels that miss the central rectangle', () => {
  const labels = layoutLabels([
    {
      id: 'curved-road',
      text: 'Road',
      x: 200,
      y: 100,
      priority: 2,
      path: [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 200, y: 200 },
      ],
    },
    {
      id: 'poi',
      text: 'X',
      x: 200,
      y: 110,
      priority: 1,
    },
  ], measure, options)
  assert.deepEqual(labels.map((label) => label.id), ['poi'])
})

test('padding prevents labels that are merely adjacent', () => {
  const labels = layoutLabels([
    { id: 'a', text: 'AA', x: 100, y: 100, priority: 1 },
    { id: 'b', text: 'BB', x: 120, y: 100, priority: 2 },
  ], measure, options)
  assert.equal(labels.length, 2)
  assertNoOverlap(labels)
})

function assertNoOverlap(
  labels: Array<{ left: number; top: number; width: number; height: number }>,
): void {
  for (let left = 0; left < labels.length; left += 1) {
    for (let right = left + 1; right < labels.length; right += 1) {
      const a = labels[left]
      const b = labels[right]
      const overlap = a.left < b.left + b.width
        && a.left + a.width > b.left
        && a.top < b.top + b.height
        && a.top + a.height > b.top
      assert.equal(overlap, false, `${left}/${right} 重叠`)
    }
  }
}
