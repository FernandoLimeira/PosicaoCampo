"""Paginação opcional de listagens."""
from dataclasses import dataclass


@dataclass(frozen=True)
class PageRequest:
    number: int
    size: int

    def __post_init__(self):
        if self.number < 1 or not 1 <= self.size <= 50:
            raise ValueError("Paginação inválida.")

    def window(self, total: int) -> tuple[slice, dict[str, int]]:
        page = min(self.number, max(1, (total + self.size - 1) // self.size))
        start = (page - 1) * self.size
        return slice(start, start + self.size), {"page": page, "page_size": self.size, "filtered_total": total}

    def fetch(self, conn, query: str, count_query: str):
        conn.execute("BEGIN")
        window, metadata = self.window(conn.execute(count_query).fetchone()[0])
        rows = conn.execute(f"{query} LIMIT ? OFFSET ?", (self.size, window.start)).fetchall()
        return rows, metadata
