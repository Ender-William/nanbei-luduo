import assert from 'node:assert/strict'
import test from 'node:test'

import {
  mergeAddressRecords,
  normalizeAddress,
} from '../tools/search-addresses.mjs'

const PLACE = {
  id: 'place-1',
  name: 'Monaco',
  aliases: [],
  category: 'tourism',
  address: '',
  lon: 7.42,
  lat: 43.73,
  layer: 'place',
  source_class: 'city',
  rank: 6,
}

test('address records are normalized and merged after places', () => {
  const merged = mergeAddressRecords([PLACE], [{
    id: 'address-node-1',
    name: '11 Rue Grimaldi',
    address: '11 Rue Grimaldi',
    aliases: ['Rue Grimaldi', 'Monaco'],
    lon: 7.425,
    lat: 43.735,
  }])
  assert.equal(merged.length, 2)
  assert.equal(merged[0].layer, 'place')
  assert.deepEqual(merged[1], {
    id: 'address-node-1',
    name: '11 Rue Grimaldi',
    aliases: ['Rue Grimaldi', 'Monaco'],
    category: 'other',
    address: '11 Rue Grimaldi',
    lon: 7.425,
    lat: 43.735,
    layer: 'address',
    source_class: 'address',
    rank: 0,
  })
})

test('duplicate and invalid addresses are ignored', () => {
  const merged = mergeAddressRecords([PLACE], [
    {
      name: '11 Rue Grimaldi',
      lon: 7.425,
      lat: 43.735,
    },
    {
      name: '11 Rue Grimaldi',
      lon: 7.425,
      lat: 43.735,
    },
    {
      name: 'Broken',
      lon: 200,
      lat: 43.7,
    },
    null,
  ])
  assert.equal(merged.length, 2)
  assert.equal(merged[1].name, '11 Rue Grimaldi')
})

test('address normalization rejects missing names and invalid coordinates', () => {
  assert.equal(normalizeAddress({ lon: 7, lat: 43 }), null)
  assert.equal(normalizeAddress({
    name: 'X',
    lon: Number.NaN,
    lat: 43,
  }), null)
})
