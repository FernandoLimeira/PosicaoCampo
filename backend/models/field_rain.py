"""Chuva CTT: volume de chuva por turno (A, B e C) e acumulado de 3 dias por local de medição.

Regras do informativo (modelo "Informativo de chuva" do CTT):

- Locais de medição: a Usina da unidade e as frentes da Posição de Campo (linhas
  ``[frente, setor, ...]`` de ``units.data_json``). A fazenda vem da Base de Setores pelo
  setor. Na tela só se lança o volume (mm): frente, setor e fazenda não são digitados.
  O setor da Usina é informado no próprio lançamento e sugerido nos seguintes.
- O volume de chuva é do **setor**: cada lançamento grava o volume no setor atual da frente na
  Posição de Campo (em branco = 0). Relançar o mesmo turno substitui o anterior.
- Acumulado de 3 dias = os 3 dias completos anteriores ao dia de referência (turnos A, B e
  C). O dia atual não entra: com referência em 10/12 TB, soma 07/12, 08/12 e 09/12; o dia 10
  entra no dia seguinte. As colunas do informativo são os turnos do dia atual até o turno
  de referência (A: só TA; B: TA e TB; C: TA, TB e TC), com o turno de referência destacado.
  A tela e o informativo mostram, para cada frente, a chuva do setor em que ela está agora:
  mudou o setor na Posição de Campo, mudam setor, fazenda, turnos e acumulado na hora. Setor sem
  chuva lançada nos 3 dias anteriores = acumulado zerado. Dois locais no mesmo setor e turno:
  vale o maior volume. A chuva lançada no setor antigo continua no histórico desse setor.
- Unidade sem frentes na Posição de Campo está em entressafra.
- Turno de referência padrão: o último turno lançado nos 3 dias até agora; sem lançamento,
  o turno atual (horário de Brasília, ``services.operational_shifts``).
- Os registros não são apagados: qualquer turno anterior pode ser consultado como referência.
"""
from __future__ import annotations

import json
import math
import re
import time
from datetime import date
from typing import Any

from .constants import ALLOWED_UNIT_CODES, UNIT_DEFINITIONS
from .field_statuses import custom_field_statuses
from .sectors import _normalize_sector_code
from .storage import connection, validate_actor
from ..services.field_status import field_status
from ..services.front_identifiers import natural_key, position_front_key, position_front_sort_key
from ..services.operational_shifts import shift_at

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
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise ValueError(f"Volume de chuva inválido em {label}.")
    if number > MAX_VOLUME_MM:
        raise ValueError(f"Volume de {label} acima de {MAX_VOLUME_MM:g} mm: confira o valor.")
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
# Leitura: Posição de Campo, Base de Setores e lançamentos
# ---------------------------------------------------------------------------
def _position_fronts(conn, unit: str) -> list[dict[str, Any]]:
    """Frentes atuais da Posição de Campo da unidade, com o setor e a situação de cada uma."""
    row = conn.execute("SELECT data_json FROM units WHERE code = ?", (unit,)).fetchone()
    try:
        data = json.loads(row["data_json"]) if row else {}
    except (json.JSONDecodeError, TypeError):
        data = {}
    rows = data.get("rows") if isinstance(data, dict) and isinstance(data.get("rows"), list) else []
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
                       "status": {"label": status["label"], "group": status["group"]} if status else None}
    return sorted(fronts.values(), key=lambda item: position_front_sort_key(item["key"]))


def _farms(conn) -> dict[str, str]:
    """Fazenda por setor (Base de Setores). Setor com várias seções: a primeira com descrição."""
    grouped: dict[str, list[tuple[tuple, str]]] = {}
    for row in conn.execute("SELECT sector, section, description FROM sector_base"):
        description = str(row["description"] or "").strip()
        if description:
            sector = str(row["sector"] or "").strip().casefold()
            grouped.setdefault(sector, []).append((natural_key(row["section"]), description))
    return {sector: min(items)[1] for sector, items in grouped.items()}


def _records(conn, units: tuple[str, ...], start: int, end: int) -> list[dict[str, Any]]:
    """Lançamentos das unidades entre os turnos ``start`` e ``end`` (inclusive)."""
    start_date, _ = shift_from_index(start)
    end_date, _ = shift_from_index(end)
    placeholders = ",".join("?" for _ in units)
    rows = conn.execute(
        f"""
        SELECT r.unit_code, r.work_date, r.shift, r.location_key, r.sector, r.volume_mm,
               r.updated_at, users.name AS updated_by_name
        FROM field_rain_records r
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
            })
    return records


def _latest_mill_sector(conn, unit: str, until: int) -> str:
    """Setor da Usina no último lançamento até o turno ``until`` (sugestão do próximo)."""
    until_date, _ = shift_from_index(until)
    rows = conn.execute(
        """SELECT work_date, shift, sector FROM field_rain_records
           WHERE unit_code = ? AND location_key = ? AND work_date <= ?
           ORDER BY work_date DESC, shift DESC LIMIT 3""",
        (unit, MILL_KEY, until_date),
    ).fetchall()
    return next((row["sector"] or "" for row in rows if shift_index(row["work_date"], row["shift"]) <= until), "")


def _reference(conn, units: tuple[str, ...], work_date: Any, shift: Any, now: int | float | None) -> tuple[int, bool]:
    current = current_shift_index(now)
    if work_date or shift:
        return _requested_index(work_date, shift, current, "O turno escolhido ainda não começou."), True
    launched = {record["index"] for record in _records(conn, units, window_bounds(current)[0], current)}
    return (max(launched) if launched else current), False


# ---------------------------------------------------------------------------
# Quadro por local de medição
# ---------------------------------------------------------------------------
def _location_view(unit: str, key: str, *, sector: str, entries: list[dict[str, Any]],
                   sector_volumes: dict[tuple[str, int], float], launched: set[int], farms: dict[str, str],
                   window: list[int], columns: list[int], accumulation_end: int,
                   is_mill: bool, in_position: bool, status: dict[str, str] | None = None) -> dict[str, Any]:
    """Volumes e acumulado do local: a chuva é do setor (o setor atual do local), não da frente."""
    if sector:
        volumes = {index: sector_volumes[(sector.casefold(), index)] for index in window
                   if (sector.casefold(), index) in sector_volumes}
    else:  # Local sem setor: só os próprios lançamentos.
        volumes = {entry["index"]: entry["volume"] for entry in entries if not entry["sector"]}
    previous = [volume for index, volume in volumes.items() if index <= accumulation_end]
    # Setor sem chuva lançada nos 3 dias anteriores (ex.: a frente mudou de setor): acumulado zerado,
    # desde que a unidade tenha lançamentos nesses dias; sem nenhum lançamento, "–".
    launched_before = any(index <= accumulation_end for index in launched)
    accumulated = round(sum(previous), 1) if previous else (0.0 if launched_before else None)
    return {
        "key": key,
        "label": location_label(unit, key),
        # Usina: nome do setor na Base de Setores (ex.: "PATIO COCAL I"); sem cadastro, "Cocal <unidade>".
        "farm": (farms.get(sector.casefold()) or _mill_farm(unit)) if is_mill else farms.get(sector.casefold(), ""),
        "sector": sector,
        "is_mill": is_mill,
        "in_position": in_position,
        # Situação da frente na Posição de Campo (bolinha na tela); Usina e frentes fora da posição: None.
        "status": status,
        "values": [volumes.get(index) for index in columns],
        "window_values": [volumes.get(index) for index in window],
        # Só os dias completos anteriores; o dia de referência aparece nas colunas, não no acumulado.
        "accumulated": accumulated,
        "since": None,
        # A frente tem chuva lançada em outro setor dentro da janela (mudou de setor).
        "moved": any(entry["sector"].casefold() != sector.casefold() for entry in entries),
    }


def _unit_view(conn, unit: str, reference: int, records: list[dict[str, Any]], farms: dict[str, str],
               *, include_recorded: bool) -> dict[str, Any]:
    start, accumulation_end = window_bounds(reference)
    columns = day_columns(reference)
    window = list(range(start, columns[-1] + 1))
    fronts = _position_fronts(conn, unit)
    own = [record for record in records if record["unit"] == unit and record["index"] <= reference]
    by_key: dict[str, list[dict[str, Any]]] = {}
    # Chuva por setor e turno (o volume pertence ao setor); dois locais no mesmo setor: o maior volume.
    sector_volumes: dict[tuple[str, int], float] = {}
    for record in own:
        by_key.setdefault(record["key"], []).append(record)
        if record["sector"]:
            slot = (record["sector"].casefold(), record["index"])
            sector_volumes[slot] = max(sector_volumes.get(slot, 0.0), record["volume"])
    launched = sorted({record["index"] for record in own})
    position_keys = {front["key"] for front in fronts}
    # No quadro da tela entram também as frentes que saíram da Posição de Campo e têm
    # lançamentos na janela; no informativo, somente as frentes atuais.
    recorded_only = sorted((key for key in by_key if key != MILL_KEY and key not in position_keys),
                           key=position_front_sort_key) if include_recorded else []
    # Sem nenhuma frente na Posição de Campo, a unidade está em entressafra (tela, popup e informativo).
    off_season = not fronts
    common = {"sector_volumes": sector_volumes, "launched": set(launched), "farms": farms, "window": window,
              "columns": columns, "accumulation_end": accumulation_end}
    locations = []
    if not off_season:
        mill_entries = by_key.get(MILL_KEY, [])
        mill_sector = (max(mill_entries, key=lambda entry: entry["index"])["sector"] if mill_entries
                       else _latest_mill_sector(conn, unit, reference))
        locations.append(_location_view(unit, MILL_KEY, sector=mill_sector, entries=mill_entries,
                                        is_mill=True, in_position=True, **common))
        # Frentes: o setor é sempre o atual da Posição de Campo.
        locations += [_location_view(unit, front["key"], sector=front["sector"], entries=by_key.get(front["key"], []),
                                     is_mill=False, in_position=True, status=front["status"], **common)
                      for front in fronts]
        locations += [_location_view(unit, key, sector=max(by_key[key], key=lambda entry: entry["index"])["sector"],
                                     entries=by_key[key], is_mill=False, in_position=False, **common)
                      for key in recorded_only]
    last = max(own, key=lambda record: (record["updated_at"], record["index"]), default=None)
    # Último lançamento do dia de referência (legenda "Turnos de 10/12 até 15h00 (turno B)").
    day = [record for record in own if record["index"] in columns]
    day_last = max(day, key=lambda record: (record["index"], record["updated_at"]), default=None)
    return {
        "code": unit,
        "name": UNIT_DEFINITIONS[unit]["name"],
        "title": unit_title(unit),
        "off_season": off_season,
        "locations": locations,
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


def field_rain_board(unit: Any, work_date: Any = None, shift: Any = None, *, now: int | float | None = None) -> dict[str, Any]:
    """Quadro da tela: 3 dias de uma unidade até o turno de referência."""
    unit = _unit(unit)
    with connection() as conn:
        reference, explicit = _reference(conn, (unit,), work_date, shift, now)
        records = _records(conn, (unit,), window_bounds(reference)[0], reference)
        view = _unit_view(conn, unit, reference, records, _farms(conn), include_recorded=True)
    return {
        "unit": view,
        "reference": {**_shift_payload(reference), "explicit": explicit},
        "current": _shift_payload(current_shift_index(now)),
        "window": _window_payload(reference),
    }


def field_rain_report(work_date: Any = None, shift: Any = None, *, now: int | float | None = None) -> dict[str, Any]:
    """Informativo da emissão global: as quatro unidades no mesmo turno de referência."""
    with connection() as conn:
        reference, explicit = _reference(conn, REPORT_UNIT_ORDER, work_date, shift, now)
        records = _records(conn, REPORT_UNIT_ORDER, window_bounds(reference)[0], reference)
        farms = _farms(conn)
        units = [_unit_view(conn, code, reference, records, farms, include_recorded=False) for code in REPORT_UNIT_ORDER]
    return {
        "reference": {**_shift_payload(reference), "explicit": explicit},
        "window": _window_payload(reference),
        "units": units,
        "generated_at": _now(now),
    }


# ---------------------------------------------------------------------------
# Lançamento do turno (popup)
# ---------------------------------------------------------------------------
def field_rain_shift_form(unit: Any, work_date: Any = None, shift: Any = None, *, now: int | float | None = None) -> dict[str, Any]:
    """Locais do lançamento: Usina, frentes da Posição de Campo e frentes já lançadas no turno."""
    unit = _unit(unit)
    current = current_shift_index(now)
    index = (_requested_index(work_date, shift, current, "Não é possível lançar chuva de um turno que ainda não começou.")
             if work_date or shift else current)
    day, letter = shift_from_index(index)
    with connection() as conn:
        fronts = _position_fronts(conn, unit)
        farms = _farms(conn)
        recorded = {row["location_key"]: row for row in conn.execute(
            """SELECT r.location_key, r.sector, r.volume_mm, r.updated_at, users.name AS updated_by_name
               FROM field_rain_records r
               LEFT JOIN auth.users AS users ON users.id = r.updated_by
               WHERE r.unit_code = ? AND r.work_date = ? AND r.shift = ?""",
            (unit, day, letter),
        )}
        mill_sector = recorded[MILL_KEY]["sector"] if MILL_KEY in recorded else _latest_mill_sector(conn, unit, index)

    def location(key: str, sector: str, *, is_mill: bool, in_position: bool) -> dict[str, Any]:
        row = recorded.get(key)
        # Frente: setor atual da Posição de Campo; o volume já lançado só aparece se for desse setor.
        if row is not None and not is_mill and not in_position:
            sector = row["sector"]
        if row is not None and not is_mill and (row["sector"] or "").casefold() != (sector or "").casefold():
            row = None
        return {
            "key": key, "label": location_label(unit, key), "sector": sector or "",
            "farm": (farms.get((sector or "").casefold()) or _mill_farm(unit)) if is_mill else farms.get((sector or "").casefold(), ""),
            "volume": float(row["volume_mm"]) if row is not None else None,
            "is_mill": is_mill, "in_position": in_position,
        }

    locations = []
    if fronts or recorded:
        position_keys = {front["key"] for front in fronts}
        locations.append(location(MILL_KEY, mill_sector, is_mill=True, in_position=True))
        locations += [location(front["key"], front["sector"], is_mill=False, in_position=True) for front in fronts]
        locations += [location(key, recorded[key]["sector"], is_mill=False, in_position=False)
                      for key in sorted(set(recorded) - position_keys - {MILL_KEY}, key=position_front_sort_key)]
    last = max(recorded.values(), key=lambda row: row["updated_at"], default=None)
    return {
        "unit": unit,
        "unit_name": UNIT_DEFINITIONS[unit]["name"],
        **_shift_payload(index),
        "is_current": index == current,
        "launched": bool(recorded),
        "off_season": not locations,
        "mill_sector": mill_sector or "",
        "locations": locations,
        "updated_at": int(last["updated_at"]) if last is not None else None,
        "updated_by": (last["updated_by_name"] or "-") if last is not None else None,
    }


def save_field_rain_shift(payload: Any, user_id: int, *, now: int | float | None = None) -> dict[str, Any]:
    """Grava o turno inteiro da unidade: volume de cada local (o setor vem do sistema)."""
    if not isinstance(payload, dict):
        raise ValueError("Lançamento de chuva inválido.")
    unit = _unit(payload.get("unit"))
    timestamp = _now(now)
    index = _requested_index(payload.get("date"), payload.get("shift"), current_shift_index(timestamp),
                             "Não é possível lançar chuva de um turno que ainda não começou.")
    day, letter = shift_from_index(index)
    volumes = payload.get("volumes")
    if not isinstance(volumes, dict) or not volumes:
        raise ValueError("Informe o volume de chuva dos locais.")
    if len(volumes) > MAX_LOCATIONS:
        raise ValueError("Locais de medição demais no lançamento.")
    mill_sector = _clean_sector(payload.get("mill_sector"))

    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        validate_actor(conn, user_id)
        fronts = {front["key"]: front for front in _position_fronts(conn, unit)}
        recorded = {row["location_key"]: row["sector"] or "" for row in conn.execute(
            "SELECT location_key, sector FROM field_rain_records WHERE unit_code = ? AND work_date = ? AND shift = ?",
            (unit, day, letter),
        )}
        if not fronts and not recorded:
            raise ValueError(f"{unit} está em entressafra: não há frentes na Posição de Campo.")
        expected = {MILL_KEY, *fronts, *recorded}
        rows: dict[str, tuple] = {}
        for raw_key, raw_volume in volumes.items():
            key = MILL_KEY if raw_key == MILL_KEY else position_front_key(raw_key)
            label = location_label(unit, key) if key else str(raw_key)
            if key not in expected:
                raise ValueError(f"{label} não está na Posição de Campo de {unit}. Reabra o lançamento.")
            if key in rows:
                raise ValueError(f"{label} está repetida no lançamento.")
            if key == MILL_KEY:
                sector = mill_sector
            elif key in fronts:
                sector = fronts[key]["sector"]  # A chuva é do setor atual da frente na Posição de Campo.
            else:
                sector = recorded[key]  # Frente que saiu da posição: mantém o setor lançado.
            rows[key] = (unit, day, letter, key, sector, _volume(raw_volume, label), user_id, timestamp)
        missing = sorted(expected - set(rows), key=_location_sort_key)
        if missing:
            labels = ", ".join(location_label(unit, key) for key in missing)
            raise ValueError(f"Faltou o volume de: {labels}. Reabra o lançamento para ver os locais atuais.")
        conn.execute("DELETE FROM field_rain_records WHERE unit_code = ? AND work_date = ? AND shift = ?",
                     (unit, day, letter))
        conn.executemany(
            """INSERT INTO field_rain_records
               (unit_code, work_date, shift, location_key, sector, volume_mm, updated_by, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            list(rows.values()),
        )
    return {"ok": True, "saved": len(rows), "unit": unit, **_shift_payload(index)}
