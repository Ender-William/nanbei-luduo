"""验证 OSM 关系、断点、主题筛选和站点属性，输入均为测试生成。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import extract_routes as routes  # noqa: E402


def relation(identifier, mode, members, **extra):
    return SimpleNamespace(id=identifier, tags={"type": "route", "route": mode, **extra},
                           members=[SimpleNamespace(type=t, ref=i, role=r) for t, i, r in members])


class RouteExtractionTest(unittest.TestCase):
    def test_same_way_can_belong_to_different_routes_without_duplicate_members(self):
        ways = [("w", 7, ""), ("w", 7, ""), ("w", 8, "platform")]
        index = routes.RouteIndex()
        index.add(relation(1, "hiking", ways, network="iwn", ref="GR"))
        index.add(relation(2, "bicycle", ways, network="lcn"))
        index.add(relation(3, "bus", ways))
        index.add(relation(4, "proposed", ways))
        self.assertEqual(set(index.ways), {7})
        self.assertEqual([r["route_id"] for r in index.ways[7]], [1, 2])
        self.assertEqual([r["layer"] for r in index.ways[7]], ["hiking_routes", "cycling_routes"])
        self.assertEqual(index.ways[7][0]["ref"], "GR")

    def test_missing_nodes_never_join_distant_ways_across_an_extract_boundary(self):
        positions = {1: (1, 1), 2: (2, 2), 4: (4, 4), 5: (5, 5), 7: (7, 7)}
        self.assertEqual(list(routes.segments([1, 2, 2, 3, 4, 5, 6, 7], positions)),
                         [[(1, 1), (2, 2)], [(4, 4), (5, 5)]])

    def test_transit_keeps_rail_modes_separate_and_only_collects_actual_stops(self):
        index = routes.RouteIndex()
        members = [("n", 9, "stop"), ("n", 10, "via"), ("w", 2, "backward")]
        for number, mode in enumerate(("tram", "train", "subway")):
            index.add(relation(number, mode, members, colour="#b60020", operator="Transit"))
        self.assertEqual(set(index.stops), {9})
        self.assertEqual([r["route"] for r in index.stops[9]], ["tram", "train", "subway"])
        self.assertEqual(index.ways[2][0]["colour"], "#b60020")

    def test_date_line_crossings_split_at_the_same_latitude_in_both_directions(self):
        for direction in [1, -1]:
            a, b = (179 * direction, 5), (-179 * direction, 7)
            parts = list(routes.segments([1, 2], {1: a, 2: b}))
            self.assertEqual(parts, [[a, (180 * direction, 6)], [(-180 * direction, 6), b]])

    def test_proposed_routes_do_not_create_an_available_layer(self):
        index = routes.RouteIndex()
        index.add(relation(1, "subway", [("w", 42, "")], state="proposed"))
        self.assertFalse(index.ways)

    @unittest.skipUnless(routes.osmium, "安装 requirements-build.txt 后运行真实 OSM XML 验收")
    def test_xml_to_route_stream_including_station_and_surface(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "input.osm"
            target = Path(folder) / "output.geojsonl"
            source.write_text(XML, encoding="utf-8")
            counts = routes.extract(source, target)
            rows = [json.loads(line) for line in target.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(counts, {"cycling_routes": 1, "transit": 2})
            station = next(row for row in rows if row["geometry"]["type"] == "Point")
            self.assertEqual(station["properties"]["name"], "中央站")
            self.assertEqual(station["properties"]["station"], "subway")
            line = next(row for row in rows if row["properties"]["route"] == "bicycle")
            self.assertEqual(line["properties"]["surface"], "asphalt")
            self.assertEqual(line["geometry"]["coordinates"], [[1, 2], [2, 3]])
            with self.assertRaises(FileExistsError):
                routes.extract(source, target)


XML = """<osm version="0.6" generator="nanbei-test">
  <node id="1" lon="1" lat="2"><tag k="name" v="中央站"/></node>
  <node id="2" lon="2" lat="3"/>
  <way id="5"><nd ref="1"/><nd ref="2"/><tag k="surface" v="asphalt"/></way>
  <relation id="7"><member type="way" ref="5" role=""/>
    <tag k="type" v="route"/><tag k="route" v="bicycle"/></relation>
  <relation id="8"><member type="node" ref="1" role="stop"/><member type="way" ref="5" role=""/>
    <tag k="type" v="route"/><tag k="route" v="subway"/><tag k="ref" v="3"/></relation>
</osm>"""
