"""Chuva da Produção Agrícola: o mesmo motor da Chuva CTT (``models/field_rain.py``) com outra origem.

- Locais de medição: as frentes da Produção (``production_service_fronts``) ligadas à unidade, nos
  setores lançados em Frentes e serviços (``production_daily_entries``) no dia de referência. Frente
  sem lançamento no dia: o lançamento mais recente dela nos 3 dias anteriores. Uma frente em vários
  setores no mesmo dia gera um local por setor (chave ``<id da frente>@<setor>``). Sem Usina.
- Regras iguais às do CTT: só o volume é lançado, turnos A, B e C, acumulado dos 3 dias anteriores,
  a chuva é do setor (mesmo setor = mesmo volume; valores diferentes geram alerta de inconsistência).
- Polo MS (RBR e PST): o local de medição é o par **seção + setor** do lançamento ("67614/1",
  exibido "Seção / Setor"): só dividem a chuva frentes no mesmo par. A chave passa a ser
  ``<id da frente>@<seção>/<setor>`` (campos ``sector``/``section`` do lançamento, no formato da
  Base de Setores) e a fazenda vem da Base de Setores pelo par.
- Filtro por grupo de produção: cada local traz o grupo da frente; com um grupo escolhido, a tela e o
  lançamento mostram só as frentes dele e o salvamento grava só elas (os outros grupos continuam), sem
  deixar volumes diferentes no mesmo setor entre grupos.
- Situação da frente (bolinha na tela): a do lançamento de Frentes e serviços do dia usado.
- Frente removida de Frentes e serviços (item desativado) sai da chuva: não aparece na tela nem no
  lançamento. Os lançamentos de chuva dela ficam na base e só contam no setor quando nenhuma frente
  ativa lançou aquele setor no turno; relançar o turno não os apaga nem é bloqueado por eles.
- Dados separados do CTT: tabela ``production_rain_records``.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from .field_rain import (
    ACCUMULATION_DAYS,
    _shift_payload,
    _volume,
    current_shift_index,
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

    def locations(self, conn, unit: str, reference: int, *, historical: bool = False) -> list[dict[str, Any]]:
        """Frentes ativas da unidade nos setores do lançamento do dia (ou o mais recente em 3 dias)."""
        reference_date, _ = shift_from_index(reference)
        start = (date.fromisoformat(reference_date) - timedelta(days=ACCUMULATION_DAYS)).isoformat()
        rows = conn.execute(
            """
            SELECT e.service_front_id, e.user_item_id, f.name, e.work_date, e.sector, e.section, e.status,
                   s.name AS status_name, s.style_key
            FROM production_daily_entries e
            JOIN production_service_fronts f ON f.id = e.service_front_id
            LEFT JOIN production_statuses s ON s.code = e.status
            JOIN production_service_front_units fu ON fu.service_front_id = f.id AND fu.unit_code = e.unit_code
            LEFT JOIN production_user_items ui ON ui.id = e.user_item_id
            WHERE e.unit_code = ? AND e.work_date BETWEEN ? AND ? AND f.is_active = 1
              AND (
                  (ui.is_active = 1 AND ui.unit_code = e.unit_code AND ui.service_front_id = e.service_front_id)
                  -- Um lançamento legado sem vínculo só define locais quando a frente ainda não
                  -- tem itens gerenciados na unidade. Itens removidos continuam como histórico.
                  OR (e.user_item_id IS NULL AND NOT EXISTS (
                      SELECT 1 FROM production_user_items managed
                      WHERE managed.unit_code = e.unit_code AND managed.service_front_id = e.service_front_id
                  ))
              )
            ORDER BY e.work_date DESC, e.updated_at DESC, e.id DESC
            """,
            (unit, start, reference_date),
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
            if pair:  # Polo MS: seção + setor identificam o local de medição.
                sector = f"{sector}/{str(row['section'] or '').strip()}"
            key = f"{row['service_front_id']}@{sector}"
            status = str(row["status_name"] or row["status"] or "").strip()
            locations.setdefault(key, {"key": key, "label": str(row["name"] or "").strip(), "sector": sector,
                                       "status": {"label": status, "group": row["style_key"] or "waiting"} if status else None})
        fronts = sorted(locations.values(), key=lambda item: self.sort_key(item["key"], item["label"]))
        return fronts + rain_point_locations(conn, unit, reference, historical=historical)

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


def record_entry_rain(conn, unit: str, front_id: int, sector: str, section: str, volume: Any,
                      user_id: int, now: int) -> None:
    """Chuva informada no "Adicionar frente" de Frentes e serviços: turno atual, setor da frente.

    Mesma regra da tela da Chuva: o volume é do setor (Polo MS: par seção/setor), então não pode
    divergir do que outra frente ativa já lançou no mesmo setor e turno. Grava ou substitui só o
    lançamento desta frente nesse setor.
    """
    index = current_shift_index(now)
    day, letter = shift_from_index(index)
    try:
        area = _clean_sector(sector)
    except ValueError:
        area = str(sector or "").strip()
    if unit in SECTION_UNITS:
        if not str(section or "").strip():
            raise ValueError(f"Informe a seção do setor {area} para lançar a chuva.")
        area = f"{area}/{str(section).strip()}"
    key = f"{front_id}@{area}"
    label = PRODUCTION_RAIN_SCOPE.display_area(unit, area).replace("/", " / ")
    mm = _volume(volume, f"setor {label}")
    current = {item["key"] for item in PRODUCTION_RAIN_SCOPE.locations(conn, unit, index)}
    for row in conn.execute(
        """SELECT location_key, volume_mm FROM production_rain_records
           WHERE unit_code = ? AND work_date = ? AND shift = ? AND sector = ? COLLATE NOCASE AND location_key <> ?""",
        (unit, day, letter, area, key),
    ):
        if row["location_key"] in current and float(row["volume_mm"]) != mm:
            raise ValueError(f"O setor {label} já tem {float(row['volume_mm']):g} mm no turno {_shift_payload(index)['label']} "
                             "lançados por outra frente. A chuva é do setor: informe o mesmo volume.")
    conn.execute(
        """INSERT INTO production_rain_records
           (unit_code, work_date, shift, location_key, sector, volume_mm, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(unit_code, work_date, shift, location_key) DO UPDATE SET
               sector = excluded.sector, volume_mm = excluded.volume_mm,
               updated_by = excluded.updated_by, updated_at = excluded.updated_at""",
        (unit, day, letter, key, area, mm, user_id, now),
    )


def production_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_board(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def production_rain_report(work_date: Any = None, shift: Any = None, *, units=REPORT_UNIT_ORDER, now=None) -> dict[str, Any]:
    return field_rain_report(work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE, units=tuple(units))


def production_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now=None) -> dict[str, Any]:
    return field_rain_shift_form(unit, work_date, shift, now=now, scope=PRODUCTION_RAIN_SCOPE)


def save_production_rain_shift(payload: Any, user_id: int, *, now=None) -> dict[str, Any]:
    return save_field_rain_shift(payload, user_id, now=now, scope=PRODUCTION_RAIN_SCOPE)
