"""Cadastro e locais de medição dos pontos fixos de chuva da Produção."""
import sqlite3

from .field_rain import _unit, shift_from_index
from .production.access import _require_configure
from .production.common import _clean_text
from .storage import connection
from ..services.front_identifiers import natural_key


def list_rain_points(unit: str | tuple[str, ...], user_id: int) -> list[dict]:
    units = tuple(_unit(code) for code in (unit if isinstance(unit, tuple) else (unit,)))
    placeholders = ",".join("?" for _ in units)
    with connection() as conn:
        _require_configure(conn, user_id)
        rows = conn.execute(
            "SELECT id, unit_code, name, kind, farm, is_active, version "
            f"FROM production_rain_points WHERE unit_code IN ({placeholders}) ORDER BY unit_code, is_active DESC, name, id",
            units,
        )
        return [{**dict(row), "is_active": bool(row["is_active"])} for row in rows]


def save_rain_point(payload: dict, user_id: int) -> dict:
    unit = _unit(payload.get("unit"))
    name = _clean_text(payload.get("name"), "o nome do ponto", 80, required=True)
    kind = _clean_text(payload["kind"], "o tipo do ponto", 40, required=True) if "kind" in payload else None
    farm = _clean_text(payload["farm"], "a fazenda", 160) if "farm" in payload else None
    active = payload.get("is_active")
    if "is_active" in payload and type(active) is not bool:
        raise ValueError("Situação do ponto inválida.")
    point_id = payload.get("id")
    version = payload.get("version")
    if point_id is not None and (type(point_id) is not int or point_id < 1 or type(version) is not int or version < 1):
        raise ValueError("Identificação do ponto inválida.")

    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _require_configure(conn, user_id)
        try:
            if point_id is None:
                conn.execute(
                    "INSERT INTO production_rain_points (unit_code, name, kind, farm, is_active) VALUES (?, ?, ?, ?, ?)",
                    (unit, name, kind or "Ponto fixo", farm or "", active if active is not None else True),
                )
            else:
                changed = conn.execute(
                    """UPDATE production_rain_points
                       SET name=?, kind=COALESCE(?,kind), farm=COALESCE(?,farm),
                           is_active=COALESCE(?,is_active), version=version+1
                       WHERE id=? AND unit_code=? AND version=?""",
                    (name, kind, farm, active, point_id, unit, version),
                ).rowcount
                if not changed:
                    raise ValueError("O ponto não pertence a esta unidade ou foi alterado. Reabra o cadastro.")
        except sqlite3.IntegrityError as exc:
            raise ValueError("Já existe um ponto com esse nome nesta unidade.") from exc
    return {"ok": True}


def rain_point_locations(conn, unit: str, reference: int, *, historical: bool) -> list[dict]:
    day, shift = shift_from_index(reference)
    rows = conn.execute(
        """SELECT p.id, p.name, p.kind, p.farm FROM production_rain_points p
           WHERE p.unit_code=? AND (p.is_active=1 OR (? AND EXISTS (
               SELECT 1 FROM production_rain_records r
               WHERE r.unit_code=p.unit_code AND r.work_date=? AND r.shift<=?
                 AND r.location_key='point:' || p.id
           )))""",
        (unit, historical, day, shift),
    )
    return [{"key": f"point:{row['id']}", "label": row["name"], "sector": "",
             "farm": row["farm"], "point_type": row["kind"]}
            for row in sorted(rows, key=lambda row: (natural_key(row["name"]), row["id"]))]
