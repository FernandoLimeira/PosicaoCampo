"""Chuva da Produção Agrícola: o mesmo motor da Chuva CTT (``models/field_rain.py``) com outra origem.

- Locais de medição: as frentes da Produção (``production_service_fronts``) ligadas à unidade, nos
  setores lançados em Frentes e serviços (``production_daily_entries``) no dia de referência. Frente
  sem lançamento no dia: o lançamento mais recente dela nos 3 dias anteriores. Uma frente em vários
  setores no mesmo dia gera um local por setor (chave ``<id da frente>@<setor>``). Sem Usina.
- Turnos A, B e C e acumulado dos 3 dias anteriores. Polo SP: volume por frente e setor,
  com aviso para volumes diferentes no mesmo setor e turno.
- Polo MS (RBR e PST): volume único por unidade, seção e turno. O setor de cada frente
  continua visível, com a fazenda correspondente na Base de Setores.
- Filtro por grupo de produção: cada local traz o grupo da frente; com um grupo escolhido, a tela e o
  lançamento mostram só as frentes dele e o salvamento grava só elas (os outros grupos continuam).
- Situação da frente (bolinha na tela): a do lançamento de Frentes e serviços do dia usado.
- Frentes removidas saem do quadro do dia, mas podem ser conferidas nos dias anteriores
  em que havia posição ou chuva registrada.
- Dados separados do CTT: tabela ``production_rain_records``.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from .field_rain import (
    ACCUMULATION_DAYS,
    _volume,
    current_shift_index,
    REPORT_UNIT_ORDER,
    RainScope,
    SECTION_UNITS,
    _clean_sector,
    _write_rain_measurements,
    field_rain_board,
    field_rain_report,
    field_rain_shift_form,
    save_field_rain_shift,
    shift_from_index,
)
from ..services.front_identifiers import natural_key
from .production_rain_points import rain_point_locations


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
    show_removed: bool = False

    def display_area(self, unit: str, area: str) -> str:
        if unit in SECTION_UNITS:
            sector, separator, section = area.partition("/")
            if separator:
                # As chaves históricas da Produção continuam na ordem setor/seção.
                return f"{section}/{sector}"
        return area

    def locked_section(self, unit: str, area: str) -> str:
        return area.partition("/")[2].strip() if unit in SECTION_UNITS else ""

    def allows_partial_entries(self, unit: str, *, historical: bool) -> bool:
        return historical or unit in SECTION_UNITS

    def locations(self, conn, unit: str, reference: int, *,
                  history_before: int | None = None) -> list[dict[str, Any]]:
        """Posição do dia ou a mais recente em 3 dias; em dia anterior, inclui os vínculos da época."""
        reference_date, letter = shift_from_index(reference)
        historical_day = history_before is not None and reference_date < shift_from_index(history_before)[0]
        start = (date.fromisoformat(reference_date) - timedelta(days=ACCUMULATION_DAYS)).isoformat()
        rows = conn.execute(
            """
            SELECT e.service_front_id, e.user_item_id, f.name, e.work_date, e.sector, e.section, e.status,
                   s.name AS status_name, s.style_key
            FROM production_daily_entries e
            JOIN production_service_fronts f ON f.id = e.service_front_id
            LEFT JOIN production_statuses s ON s.code = e.status
            LEFT JOIN production_service_front_units fu ON fu.service_front_id = f.id AND fu.unit_code = e.unit_code
            LEFT JOIN production_user_items ui ON ui.id = e.user_item_id
            WHERE e.unit_code = ? AND e.work_date BETWEEN ? AND ?
              AND (
                  (? AND e.work_date = ?)
                  OR (f.is_active = 1 AND fu.service_front_id IS NOT NULL AND (
                      (ui.is_active = 1 AND ui.unit_code = e.unit_code AND ui.service_front_id = e.service_front_id)
                      -- Um lançamento legado sem vínculo só define locais atuais quando a frente
                      -- ainda não tem itens gerenciados na unidade.
                      OR (e.user_item_id IS NULL AND NOT EXISTS (
                          SELECT 1 FROM production_user_items managed
                          WHERE managed.unit_code = e.unit_code AND managed.service_front_id = e.service_front_id
                      ))
                  ))
              )
            ORDER BY e.work_date DESC, e.updated_at DESC, e.id DESC
            """,
            (unit, start, reference_date, historical_day, reference_date),
        ).fetchall()
        pair = unit in SECTION_UNITS
        rows = [row for row in rows if str(row["sector"] or "").strip() and (not pair or str(row["section"] or "").strip())]
        latest: dict[tuple[int, int | None], str] = {}
        locations: dict[str, dict[str, Any]] = {}
        for row in rows:
            # No MS, atualizar um par da frente mantém os demais itens ativos no quadro.
            item = (row["service_front_id"], row["user_item_id"] if pair else None)
            if row["work_date"] != latest.setdefault(item, row["work_date"]):
                continue
            try:
                sector = _clean_sector(row["sector"])
            except ValueError:
                sector = str(row["sector"] or "").strip()
            if pair:  # O par identifica a posição da frente. A seção identifica a medição.
                sector = f"{sector}/{str(row['section'] or '').strip()}"
            key = f"{row['service_front_id']}@{sector}"
            status = str(row["status_name"] or row["status"] or "").strip()
            locations.setdefault(key, {"key": key, "label": str(row["name"] or "").strip(), "sector": sector,
                                       "status": {"label": status, "group": row["style_key"] or "waiting"} if status else None})
        if historical_day:
            # Uma correção de posição no próprio dia pode ter substituído o setor do lançamento diário.
            # Mantém editáveis os setores que já tinham chuva naquele turno.
            recorded_areas = {}
            for row in conn.execute(
                """SELECT location_key FROM production_rain_records
                   WHERE unit_code = ? AND work_date = ? AND shift = ?""", (unit, reference_date, letter),
            ):
                key = row["location_key"]
                front_id, area = _key_parts(key)
                if key not in locations and front_id is not None and area and (not pair or self.locked_section(unit, area)):
                    recorded_areas[key] = area
            for key, label in self.labels(conn, unit, recorded_areas).items():
                locations[key] = {"key": key, "label": label, "sector": recorded_areas[key], "status": None}
        fronts = sorted(locations.values(), key=lambda item: self.sort_key(item["key"], item["label"]))
        return fronts + rain_point_locations(conn, unit, reference,
                                            historical=history_before is not None and reference < history_before)

    def labels(self, conn, unit: str, keys) -> dict[str, str]:
        ids = {front for front, _ in map(_key_parts, keys) if front is not None}
        names = {}
        if ids:
            placeholders = ",".join("?" for _ in ids)
            names = {row["id"]: row["name"] for row in conn.execute(
                f"SELECT id, name FROM production_service_fronts WHERE id IN ({placeholders})", tuple(ids))}
        return {key: names.get(_key_parts(key)[0], "Frente removida") for key in keys}

    def groups(self, conn) -> list[dict[str, Any]]:
        return [{"id": row["id"], "name": row["name"]} for row in conn.execute(
            "SELECT id, name FROM production_groups WHERE is_active = 1 ORDER BY position, name")]

    def location_groups(self, conn, unit: str, keys) -> dict[str, int]:
        ids = {front for front, _ in map(_key_parts, keys) if front is not None}
        if not ids:
            return {}
        placeholders = ",".join("?" for _ in ids)
        group_by_front = {row["id"]: row["group_id"] for row in conn.execute(
            f"SELECT id, group_id FROM production_service_fronts WHERE id IN ({placeholders})", tuple(ids))}
        return {key: group_by_front[front] for key in keys
                if (front := _key_parts(key)[0]) is not None and front in group_by_front}

    def normalize_key(self, raw_key: str) -> str:
        return str(raw_key or "").strip()

    def sort_key(self, key: str, label: str = "") -> tuple:
        return (natural_key(label), natural_key(_key_parts(key)[1]))


PRODUCTION_RAIN_SCOPE = ProductionRainScope()


def record_entry_rains(conn, unit: str, readings, user_id: int, now: int) -> None:
    """Chuva opcional informada ao adicionar frentes, no turno atual."""
    day, letter = shift_from_index(current_shift_index(now))
    rows = []
    for front_id, sector, section, volume in readings:
        try:
            area = _clean_sector(sector)
        except ValueError:
            area = str(sector or "").strip()
        if unit in SECTION_UNITS:
            if not str(section or "").strip():
                raise ValueError(f"Informe a seção do setor {area} para lançar a chuva.")
            area = f"{area}/{str(section).strip()}"
        label = PRODUCTION_RAIN_SCOPE.display_area(unit, area).replace("/", " / ")
        rows.append((unit, day, letter, f"{front_id}@{area}", area, _volume(volume, f"setor {label}"), user_id, now))
    _write_rain_measurements(conn, PRODUCTION_RAIN_SCOPE, unit, rows)


def production_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_board(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def production_rain_report(work_date: Any = None, shift: Any = None, *, units=REPORT_UNIT_ORDER, now=None) -> dict[str, Any]:
    return field_rain_report(work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE, units=tuple(units))


def production_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_shift_form(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def save_production_rain_shift(payload: Any, user_id: int, *, now=None) -> dict[str, Any]:
    return save_field_rain_shift(payload, user_id, now=now, scope=PRODUCTION_RAIN_SCOPE)
