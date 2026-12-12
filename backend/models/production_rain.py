"""Chuva da Produção Agrícola: o mesmo motor da Chuva CTT (``models/field_rain.py``) com outra origem.

- Locais de medição: as frentes da Produção (``production_service_fronts``) ligadas à unidade, nos
  setores lançados em Frentes e serviços (``production_daily_entries``) no dia de referência. Frente
  sem lançamento no dia: o lançamento mais recente dela nos 3 dias anteriores. Uma frente em vários
  setores no mesmo dia gera um local por setor (chave ``<id da frente>@<setor>``). Sem Usina.
- Turnos A, B e C e acumulado dos 3 dias anteriores. Polo SP: volume por frente e setor,
  com aviso para volumes diferentes no mesmo setor e turno.
- Polo MS (RBR e PST): volume único por unidade, seção e turno. O acumulado usa o
  par setor/seção registrado no lançamento, com a fazenda correspondente na Base de Setores.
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
    _rain_measurement_context,
    _section_reading_key,
    _shift_records,
    _write_rain_measurements,
    field_rain_board,
    field_rain_report,
    field_rain_shift_form,
    save_field_rain_shift,
    shift_from_index,
    shift_index,
)
from .module_access import module_access_from_conn
from ..services.front_identifiers import natural_key
from .production_rain_points import rain_point_locations


def _key_parts(key: str) -> tuple[int | None, str]:
    front, _, sector = str(key or "").partition("@")
    return (int(front) if front.isdecimal() else None), sector


def _production_area(sector: str, section: str = "") -> str:
    try:
        area = _clean_sector(sector)
    except ValueError:
        area = str(sector or "").strip()
    return f"{area}/{section}" if section else area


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
    partial_entries: bool = True

    def display_area(self, unit: str, area: str) -> str:
        if unit in SECTION_UNITS:
            sector, separator, section = area.partition("/")
            if separator:
                # As chaves históricas da Produção continuam na ordem setor/seção.
                return f"{section}/{sector}"
        return area

    def locked_section(self, unit: str, area: str) -> str:
        return area.partition("/")[2].strip() if unit in SECTION_UNITS else ""

    def uses_current_launch_sectors(self, unit: str) -> bool:
        return unit == "NRD"

    def write_measurements(self, conn, unit: str, rows, locations) -> None:
        rows = list(rows)
        section_slots = _write_rain_measurements(conn, self, unit, rows)
        if not section_slots:
            return

        locations_by_section = {}
        positions = {(item["key"], item["sector"]) for item in locations}
        positions.update((row[3], row[4]) for row in rows)
        for key, area in positions:
            if section := self.locked_section(unit, area):
                locations_by_section.setdefault(_section_reading_key(section), set()).add(key)

        # A primeira medição fixa os locais do turno. Corrigir o volume não move a chuva
        # antiga se a posição das frentes já mudou.
        day, letter = rows[0][1:3]
        saved_sections = {row["section_key"] for row in conn.execute(
            """SELECT DISTINCT section_key FROM production_rain_section_locations
               WHERE unit_code = ? AND work_date = ? AND shift = ?""", (unit, day, letter)
        )}
        conn.executemany(
            """INSERT INTO production_rain_section_locations(unit_code, work_date, shift, section_key, location_key)
               VALUES (?, ?, ?, ?, ?)""",
            ((unit, day, letter, key, location)
             for day, letter, key in section_slots if key not in saved_sections
             for location in locations_by_section[key]),
        )

    def section_areas(self, conn, unit: str, section_readings, records) -> dict[tuple[str, int], set[str]]:
        dates = [shift_from_index(index)[0] for _, index in section_readings]
        start, end = min(dates), max(dates)
        areas = {}
        for row in conn.execute(
            """SELECT work_date, shift, section_key, location_key FROM production_rain_section_locations
               WHERE unit_code = ? AND work_date BETWEEN ? AND ?""", (unit, start, end)
        ):
            slot = (row["section_key"], shift_index(row["work_date"], row["shift"]))
            areas.setdefault(slot, set()).add(_key_parts(row["location_key"])[1].casefold())

        # Os primeiros lançamentos por seção ainda não tinham vínculo com as posições.
        # Usa o par registrado na chuva antiga ou a posição do próprio dia, se ela
        # já existia quando a chuva foi gravada.
        missing = section_readings.keys() - areas.keys()
        if not missing:
            return areas
        for record in records:
            slot = (_section_reading_key(self.locked_section(unit, record["sector"])), record["index"])
            if slot in missing:
                areas.setdefault(slot, set()).add(record["sector"].casefold())
        by_day = {}
        for slot in missing:
            key, index = slot
            by_day.setdefault((shift_from_index(index)[0], key), []).append(slot)
        for row in conn.execute(
            """SELECT work_date, sector, section, updated_at FROM production_daily_entries
               WHERE unit_code = ? AND work_date BETWEEN ? AND ? AND sector <> '' AND section <> ''""",
            (unit, start, end),
        ):
            section = row["section"].strip()
            slots = by_day.get((row["work_date"], _section_reading_key(section)), ())
            for slot in slots:
                if row["updated_at"] <= section_readings[slot]["updated_at"]:
                    area = _production_area(row["sector"], section)
                    areas.setdefault(slot, set()).add(area.casefold())
        return areas

    def locations(self, conn, unit: str, reference: int, *,
                  history_before: int | None = None, exact_date: bool = False,
                  include_earlier_shifts: bool = False) -> list[dict[str, Any]]:
        """Posição do dia ou a mais recente em 3 dias; em dia anterior, inclui os vínculos da época."""
        reference_date, letter = shift_from_index(reference)
        historical_day = history_before is not None and reference_date < shift_from_index(history_before)[0]
        start = reference_date if exact_date else (
            date.fromisoformat(reference_date) - timedelta(days=ACCUMULATION_DAYS)
        ).isoformat()
        rows = conn.execute(
            """
            SELECT e.service_front_id, e.user_item_id, f.name, e.service_name, e.group_name,
                   e.work_date, e.sector, e.section, e.status,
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
            sector = _production_area(row["sector"], str(row["section"] or "").strip() if pair else "")
            key = f"{row['service_front_id']}@{sector}"
            status = str(row["status_name"] or row["status"] or "").strip()
            label = (row["service_name"] or row["name"]) if exact_date else row["name"]
            locations.setdefault(key, {"key": key, "label": str(label or "").strip(), "sector": sector,
                                       "status": {"label": status, "group": row["style_key"] or "waiting"} if status else None,
                                       **({"reference_group": row["group_name"]} if exact_date else {})})
        if historical_day:
            # O quadro e a emissão mostram o dia até a referência. O popup edita só um turno.
            operator = "<=" if include_earlier_shifts else "="
            recorded_areas = {}
            for row in conn.execute(
                f"""SELECT location_key FROM production_rain_records
                   WHERE unit_code = ? AND work_date = ? AND shift {operator} ?
                   UNION
                   SELECT location_key FROM production_rain_section_locations
                   WHERE unit_code = ? AND work_date = ? AND shift {operator} ?""",
                (unit, reference_date, letter) * 2,
            ):
                key = row["location_key"]
                front_id, area = _key_parts(key)
                if key not in locations and front_id is not None and area and (not pair or self.locked_section(unit, area)):
                    recorded_areas[key] = area
            for key, label in self.labels(conn, unit, recorded_areas).items():
                locations[key] = {"key": key, "label": label, "sector": recorded_areas[key], "status": None,
                                  "recorded_position": True}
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


def record_entry_rains(conn, unit: str, readings, user_id: int, now: int, *,
                       role: str, rain_context: Any) -> dict[str, str]:
    """Grava chuva da planilha ou da frente na mesma transação do apontamento."""
    from .production.entries import ProductionItemConflict

    modules = module_access_from_conn(conn, user_id, role=role, schema="auth.")
    if not modules["production_rain"]["edit"]:
        raise PermissionError("Sua conta não tem permissão para lançar chuva na Produção Agrícola.")
    index = current_shift_index(now)
    day, letter = shift_from_index(index)
    recorded = _shift_records(conn, PRODUCTION_RAIN_SCOPE, unit, day, letter)
    if rain_context != _rain_measurement_context(unit, day, letter, recorded):
        raise ProductionItemConflict("A chuva ou o turno mudou desde que a tela foi aberta. "
                                     "Confira a medição em Lançar chuva antes de salvar.")

    rows = []
    for front_id, sector, section, volume in readings:
        section = str(section or "").strip() if unit in SECTION_UNITS else ""
        if unit in SECTION_UNITS and not section:
            raise ValueError(f"Informe a seção do setor {_production_area(sector)} para lançar a chuva.")
        area = _production_area(sector, section)
        label = PRODUCTION_RAIN_SCOPE.display_area(unit, area).replace("/", " / ")
        rows.append((unit, day, letter, f"{front_id}@{area}", area, _volume(volume, f"setor {label}"), user_id, now))
    locations = PRODUCTION_RAIN_SCOPE.locations(conn, unit, index) if unit in SECTION_UNITS else ()
    PRODUCTION_RAIN_SCOPE.write_measurements(conn, unit, rows, locations)
    saved = _shift_records(conn, PRODUCTION_RAIN_SCOPE, unit, day, letter)
    return _rain_measurement_context(unit, day, letter, saved)


def production_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_board(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def production_rain_report(work_date: Any = None, shift: Any = None, *, units=REPORT_UNIT_ORDER, now=None) -> dict[str, Any]:
    return field_rain_report(work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE, units=tuple(units))


def production_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_shift_form(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def save_production_rain_shift(payload: Any, user_id: int, *, now=None) -> dict[str, Any]:
    return save_field_rain_shift(payload, user_id, now=now, scope=PRODUCTION_RAIN_SCOPE)
