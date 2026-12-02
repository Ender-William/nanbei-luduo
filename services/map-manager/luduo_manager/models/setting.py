"""系统设置模型（SP-16.3 界面设置层，D0-16）。

键值 JSON 存储：向导产物与常规设置页读写同一份数据
（FR-28 业务规则：无隐藏配置）。机密字段不落本表明文，
一律经 SecretBox 加密后存密文（app/security/secret_box.py）。
"""

from datetime import datetime, timezone

from sqlalchemy import JSON, DateTime, String
from sqlalchemy.orm import Mapped, mapped_column

from luduo_manager.db import Base


class SystemSetting(Base):
    """界面设置层键值项（配置三级体系中优先级最高）。"""

    __tablename__ = "system_settings"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )
