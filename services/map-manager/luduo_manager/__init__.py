"""按需加载管理 HTTP 服务，离线包校验不依赖 Flask 和数据库 ORM。"""
from importlib import import_module

__all__ = ["create_app"]


def __getattr__(name: str):
    if name == "create_app":
        return import_module(".app", __name__).create_app
    raise AttributeError(name)
