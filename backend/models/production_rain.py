"""Chuva da Produção Agrícola: o mesmo motor da Chuva CTT (``models/field_rain.py``) com outra origem.

- Locais de medição: as frentes da Produção (``production_service_fronts``) ligadas à unidade, nos
  setores lançados em Frentes e serviços (``production_daily_entries``) no dia de referência. Frente
  sem lançamento no dia: o lançamento mais recente dela nos 3 dias anteriores. Uma frente em vários
  setores no mesmo dia gera um local por setor (chave ``<id da frente>@<setor>``). Sem Usina.
- Regras iguais às do CTT: só o volume é lançado, turnos A, B e C, acumulado dos 3 dias anteriores,
  a chuva é do setor (mesmo setor = mesmo volume; valores diferentes geram alerta de inconsistência).
- Polo MS (RBR e PST): o local de medição é o par **seção + setor** do lançamento ("67614/1",
  exibido "Seção / Setor"): só dividem a chuva frentes no mesmo par. A chave passa a ser
  ``<id da frente>@<setor>/<seção>`` e a fazenda vem da Base de Setores pelo par setor/seção.
- Dados separados do CTT: tabela ``production_rain_records``.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from .field_rain import (
    ACCUMULATION_DAYS,
    REPORT_UNIT_ORDER,
    RainScope,
    SECTION_UNITS,
    _clean_sector,
    field_rain_board,
    field_rain_report,
    field_rain_shift_form,
    save_field_rain_shift,
    shift_from_index,
)
from ..services.front_identifiers import natural_key



def _key_parts(key: str) -> tuple[int | None, str]:
    front, _, sector = str(key or "").partition("@")
    return (int(front) if front.isdecimal() else None), sector


@dataclass(frozen=True)
class ProductionRainScope(RainScope):
    table: str = "production_rain_records"
    has_mill: bool = False
    empty_title: str = "SEM FRENTES"
    empty_text: str = "Nenhuma frente lançada em Frentes e serviços nos últimos 3 dias."
    empty_caption: str = "Sem lançamentos de frentes"
    source_phrase: str = "nos lançamentos de Frentes e serviços"
    empty_error: str = "não tem frentes lançadas em Frentes e serviços nos últimos 3 dias."

    def locations(self, conn, unit: str, reference: int) -> list[dict[str, Any]]:
        """Frentes ativas da unidade nos setores do lançamento do dia (ou o mais recente em 3 dias)."""
        reference_date, _ = shift_from_index(reference)
        start = (date.fromisoformat(reference_date) - timedelta(days=ACCUMULATION_DAYS)).isoformat()
        rows = conn.execute(
            """
            SELECT e.service_front_id, f.name, e.work_date, e.sector, e.section
            FROM production_daily_entries e
            JOIN production_service_fronts f ON f.id = e.service_front_id
            JOIN production_service_front_units fu ON fu.service_front_id = f.id AND fu.unit_code = e.unit_code
            WHERE e.unit_code = ? AND e.work_date BETWEEN ? AND ? AND f.is_active = 1
            """,
            (unit, start, reference_date),
        ).fetchall()
        pair = unit in SECTION_UNITS
        rows = [row for row in rows if str(row["sector"] or "").strip() and (not pair or str(row["section"] or "").strip())]
        latest: dict[int, str] = {}
        for row in rows:
            latest[row["service_front_id"]] = max(latest.get(row["service_front_id"], ""), row["work_date"])
        locations: dict[str, dict[str, Any]] = {}
        for row in rows:
            if row["work_date"] != latest[row["service_front_id"]]:
                continue
            try:
                sector = _clean_sector(row["sector"])
            except ValueError:
                sector = str(row["sector"] or "").strip()
            if pair:  # Polo MS: seção + setor identificam o local de medição.
                sector = f"{sector}/{str(row['section'] or '').strip()}"
            key = f"{row['service_front_id']}@{sector}"
            locations.setdefault(key, {"key": key, "label": str(row["name"] or "").strip(), "sector": sector, "status": None})
        return sorted(locations.values(), key=lambda item: self.sort_key(item["key"], item["label"]))

    def labels(self, conn, unit: str, keys) -> dict[str, str]:
        ids = {front for front, _ in map(_key_parts, keys) if front is not None}
        names = {}
        if ids:
            placeholders = ",".join("?" for _ in ids)
            names = {row["id"]: row["name"] for row in conn.execute(
                f"SELECT id, name FROM production_service_fronts WHERE id IN ({placeholders})", tuple(ids))}
        return {key: names.get(_key_parts(key)[0], "Frente removida") for key in keys}

    def normalize_key(self, raw_key: str) -> str:
        return str(raw_key or "").strip()

    def sort_key(self, key: str, label: str = "") -> tuple:
        return (natural_key(label), natural_key(_key_parts(key)[1]))


PRODUCTION_RAIN_SCOPE = ProductionRainScope()


def production_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_board(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def production_rain_report(work_date: Any = None, shift: Any = None, *, units=REPORT_UNIT_ORDER, now=None) -> dict[str, Any]:
    return field_rain_report(work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE, units=tuple(units))


def production_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_shift_form(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def save_production_rain_shift(payload: Any, user_id: int, *, now=None) -> dict[str, Any]:
    return save_field_rain_shift(payload, user_id, now=now, scope=PRODUCTION_RAIN_SCOPE)
