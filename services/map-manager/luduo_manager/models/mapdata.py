"""矢量区域包下载任务模型。"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    Index,
    String,
    Text,
)
from sqlalchemy.orm import Mapped, mapped_column

from luduo_manager.db import Base

PULL_QUEUED = "queued"
PULL_DOWNLOADING = "downloading"
PULL_PAUSED = "paused"
PULL_APPLIED = "applied"
PULL_FAILED = "failed"
PULL_STATUSES = (
    PULL_QUEUED,
    PULL_DOWNLOADING,
    PULL_PAUSED,
    PULL_APPLIED,
    PULL_FAILED,
)


class VectorPackagePullJob(Base):
    """一个持久化矢量包下载任务。

    已安装包仍以运行时目录为准；本表只保存下载来源、进度和控制状态。
    """

    __tablename__ = "vector_package_pull_jobs"
    __table_args__ = (
        CheckConstraint(
            "status IN ('queued','downloading','paused','applied','failed')",
            name="ck_vector_package_pull_jobs_status",
        ),
        Index(
            "ix_vector_package_pull_jobs_status",
            "status",
            "created_at",
        ),
        Index(
            "ix_vector_package_pull_jobs_region",
            "region_code",
            "status",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    region_code: Mapped[str] = mapped_column(String(32), nullable=False)
    region_name: Mapped[str] = mapped_column(String(128), nullable=False)
    package_version: Mapped[str] = mapped_column(String(64), nullable=False)
    source_url: Mapped[str] = mapped_column(Text, nullable=False)
    expected_checksum: Mapped[str | None] = mapped_column(
        String(64), nullable=True
    )
    status: Mapped[str] = mapped_column(
        String(16), default=PULL_QUEUED, nullable=False
    )
    downloaded_bytes: Mapped[int] = mapped_column(
        BigInteger, default=0, nullable=False
    )
    total_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_by: Mapped[str] = mapped_column(String(64), nullable=False)
    installed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    scheduled_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(timezone.utc),
        nullable=False,
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )
