"""Pseudos 本地矢量地图数据服务客户端。"""

from luduo_manager.mapdata.client import (
    ResourcePayload,
    MapDataError,
    MapDataRequestError,
    MapDataUpstreamError,
    MapDataVersionError,
    TilePayload,
    fetch_vector_tile,
    fetch_map_sprite,
    fetch_map_font,
    fetch_map_font_manifest,
    fetch_package_feature,
    search_package,
)
from luduo_manager.mapdata.packages import (
    VectorPackageError,
    delete_installed,
    import_zip,
    list_installed,
)

__all__ = [
    "MapDataError",
    "ResourcePayload",
    "MapDataRequestError",
    "MapDataUpstreamError",
    "MapDataVersionError",
    "TilePayload",
    "fetch_vector_tile",
    "fetch_map_sprite",
    "fetch_map_font",
    "fetch_map_font_manifest",
    "fetch_package_feature",
    "search_package",
    "VectorPackageError",
    "delete_installed",
    "import_zip",
    "list_installed",
]
