"""Chuva CTT: volume de chuva por turno (A, B e C) e acumulado de 3 dias por local de medição.

Regras do informativo (modelo "Informativo de chuva" do CTT):

- Locais de medição: a Usina da unidade e as frentes da Posição de Campo (linhas
  ``[frente, setor, ...]`` de ``units.data_json``). A fazenda vem da Base de Setores pelo
  setor. Na tela só se lança o volume (mm): frente, setor e fazenda não são digitados.
  A Usina é um ponto de medição fixo, sem setor.
- Cada lançamento grava o volume da frente no setor atual (em branco = 0).
  Relançar o mesmo turno substitui o anterior.
- Acumulado de 3 dias = os 3 dias completos anteriores ao dia de referência (turnos A, B e
  C). O dia atual não entra: com referência em 10/12 TB, soma 07/12, 08/12 e 09/12; o dia 10
  entra no dia seguinte. As colunas do informativo são os turnos do dia atual até o turno
  de referência (A: só TA; B: TA e TB; C: TA, TB e TC), com o turno de referência destacado.
  A tela e o informativo usam a medição própria da frente no setor exibido. Na falta dela, usam a
  referência do setor quando as medições do turno concordam. O setor antigo fica no histórico.
- O filtro de referência do quadro usa a posição registrada no dia escolhido.
- Unidade sem frentes na Posição de Campo está em entressafra.
- Volumes diferentes no mesmo setor e turno geram um aviso de conferência.
- O mesmo motor atende a Chuva da Produção Agrícola (``models/production_rain.py``): muda só a
  origem dos locais (``RainScope``) e a tabela, sem Usina.
- Turno de referência padrão: o último turno lançado nos 3 dias até agora; sem lançamento,
  o turno atual (horário de Brasília, ``services.operational_shifts``).
- Quadro da Produção: a referência automática usa somente os turnos do dia atual.
- Os registros não são apagados: qualquer turno anterior pode ser consultado como referência.
"""
from __future__ import annotations

import json
import math
import re
import time
from datetime import date
from dataclasses import dataclass
from hashlib import sha256
from typing import Any

from .constants import ALLOWED_UNIT_CODES, SECTION_POLE_UNITS, UNIT_DEFINITIONS
from .field_statuses import custom_field_statuses
from .sectors import _normalize_sector_code
from .storage import connection, validate_actor
from .units import _decode_unit, _unit_position_snapshot
from ..services.field_status import field_status
from ..services.front_identifiers import natural_key, position_front_key, position_front_sort_key
from ..services.operational_shifts import shift_at, shift_period

SHIFTS = ("A", "B", "C")
ACCUMULATION_DAYS = 3  # Dias completos anteriores ao dia de referência.
# position_front_key nunca gera maiúsculas: a chave da Usina não colide com uma frente.
MILL_KEY = "USINA"
MAX_VOLUME_MM = 500.0
MAX_LOCATIONS = 150
REPORT_UNIT_ORDER = ("PPT", "NRD", "RBR", "PST")  # Ordem do modelo (grade 2 × 2).
_ISO_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


# ---------------------------------------------------------------------------
# Turnos
# ---------------------------------------------------------------------------
def _now(now: int | float | None) -> int:
    return int(time.time() if now is None else now)


def shift_index(work_date: str, shift: str) -> int:
    """Turnos numerados em sequência: (dia, A) < (dia, B) < (dia, C) < (dia seguinte, A)."""
    return date.fromisoformat(work_date).toordinal() * 3 + SHIFTS.index(shift)


def shift_from_index(index: int) -> tuple[str, str]:
    day, position = divmod(index, 3)
    return date.fromordinal(day).isoformat(), SHIFTS[position]


def shift_label(index: int) -> str:
    """Rótulo curto do modelo: "10/12 TB"."""
    work_date, shift = shift_from_index(index)
    return f"{work_date[8:10]}/{work_date[5:7]} T{shift}"


def _shift_payload(index: int, reference: int | None = None) -> dict[str, Any]:
    work_date, shift = shift_from_index(index)
    payload = {"date": work_date, "shift": shift, "label": shift_label(index)}
    if reference is not None:
        payload["is_reference"] = index == reference
    return payload


def window_bounds(reference: int) -> tuple[int, int]:
    """Início da janela (turno A de 3 dias antes) e último turno do acumulado (C da véspera)."""
    day = reference // 3
    return (day - ACCUMULATION_DAYS) * 3, day * 3 - 1


def day_columns(reference: int) -> list[int]:
    """Colunas do informativo: turnos do dia de referência até ele (B → TA e TB; nunca o seguinte)."""
    return list(range(reference // 3 * 3, reference + 1))


def current_shift_index(now: int | float | None = None) -> int:
    current = shift_at(_now(now))
    return shift_index(current["work_date"], current["shift"])


# ---------------------------------------------------------------------------
# Validação e rótulos
# ---------------------------------------------------------------------------
def _unit(value: Any) -> str:
    unit = str(value or "").strip().upper()
    if unit not in ALLOWED_UNIT_CODES:
        raise ValueError("Unidade inválida.")
    return unit


def _work_date(value: Any) -> str:
    text = str(value or "").strip()
    if not _ISO_DATE.fullmatch(text):
        raise ValueError("Data do turno inválida.")
    try:
        parsed = date.fromisoformat(text)
    except ValueError as exc:
        raise ValueError("Data do turno inválida.") from exc
    if parsed.year < 2020:
        raise ValueError("Data do turno inválida.")
    return text


def _shift(value: Any) -> str:
    shift = str(value or "").strip().upper()
    if shift not in SHIFTS:
        raise ValueError("Turno inválido: use A, B ou C.")
    return shift


def _requested_index(work_date: Any, shift: Any, current: int, message: str) -> int:
    index = shift_index(_work_date(work_date), _shift(shift))
    if index > current:
        raise ValueError(message)
    return index


def _clean_sector(value: Any) -> str:
    text = str(value or "").strip()
    return _normalize_sector_code(text) if text else ""


def _volume(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"Volume de chuva inválido em {label}.")
    if value < 0:
        raise ValueError(f"Volume de chuva inválido em {label}.")
    if value > MAX_VOLUME_MM:
        raise ValueError(f"Volume de {label} acima de {MAX_VOLUME_MM:g} mm: confira o valor.")
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"Volume de chuva inválido em {label}.")
    return round(number, 1)


def unit_title(unit: str) -> str:
    """Nome da unidade como no modelo: "Paraguaçu Paulista"."""
    return UNIT_DEFINITIONS[unit]["name"].title()


def location_label(unit: str, key: str) -> str:
    """Rótulo do modelo: "Usina", "Frente 04"; em NRD as frentes 13–22 são as equipes 3–12.

    A chave gravada continua sendo a da Posição de Campo (ver docs/padrao-frentes-chuva.md):
    só o rótulo exibido muda.
    """
    if key == MILL_KEY:
        return "Usina"
    if key.isdecimal():
        number = int(key)
        if unit == "NRD" and 13 <= number <= 22:
            return f"Equipe {number - 10}"
        return f"Frente {number:02d}"
    return f"Frente {key.upper()}"


def _location_sort_key(key: str) -> tuple:
    return (0,) if key == MILL_KEY else (1, *position_front_sort_key(key))


def _mill_farm(unit: str) -> str:
    return f"Cocal {unit_title(unit)}"


# ---------------------------------------------------------------------------
# Módulo (escopo): origem dos locais, tabela e textos. CTT por padrão; Produção em production_rain.py.
# ---------------------------------------------------------------------------
# Polo MS: a seção agrupa vários setores, então a chuva é medida pelo par seção + setor.
SECTION_UNITS = SECTION_POLE_UNITS


@dataclass(frozen=True)
class RainScope:
    table: str = "field_rain_records"
    has_mill: bool = True
    board_reference_today: bool = False
    empty_title: str = "ENTRESSAFRA"
    empty_text: str = "Frentes recolhidas. Chuva volta a ser informada na retomada da safra."
    empty_caption: str = "Safra encerrada"
    source_phrase: str = "na Posição de Campo"
    empty_error: str = "está em entressafra: não há frentes na Posição de Campo."
    # Locais que saíram (CTT: frente fora da Posição de Campo) continuam no quadro e no lançamento.
    # Produção: frente removida de Frentes e serviços some da chuva; os lançamentos ficam na base.
    show_removed: bool = True
    partial_entries: bool = False

    def locations(self, conn, unit: str, reference: int, *,
                  history_before: int | None = None, exact_date: bool = False,
                  include_earlier_shifts: bool = False) -> list[dict[str, Any]]:
        """Locais atuais: frentes da Posição de Campo (``key``, ``label``, ``sector``, ``status``).

        Polo MS: o local é o par seção/setor ("67614/1"), com o setor preenchido na Posição de Campo
        (sem ele, o escolhido na Sacarose). Frente sem setor fica só com a seção e marcada
        ``missing_section`` (o lançamento é bloqueado).
        """
        historical_day = exact_date and history_before is not None and reference // 3 < history_before // 3
        position_day = shift_from_index(reference)[0] if historical_day else None
        pair = self.area(unit) == "setor/seção"
        sections = _position_sections(conn, unit) if pair and not historical_day else {}
        result = []
        for front in _position_fronts(conn, unit, position_day):
            sector, missing = front["sector"], False
            if pair:
                position = sections.get(front["key"])
                section = front["ms_sector"] or (
                    position[1] if position and position[0].casefold() == sector.casefold() else "")
                if sector and section:
                    sector = f"{sector}/{section}"
                missing = bool(sector) and not section
            result.append({"key": front["key"], "label": location_label(unit, front["key"]), "sector": sector,
                           "status": front["status"], "missing_section": missing})
        return result

    def labels(self, conn, unit: str, keys) -> dict[str, str]:
        return {key: location_label(unit, key) for key in keys}

    def groups(self, conn) -> list[dict[str, Any]]:
        """Grupos para o filtro da tela (Produção: grupos de produção). CTT: sem filtro."""
        return []

    def location_groups(self, conn, unit: str, keys) -> dict[str, int]:
        """Grupo de cada local (chave → id do grupo). CTT: sem grupos."""
        return {}

    def normalize_key(self, raw_key: str) -> str:
        return MILL_KEY if raw_key == MILL_KEY and self.has_mill else position_front_key(raw_key)

    def sort_key(self, key: str, label: str = "") -> tuple:
        return _location_sort_key(key)

    def area(self, unit: str) -> str:
        """Área de medição da unidade: "setor" (Polo SP) ou "setor/seção" (Polo MS: par seção/setor)."""
        return "setor/seção" if unit in SECTION_UNITS else "setor"

    def display_area(self, unit: str, area: str) -> str:
        return area

    def locked_section(self, unit: str, area: str) -> str:
        return ""

    def launch_locations(self, conn, unit: str, index: int, current_index: int, *, historical: bool, recorded):
        if self.has_mill and index < current_index and recorded:
            # No CTT, corrigir um turno encerrado usa os vínculos da medição original.
            return [
                {"key": key, "label": location_label(unit, key), "sector": recorded[key]["sector"],
                 "recorded_position": True}
                for key in sorted(recorded.keys() - {MILL_KEY}, key=self.sort_key)
            ], None
        locations = self.locations(conn, unit, index, history_before=current_index if historical else None)
        if self.show_removed or not historical:
            return locations, None
        roster = self.locations(conn, unit, current_index)
        historical_keys = {item["key"] for item in locations}
        locations += [{**item, "current_only": True} for item in roster
                      if not item.get("point_type") and item["key"] not in historical_keys]
        return locations, roster

    def write_measurements(self, conn, unit: str, rows, locations) -> None:
        _write_rain_measurements(conn, self, unit, rows)

    def section_areas(self, conn, unit: str, section_readings, records) -> dict[tuple[str, int], set[str]]:
        return {}


CTT_SCOPE = RainScope()

SECTION_READING_PREFIX = "section:"


def _section_reading_key(section: str) -> str:
    return SECTION_READING_PREFIX + section.casefold() if section else ""


def _write_rain_measurements(conn, scope: RainScope, unit: str, rows) -> set[tuple[str, str, str]]:
    """Grava uma medição por seção no mesmo dia e turno, quando o escopo exige."""
    measurements = {}
    section_slots = set()
    for row in rows:
        _, day, letter, key, area, volume, user_id, timestamp = row
        if section := scope.locked_section(unit, area):
            key = _section_reading_key(section)
            previous = measurements.get((day, letter, key))
            if previous is not None and previous[5] != volume:
                raise ValueError(f"Informe um único volume de chuva para a seção {section}.")
            row = (unit, day, letter, key, section, volume, user_id, timestamp)
            section_slots.add((day, letter, key))
        measurements[(day, letter, key)] = row
    conn.executemany(
        f"""INSERT INTO {scope.table}
           (unit_code, work_date, shift, location_key, sector, volume_mm, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(unit_code, work_date, shift, location_key) DO UPDATE SET
               sector=excluded.sector, volume_mm=excluded.volume_mm,
               updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
        measurements.values(),
    )
    return section_slots


# Polo MS: o par é exibido como "Seção / Setor" (ex.: 67614 / 1), na ordem gravada ("67614/1").
AREA_LABELS = {"setor": "Setor", "setor/seção": "Seção / Setor"}


def _area_farms(conn, scope: RainScope, unit: str, farms: dict[str, str]) -> dict[str, str]:
    """Fazenda por área de medição: pelo setor (padrão) ou pelo par setor/seção (Base de Setores).

    No par, o setor sozinho continua valendo para a Usina e lançamentos antigos (sem seção).
    """
    return {**farms, **_pair_farms(conn)} if scope.area(unit) == "setor/seção" else farms


def _pair_farms(conn) -> dict[str, str]:
    """Fazenda por par "setor/seção" (chave da Base de Setores)."""
    return {f"{str(row['sector'] or '').strip()}/{str(row['section'] or '').strip()}".casefold(): str(row["description"] or "").strip()
            for row in conn.execute("SELECT sector, section, description FROM sector_base") if str(row["description"] or "").strip()}


# ---------------------------------------------------------------------------
# Leitura: Posição de Campo, Base de Setores e lançamentos
# ---------------------------------------------------------------------------
def _position_fronts(conn, unit: str, position_day: str | None = None) -> list[dict[str, Any]]:
    """Frentes da posição atual ou da última posição registrada no dia consultado."""
    if position_day is None:
        row = conn.execute("SELECT data_json FROM units WHERE code = ?", (unit,)).fetchone()
    else:
        start, _ = shift_period(position_day, "A")
        _, end = shift_period(position_day, "C")
        row = _unit_position_snapshot(conn, unit, end, since=start)
    data = _decode_unit(row) if row else None
    rows = data["rows"] if data and isinstance(data.get("rows"), list) else []
    fronts: dict[str, dict[str, Any]] = {}
    custom = custom_field_statuses(conn)
    for raw in rows:
        if not isinstance(raw, (list, tuple)) or not raw:
            continue
        front = str(raw[0] or "").strip()
        key = position_front_key(front)
        if not key or key in fronts:
            continue
        try:
            sector = _clean_sector(raw[1] if len(raw) > 1 else "")
        except ValueError:
            sector = str(raw[1] or "").strip()
        status = field_status(raw[3], custom) if len(raw) > 3 and str(raw[3] or "").strip() else None
        fronts[key] = {"key": key, "front": front, "sector": sector,
                       # Polo MS: 2ª coluna = seção; setor na 6ª posição da linha.
                       "ms_sector": str(raw[5] or "").strip() if len(raw) > 5 else "",
                       "status": {"label": status["label"], "group": status["group"]} if status else None}
    return sorted(fronts.values(), key=lambda item: position_front_sort_key(item["key"]))


def _position_sections(conn, unit: str) -> dict[str, tuple[str, str]]:
    """Seção e setor de cada frente na Sacarose (dados antigos, de antes do setor na Posição de Campo)."""
    return {position_front_key(row["front"]): (str(row["sector"] or "").strip(), str(row["section"] or "").strip())
            for row in conn.execute("SELECT front, sector, section FROM sacarose_positions WHERE unit_code = ?", (unit,))}


def _farms(conn) -> dict[str, str]:
    """Fazenda por setor (Base de Setores). Setor com várias seções: a primeira com descrição."""
    grouped: dict[str, list[tuple[tuple, str]]] = {}
    for row in conn.execute("SELECT sector, section, description FROM sector_base"):
        description = str(row["description"] or "").strip()
        if description:
            sector = str(row["sector"] or "").strip().casefold()
            grouped.setdefault(sector, []).append((natural_key(row["section"]), description))
    return {sector: min(items)[1] for sector, items in grouped.items()}


def _records(conn, units: tuple[str, ...], start: int, end: int, scope: RainScope = CTT_SCOPE) -> list[dict[str, Any]]:
    """Lançamentos das unidades entre os turnos ``start`` e ``end`` (inclusive)."""
    start_date, _ = shift_from_index(start)
    end_date, _ = shift_from_index(end)
    placeholders = ",".join("?" for _ in units)
    source = scope.table
    if scope.has_mill:
        source = "(SELECT *, 0 AS archived FROM field_rain_records UNION ALL SELECT *, 1 AS archived FROM field_rain_sector_history)"
    rows = conn.execute(
        f"""
        SELECT r.unit_code, r.work_date, r.shift, r.location_key, r.sector, r.volume_mm,
               r.updated_at, users.name AS updated_by_name, {"r.archived" if scope.has_mill else "0"} AS archived
        FROM {source} r
        LEFT JOIN auth.users AS users ON users.id = r.updated_by
        WHERE r.unit_code IN ({placeholders}) AND r.work_date BETWEEN ? AND ?
        """,
        (*units, start_date, end_date),
    ).fetchall()
    records = []
    for row in rows:
        index = shift_index(row["work_date"], row["shift"])
        if start <= index <= end:
            records.append({
                "unit": row["unit_code"], "index": index, "key": row["location_key"],
                "sector": row["sector"] or "", "volume": float(row["volume_mm"]),
                "updated_at": int(row["updated_at"] or 0), "updated_by": row["updated_by_name"] or "-",
                "archived": bool(row["archived"]),
            })
    return records


def _reference(conn, units: tuple[str, ...], work_date: Any, shift: Any, now: int | float | None,
               scope: RainScope = CTT_SCOPE, *, today_only: bool = False) -> tuple[int, bool]:
    current = current_shift_index(now)
    if work_date or shift:
        return _requested_index(work_date, shift, current, "O turno escolhido ainda não começou."), True
    start = day_columns(current)[0] if today_only else window_bounds(current)[0]
    launched = {record["index"] for record in _records(conn, units, start, current, scope)}
    return (max(launched) if launched else current), False


# ---------------------------------------------------------------------------
# Quadro por local de medição
# ---------------------------------------------------------------------------
def _location_view(unit: str, key: str, *, label: str, sector: str, entries: list[dict[str, Any]],
                   sector_volumes: dict[tuple[str, int], float], launched: set[int], farms: dict[str, str],
                   window: list[int], columns: list[int], accumulation_end: int,
                   is_mill: bool, in_position: bool, section_areas: dict[tuple[str, int], set[str]],
                   status: dict[str, str] | None = None, point_type: str = "", point_farm: str = "", section_entries=(),
                   recorded_position: bool = False, scope: RainScope = CTT_SCOPE) -> dict[str, Any]:
    """Volumes e acumulado: medição própria no setor atual, com referência do setor na falta dela.

    Usina: ponto fixo, sem setor; a chuva é sempre a dos lançamentos da própria Usina (inclusive os
    antigos, gravados com qualquer setor).
    """
    if is_mill or point_type:
        volumes = {entry["index"]: entry["volume"] for entry in entries}
    elif sector:
        volumes = {index: sector_volumes[(sector.casefold(), index)] for index in window
                   if (sector.casefold(), index) in sector_volumes}
        # No mesmo setor e turno, um registro atual tem prioridade sobre a cópia histórica.
        for entry in sorted(entries, key=lambda entry: not entry["archived"]):
            if entry["sector"].casefold() == sector.casefold():
                volumes[entry["index"]] = entry["volume"]
    else:  # Local sem setor: só os próprios lançamentos.
        volumes = {entry["index"]: entry["volume"] for entry in entries if not entry["sector"]}
    # O volume do dia é compartilhado por seção nas posições da data. Nas posições
    # recuperadas e nos dias do acumulado, usa os pares registrados em cada turno.
    volumes.update(
        (entry["index"], entry["volume"]) for entry in section_entries
        if (not recorded_position and entry["index"] > accumulation_end)
        or sector.casefold() in section_areas.get((entry["key"], entry["index"]), ())
    )
    previous = [volume for index, volume in volumes.items() if index <= accumulation_end]
    # Setor sem chuva lançada nos 3 dias anteriores (ex.: a frente mudou de setor): acumulado zerado,
    # desde que a unidade tenha lançamentos nesses dias; sem nenhum lançamento, "–".
    launched_before = any(index <= accumulation_end for index in launched)
    accumulated = round(sum(previous), 1) if previous else (0.0 if launched_before else None)
    display_sector = scope.display_area(unit, sector)
    return {
        "key": key,
        "label": label,
        # Usina: nome do setor na Base de Setores (ex.: "PATIO COCAL I"); sem cadastro, "Cocal <unidade>".
        "farm": _mill_farm(unit) if is_mill else (point_farm if point_type else farms.get(display_sector.casefold(), "")),
        "sector": display_sector,
        "is_mill": is_mill,
        **({"point_type": point_type} if point_type else {}),
        "in_position": in_position,
        # Situação da frente na Posição de Campo (bolinha na tela); Usina e frentes fora da posição: None.
        "status": status,
        "values": [volumes.get(index) for index in columns],
        "window_values": [volumes.get(index) for index in window],
        # Só os dias completos anteriores; o dia de referência aparece nas colunas, não no acumulado.
        "accumulated": accumulated,
        "since": None,
        # A frente tem chuva lançada em outro setor dentro da janela (mudou de setor).
        "moved": not point_type and any(not _same_area(entry["sector"], sector) for entry in entries),
    }


def _legacy_pairs(own: list[dict[str, Any]], current: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Polo MS: lançamento antigo (gravado só com a seção) vale só para a própria frente.

    Se a frente continua na mesma seção, o lançamento passa ao par seção/setor atual dela; não é
    espalhado para os outros setores da seção (cada setor tem a sua chuva).
    """
    pairs = {item["key"]: item["sector"] for item in current if "/" in (item["sector"] or "")}
    result = []
    for record in own:
        pair = pairs.get(record["key"])
        if pair and "/" not in record["sector"] and pair.partition("/")[0].casefold() == record["sector"].casefold():
            record = {**record, "sector": pair, "legacy": True}
        result.append(record)
    return result


def _same_area(recorded: str, current: str) -> bool:
    """Mesmo local de medição; lançamento antigo só com o setor vale para o par setor/seção atual."""
    recorded, current = (recorded or "").casefold(), (current or "").casefold()
    return recorded == current or ("/" not in recorded and "/" in current and current.partition("/")[0] == recorded)


def _group_filter(value: Any) -> int | None:
    """Grupo do lançamento (Produção): vazio = todos os grupos (turno inteiro)."""
    if value in (None, "", "all"):
        return None
    text = str(value).strip()
    if not text.isdecimal():
        raise ValueError("Grupo inválido.")
    return int(text)


def _missing_sections(current: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [{"label": item["label"], "sector": item["sector"]} for item in current if item.get("missing_section")]


def _inconsistencies(own: list[dict[str, Any]], labels: dict[str, str],
                     unit: str, scope: RainScope) -> list[dict[str, Any]]:
    """Avisos de conferência para volumes diferentes no mesmo setor e turno."""
    slots: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for record in own:
        if record["sector"] and record["key"] != MILL_KEY:
            slots.setdefault((record["sector"].casefold(), record["index"]), []).append(record)
    result = []
    for (_, index), items in sorted(slots.items(), key=lambda item: (item[0][1], natural_key(item[0][0]))):
        if len({item["volume"] for item in items}) > 1:
            result.append({
                "sector": scope.display_area(unit, items[0]["sector"]), **_shift_payload(index),
                "location_keys": sorted({item["key"] for item in items}),
                "items": [{"label": labels.get(item["key"], item["key"]), "volume": item["volume"]}
                          for item in sorted(items, key=lambda item: labels.get(item["key"], item["key"]))],
            })
    return result


def _unit_view(conn, unit: str, reference: int, records: list[dict[str, Any]], farms: dict[str, str],
               *, include_recorded: bool, history_before: int | None = None, exact_date: bool = False,
               scope: RainScope = CTT_SCOPE) -> dict[str, Any]:
    start, accumulation_end = window_bounds(reference)
    columns = day_columns(reference)
    window = list(range(start, columns[-1] + 1))
    current = scope.locations(conn, unit, reference, history_before=history_before, exact_date=exact_date,
                              include_earlier_shifts=True)
    farms = _area_farms(conn, scope, unit, farms)
    own = [record for record in records if record["unit"] == unit and record["index"] <= reference]
    pair_mode = scope.area(unit) == "setor/seção"
    if pair_mode:
        own = _legacy_pairs(own, current)
    section_readings = {(record["key"], record["index"]): record for record in own
                        if record["key"].startswith(SECTION_READING_PREFIX)}
    section_areas = scope.section_areas(conn, unit, section_readings, own) if section_readings else {}
    current_keys = {item["key"] for item in current}
    by_key: dict[str, list[dict[str, Any]]] = {}
    # Referência por setor e turno para frentes sem medição própria.
    sector_readings: dict[tuple[str, int], set[float]] = {}
    fallback_readings: dict[tuple[str, int], set[float]] = {}
    for record in own:
        by_key.setdefault(record["key"], []).append(record)
        if (record["sector"] and record["key"] != MILL_KEY and not record.get("legacy")
                and not record["key"].startswith(SECTION_READING_PREFIX)):
            slot = (record["sector"].casefold(), record["index"])
            # O histórico do setor e os registros de frentes removidas complementam as medições atuais.
            fallback = record["archived"] or (not scope.show_removed and record["key"] not in current_keys)
            target = fallback_readings if fallback else sector_readings
            target.setdefault(slot, set()).add(record["volume"])
    sector_volumes = {slot: next(iter(values)) for slot, values in {**fallback_readings, **sector_readings}.items()
                      if len(values) == 1}
    launched = sorted({record["index"] for record in own})
    labels = {item["key"]: item["label"] for item in current}
    labels.update(scope.labels(conn, unit, [key for key in by_key if key not in labels]))
    recorded_only = []
    if include_recorded and scope.show_removed and not exact_date:
        recorded_only = sorted((key for key in by_key if key != MILL_KEY and key not in current_keys),
                               key=lambda key: scope.sort_key(key, labels.get(key, "")))
    # Sem nenhum local atual (CTT: nenhuma frente na Posição de Campo), a unidade fica sem quadro.
    off_season = not current
    common = {"sector_volumes": sector_volumes, "section_areas": section_areas,
              "launched": set(launched), "farms": farms, "window": window,
              "columns": columns, "accumulation_end": accumulation_end, "scope": scope}
    locations = []
    if not off_season:
        if scope.has_mill:
            locations.append(_location_view(unit, MILL_KEY, label=location_label(unit, MILL_KEY), sector="",
                                            entries=by_key.get(MILL_KEY, []), is_mill=True, in_position=True, **common))
        # Setores da posição, com as medições recuperadas para a referência na Produção.
        locations += [_location_view(unit, item["key"], label=item["label"], sector=item["sector"],
                                     entries=by_key.get(item["key"], []), is_mill=False,
                                     in_position=not (exact_date and item.get("recorded_position")),
                                     status=item.get("status"), point_type=item.get("point_type", ""),
                                     point_farm=item.get("farm", ""),
                                     recorded_position=item.get("recorded_position", False),
                                     section_entries=by_key.get(_section_reading_key(scope.locked_section(unit, item["sector"])), ()),
                                     **common)
                      for item in current]
        locations += [_location_view(unit, key, label=labels.get(key, key),
                                     sector=max(by_key[key], key=lambda entry: entry["index"])["sector"],
                                     entries=by_key[key], is_mill=False, in_position=False, **common)
                      for key in recorded_only]
    group_of = scope.location_groups(conn, unit, [item["key"] for item in locations])
    groups = scope.groups(conn)
    groups_by_name = {group["name"].casefold(): group["id"] for group in groups}
    reference_groups = {item["key"]: str(item["reference_group"] or "").strip().casefold()
                        for item in current if "reference_group" in item}
    for item in locations:
        key = item["key"]
        item["group"] = groups_by_name.get(reference_groups.get(key), group_of.get(key))
    last = max(own, key=lambda record: (record["updated_at"], record["index"]), default=None)
    # Último lançamento do dia de referência (legenda "Turnos de 10/12 até 15h00 (turno B)").
    day = [record for record in own if record["index"] in columns]
    day_last = max(day, key=lambda record: (record["index"], record["updated_at"]), default=None)
    # Polo MS: lançamentos históricos sem o par completo ficam fora da checagem.
    inconsistencies = _inconsistencies([record for record in own
                                       if not record["archived"]
                                       and (_section_reading_key(scope.locked_section(unit, record["sector"])),
                                            record["index"]) not in section_readings
                                       and (not pair_mode or ("/" in record["sector"] and not record.get("legacy")))
                                       and (scope.show_removed or record["key"] in current_keys)],
                                      {**labels, MILL_KEY: "Usina"}, unit, scope)
    return {
        "code": unit,
        "name": UNIT_DEFINITIONS[unit]["name"],
        "area_label": AREA_LABELS[scope.area(unit)],
        "groups": groups,
        "title": unit_title(unit),
        "off_season": off_season,
        "empty_title": "SEM POSIÇÃO NO DIA" if exact_date else scope.empty_title,
        "empty_text": "Nenhuma frente com posição registrada para a data selecionada." if exact_date else scope.empty_text,
        "empty_caption": "Sem posição registrada no dia" if exact_date else scope.empty_caption,
        **({"position_date_only": True} if exact_date else {}),
        "locations": locations,
        # Polo MS: frentes sem seção preenchida na Sacarose (bloqueiam o lançamento).
        "missing_sections": [] if off_season else _missing_sections(current),
        "inconsistencies": inconsistencies,
        "launched": [_shift_payload(index) for index in launched],
        "last_update": {"at": last["updated_at"], "by": last["updated_by"], **_shift_payload(last["index"])} if last else None,
        "day_update": {"at": day_last["updated_at"], "by": day_last["updated_by"], **_shift_payload(day_last["index"])} if day_last else None,
    }


def _window_payload(reference: int) -> dict[str, Any]:
    start, accumulation_end = window_bounds(reference)
    columns = day_columns(reference)
    return {
        "start": _shift_payload(start),
        "end": _shift_payload(reference),
        "accumulation": {"start": _shift_payload(start), "end": _shift_payload(accumulation_end), "days": ACCUMULATION_DAYS},
        # Dias anteriores (acumulado) e o dia de referência até o turno de referência.
        "shifts": [_shift_payload(index, reference) for index in range(start, columns[-1] + 1)],
        "columns": [_shift_payload(index, reference) for index in columns],
    }


def field_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now: int | float | None = None,
                     scope: RainScope = CTT_SCOPE) -> dict[str, Any]:
    """Quadro da tela: 3 dias de uma unidade até o turno de referência."""
    unit = _unit(unit)
    now = _now(now)
    current = current_shift_index(now)
    with connection() as conn:
        conn.execute("BEGIN")
        reference, explicit = _reference(conn, (unit,), work_date, shift, now, scope,
                                         today_only=scope.board_reference_today)
        records = _records(conn, (unit,), window_bounds(reference)[0], reference, scope)
        view = _unit_view(conn, unit, reference, records, _farms(conn), include_recorded=True,
                          history_before=current if explicit else None,
                          exact_date=explicit, scope=scope)
    return {
        "unit": view,
        "reference": {**_shift_payload(reference), "explicit": explicit},
        "current": _shift_payload(current),
        "window": _window_payload(reference),
    }


def field_rain_report(work_date: Any = None, shift: Any = None, *, now: int | float | None = None,
                      scope: RainScope = CTT_SCOPE, units: tuple[str, ...] = REPORT_UNIT_ORDER) -> dict[str, Any]:
    """Informativo: as unidades (padrão: as quatro, na ordem do modelo) no mesmo turno de referência."""
    units = tuple(code for code in REPORT_UNIT_ORDER if code in units)
    if not units:
        raise ValueError("Nenhuma unidade liberada para o informativo de chuva.")
    now = _now(now)
    with connection() as conn:
        conn.execute("BEGIN")
        reference, explicit = _reference(conn, units, work_date, shift, now, scope)
        records = _records(conn, units, window_bounds(reference)[0], reference, scope)
        farms = _farms(conn)
        history_before = current_shift_index(now) if explicit else None
        views = [_unit_view(conn, code, reference, records, farms, include_recorded=False,
                            history_before=history_before, scope=scope) for code in units]
    return {
        "reference": {**_shift_payload(reference), "explicit": explicit},
        "window": _window_payload(reference),
        "units": views,
        "generated_at": _now(now),
    }


# ---------------------------------------------------------------------------
# Lançamento do turno (popup)
# ---------------------------------------------------------------------------
def _shift_revision(unit: str, day: str, letter: str, current, recorded, roster=None) -> str:
    snapshot = [
        (unit, day, letter),
        sorted((item["key"], item["sector"]) for item in current),
        sorted((key, row["sector"], row["volume_mm"], row["updated_by"], row["updated_at"])
               for key, row in recorded.items()),
    ]
    if roster is not None:
        snapshot.append(sorted(item["key"] for item in roster))
    return sha256(json.dumps(snapshot).encode()).hexdigest()


def _shift_records(conn, scope: RainScope, unit: str, day: str, letter: str) -> dict:
    return {row["location_key"]: row for row in conn.execute(
        f"""SELECT location_key, sector, volume_mm, updated_by, updated_at FROM {scope.table}
           WHERE unit_code = ? AND work_date = ? AND shift = ?""",
        (unit, day, letter),
    )}


def _rain_measurement_context(unit: str, day: str, letter: str, recorded) -> dict[str, str]:
    return {"unit": unit, "date": day, "shift": letter, "revision": _shift_revision(unit, day, letter, (), recorded)}


def field_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now: int | float | None = None,
                          scope: RainScope = CTT_SCOPE) -> dict[str, Any]:
    """Locais do lançamento: Usina (CTT), locais atuais e locais já lançados no turno."""
    unit = _unit(unit)
    current_index = current_shift_index(now)
    index = (_requested_index(work_date, shift, current_index, "Não é possível lançar chuva de um turno que ainda não começou.")
             if work_date or shift else current_index)
    day, letter = shift_from_index(index)
    historical = day < shift_from_index(current_index)[0]
    with connection() as conn:
        conn.execute("BEGIN")
        farms = _area_farms(conn, scope, unit, _farms(conn))
        recorded = {row["location_key"]: row for row in conn.execute(
            f"""SELECT r.location_key, r.sector, r.volume_mm, r.updated_at, r.updated_by, users.name AS updated_by_name
               FROM {scope.table} r
               LEFT JOIN auth.users AS users ON users.id = r.updated_by
               WHERE r.unit_code = ? AND r.work_date = ? AND r.shift = ?""",
            (unit, day, letter),
        )}
        current, current_roster = scope.launch_locations(conn, unit, index, current_index,
                                                         historical=historical, recorded=recorded)
        archived_volumes = {}
        if scope.has_mill:
            archived_volumes = dict(conn.execute(
                """SELECT LOWER(sector), MAX(volume_mm) FROM field_rain_sector_history
                   WHERE unit_code = ? AND work_date = ? AND shift = ?
                   GROUP BY LOWER(sector) HAVING MIN(volume_mm) = MAX(volume_mm)""", (unit, day, letter)))
        labels = {item["key"]: item["label"] for item in current}
        labels.update(scope.labels(conn, unit, [key for key in recorded if key not in labels and key != MILL_KEY]))
        group_of = scope.location_groups(
            conn, unit, [*(item["key"] for item in current), *(item["key"] for item in current_roster or []), *recorded],
        )
        group_options = scope.groups(conn)
    # Sugere o volume do setor quando as medições atuais concordam.
    current_form_keys = {item["key"] for item in current}
    sector_recorded: dict[str, set[float]] = {}
    for key, row in recorded.items():
        if key != MILL_KEY and row["sector"] and (scope.show_removed or key in current_form_keys):
            sector = row["sector"].casefold()
            sector_recorded.setdefault(sector, set()).add(float(row["volume_mm"]))
    suggestions = {**archived_volumes, **{
        sector: next(iter(values)) if len(values) == 1 else None for sector, values in sector_recorded.items()
    }}

    def location(key: str, sector: str, *, is_mill: bool, in_position: bool,
                 point_type: str = "", point_farm: str = "", recorded_position: bool = False) -> dict[str, Any]:
        row = recorded.get(key)
        # Frente: setor atual; o volume já lançado só aparece se for desse setor.
        if row is not None and not is_mill and not in_position:
            sector = row["sector"]
        if row is not None and not (is_mill or point_type) and not _same_area(row["sector"], sector):
            row = None
        section = scope.locked_section(unit, sector)
        if section:
            row = recorded.get(_section_reading_key(section), row)
        display_sector = scope.display_area(unit, sector or "")
        return {
            "key": key, "label": "Usina" if is_mill else labels.get(key, key), "sector": display_sector,
            "farm": _mill_farm(unit) if is_mill else (point_farm if point_type else farms.get(display_sector.casefold(), "")),
            "volume": float(row["volume_mm"]) if row is not None else None,
            "sector_volume": None if is_mill or point_type or row is not None else suggestions.get((sector or "").casefold()),
            "group": group_of.get(key),
            "is_mill": is_mill, "in_position": in_position,
            **({"point_type": point_type} if point_type else {}),
            **({"section_lock": section} if section else {}),
            **({"recorded_position": True} if recorded_position else {}),
        }

    locations = []
    if current or (scope.has_mill and index < current_index and recorded):
        current_keys = {item["key"] for item in current}
        if scope.has_mill:
            locations.append(location(MILL_KEY, "", is_mill=True, in_position=True))
        locations += [location(item["key"], item["sector"], is_mill=False, in_position=True,
                               point_type=item.get("point_type", ""), point_farm=item.get("farm", ""),
                               recorded_position=item.get("recorded_position", False)) for item in current]
        if scope.show_removed:
            locations += [location(key, recorded[key]["sector"], is_mill=False, in_position=False)
                          for key in sorted(set(recorded) - current_keys - {MILL_KEY},
                                            key=lambda key: scope.sort_key(key, labels.get(key, "")))]
    last = max(recorded.values(), key=lambda row: row["updated_at"], default=None)
    return {
        "unit": unit,
        "unit_name": UNIT_DEFINITIONS[unit]["name"],
        "area_label": AREA_LABELS[scope.area(unit)],
        **_shift_payload(index),
        "is_current": index == current_index,
        "partial_entries": scope.partial_entries,
        "launched": bool(recorded),
        "off_season": not locations,
        "empty_text": scope.empty_text,
        "missing_sections": _missing_sections(current) if locations else [],
        "groups": group_options,
        "locations": locations,
        **({"current_fronts": [
            {"key": item["key"], "label": item["label"], "group": group_of.get(item["key"]),
             "sector": scope.display_area(unit, item["sector"])}
            for item in current_roster if not item.get("point_type")
        ]} if current_roster is not None else {}),
        "revision": _shift_revision(unit, day, letter, current, recorded, current_roster),
        **({"rain_context": _rain_measurement_context(unit, day, letter, recorded)} if not scope.has_mill else {}),
        "updated_at": int(last["updated_at"]) if last is not None else None,
        "updated_by": (last["updated_by_name"] or "-") if last is not None else None,
    }


def save_field_rain_shift(payload: Any, user_id: int, *, now: int | float | None = None,
                          scope: RainScope = CTT_SCOPE) -> dict[str, Any]:
    """Grava os volumes no turno escolhido, usando os setores do sistema."""
    if not isinstance(payload, dict):
        raise ValueError("Lançamento de chuva inválido.")
    unit = _unit(payload.get("unit"))
    timestamp = _now(now)
    current_index = current_shift_index(timestamp)
    index = _requested_index(payload.get("date"), payload.get("shift"), current_index,
                             "Não é possível lançar chuva de um turno que ainda não começou.")
    day, letter = shift_from_index(index)
    historical = day < shift_from_index(current_index)[0]
    volumes = payload.get("volumes")
    if not isinstance(volumes, dict) or (not volumes and not scope.partial_entries):
        raise ValueError("Informe o volume de chuva dos locais.")
    if len(volumes) > MAX_LOCATIONS:
        raise ValueError("Locais de medição demais no lançamento.")
    group = _group_filter(payload.get("group"))
    excluded = payload.get("excluded_locations", [])
    if (not isinstance(excluded, list) or len(excluded) > MAX_LOCATIONS
            or any(not isinstance(key, str) for key in excluded) or (excluded and scope.show_removed)):
        raise ValueError("Locais ocultos inválidos.")

    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        validate_actor(conn, user_id)
        recorded_rows = _shift_records(conn, scope, unit, day, letter)
        locations, roster = scope.launch_locations(conn, unit, index, current_index,
                                                    historical=historical, recorded=recorded_rows)
        current = {item["key"]: item for item in locations}
        recorded = {key: row["sector"] or "" for key, row in recorded_rows.items()}
        revision = payload.get("revision")
        if not scope.partial_entries and not revision:
            raise ValueError("Reabra Lançar chuva para conferir a medição atual antes de salvar.")
        if "revision" in payload and revision != _shift_revision(unit, day, letter, current.values(), recorded_rows, roster):
            raise ValueError("Os lançamentos ou setores deste turno mudaram. Reabra o popup para conferir os dados atuais.")
        if not current and not (scope.has_mill and index < current_index and recorded_rows):
            raise ValueError(f"{unit} {scope.empty_error}")
        missing_sections = _missing_sections(locations)
        if missing_sections:
            names = ", ".join(f"{item['label']} (seção {item['sector']})" for item in missing_sections)
            raise ValueError(f"Setor não preenchido na Posição de Campo: {names}. No {unit} a chuva é por seção + setor: "
                             "preencha o setor antes de lançar.")
        labels = {key: item["label"] for key, item in current.items()}
        labels.update(scope.labels(conn, unit, [key for key in recorded if key not in labels and key != MILL_KEY]))
        labels[MILL_KEY] = "Usina"
        expected = ({*current, *recorded} if scope.show_removed else set(current)) | ({MILL_KEY} if scope.has_mill else set())
        fixed_points = {key for key, item in current.items() if item.get("point_type")}
        submitted_points = fixed_points.intersection(volumes)
        expected.difference_update(fixed_points)
        partial = group is not None or not scope.show_removed
        if group is not None:
            # Cada analista lança o seu grupo: só as frentes do grupo; as dos outros grupos continuam.
            group_of = scope.location_groups(conn, unit, expected)
            expected = {key for key in expected if group_of.get(key) == group}
            if not expected and not ((submitted_points or not volumes)
                                     and any(item["id"] == group for item in scope.groups(conn))):
                raise ValueError("Nenhuma frente deste grupo nos lançamentos da unidade. Reabra o lançamento.")
        expected.update(submitted_points)
        if not set(excluded) <= expected:
            raise ValueError("As frentes ocultas mudaram. Reabra o lançamento para conferir.")
        expected.difference_update(excluded)

        rows: dict[str, tuple] = {}
        for raw_key, raw_volume in volumes.items():
            key = scope.normalize_key(str(raw_key))
            label = labels.get(key) or (location_label(unit, key) if key else str(raw_key))
            if key not in expected:
                if group is not None and (key in current or key in recorded):
                    raise ValueError(f"{label} não é do grupo selecionado. Reabra o lançamento.")
                raise ValueError(f"{label} não está {scope.source_phrase} de {unit}. Reabra o lançamento.")
            if key in rows:
                raise ValueError(f"{label} está repetida no lançamento.")
            if key == MILL_KEY or key in fixed_points:
                sector = ""  # Pontos fixos medem chuva por local, sem compartilhamento por setor.
            elif key in current:
                sector = current[key]["sector"]
            else:
                sector = recorded[key]  # Local que saiu: mantém o setor lançado.
            rows[key] = (unit, day, letter, key, sector, _volume(raw_volume, label), user_id, timestamp)
        if not scope.partial_entries:
            missing = sorted(expected - set(rows), key=lambda key: scope.sort_key(key, labels.get(key, "")))
            if missing:
                names = ", ".join(labels.get(key, key) for key in missing)
                raise ValueError(f"Faltou o volume de: {names}. Reabra o lançamento para ver os locais atuais.")
        if not rows:
            return {"ok": True, "saved": 0, "unit": unit, "warnings": [], **_shift_payload(index)}
        if not partial:
            moved = [key for key, row in rows.items()
                     if key != MILL_KEY and recorded.get(key) and not _same_area(recorded[key], row[4])]
            conn.executemany(
                """INSERT OR REPLACE INTO field_rain_sector_history
                   SELECT * FROM field_rain_records
                   WHERE unit_code = ? AND work_date = ? AND shift = ? AND location_key = ?""",
                [(unit, day, letter, key) for key in moved],
            )
            conn.execute(f"DELETE FROM {scope.table} WHERE unit_code = ? AND work_date = ? AND shift = ?",
                         (unit, day, letter))
        scope.write_measurements(conn, unit, rows.values(), locations)
        readings = [{"key": key, "sector": row[4], "volume": row[5], "index": index} for key, row in rows.items()]
        if partial:
            readings.extend({"key": key, "sector": row["sector"], "volume": float(row["volume_mm"]), "index": index}
                            for key, row in recorded_rows.items() if key not in rows and key in current)
        warnings = _inconsistencies([reading for reading in readings if not scope.locked_section(unit, reading["sector"])],
                                    labels, unit, scope)
    return {"ok": True, "saved": len(rows), "unit": unit, "warnings": warnings, **_shift_payload(index)}
