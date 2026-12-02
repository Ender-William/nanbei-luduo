import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import vtpbf from 'vt-pbf'

test('extract_mbtiles releases SQLite before atomic activation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pseudos-extract-'))
  try {
    const input = join(dir, 'input.mbtiles')
    const output = join(dir, 'XX')
    const tile = Buffer.from(vtpbf({
      layers: {
        place: {
          name: 'place',
          version: 2,
          extent: 4096,
          length: 1,
          feature: () => ({
            id: 1,
            type: 1,
            properties: { name: 'Test' },
            loadGeometry: () => [[{ x: 1, y: 1 }]],
          }),
        },
      },
    }))
    const db = new DatabaseSync(input)
    db.exec(`
      CREATE TABLE metadata (name TEXT, value TEXT);
      CREATE TABLE tiles_shallow (
        zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER,
        tile_data_id INTEGER, PRIMARY KEY (zoom_level, tile_column, tile_row)
      ) WITHOUT ROWID;
      CREATE TABLE tiles_data (
        tile_data_id INTEGER PRIMARY KEY, tile_data BLOB
      );
      CREATE VIEW tiles AS
        SELECT tiles_shallow.zoom_level AS zoom_level,
               tiles_shallow.tile_column AS tile_column,
               tiles_shallow.tile_row AS tile_row,
               tiles_data.tile_data AS tile_data
        FROM tiles_shallow
        JOIN tiles_data ON tiles_shallow.tile_data_id = tiles_data.tile_data_id;
      INSERT INTO metadata VALUES
        ('bounds', '0,0,1,1'), ('minzoom', '0'), ('maxzoom', '0');
      INSERT INTO tiles_shallow VALUES (0, 0, 0, 1);
    `)
    db.prepare('INSERT INTO tiles_data VALUES (1, ?)').run(tile)
    db.close()

    const python = process.platform === 'win32' ? 'python' : 'python3'
    const script = join(
      import.meta.dirname,
      '..',
      'tools',
      'extract_mbtiles.py',
    )
    const argv = [
      script,
      '--mbtiles', input,
      '--out', output,
      '--region-code', 'XX',
      '--region-name', 'Test',
      '--version', 'test',
    ]
    const wrapper = [
      'import gc, runpy, sys',
      'gc.disable()',
      `sys.argv = ${JSON.stringify(argv)}`,
      "runpy.run_path(sys.argv[0], run_name='__main__')",
    ].join('\n')
    const result = spawnSync(python, ['-c', wrapper], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(output, 'manifest.json')))
    assert.ok(existsSync(join(output, 'tiles', '0', '0', '0.mvt')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
