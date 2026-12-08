"""Fertirrigação: frota da unidade (cadastro, situação e gás dos CVs)."""
from __future__ import annotations

import math
import sqlite3
import time
from typing import Any

from ....services.fert_dimensioning import clean_params
from ...storage import connection, validate_actor
from ..common import _clean_text, _normalize_work_date
from .common import (
    EQUIPMENT_KINDS, FUELS, MAX_EQUIPMENT, StatusCatalog, fert_access, fert_unit, front_names, log_event, one_equipment,
    set_stage, today,
)
from .sources import plan_equipment, read_plans, without_equipment, write_plan

_UNSET = object()


def _gas_level(payload: dict[str, Any]) -> Any:
    """% de gás do tanque: _UNSET quando não veio no envio (mantém o gravado)."""
    if "gas_level_pct" not in payload:
        return _UNSET
    raw = payload.get("gas_level_pct")
    if raw in (None, ""):
        return None
    message = "Informe o gás em % do tanque (0 a 100)."
    if isinstance(raw, bool):
        raise ValueError(message)
    try:
        level = float(str(raw).replace(",", ".").replace("%", ""))
    except (TypeError, ValueError) as exc:
        raise ValueError(message) from exc
    if not 0 <= level <= 100:
        raise ValueError(message)
    return level


def _gas_tank(payload: dict[str, Any]) -> Any:
    """Capacidade de biometano com unidade. A ausência preserva o tanque cadastrado."""
    tank = payload.get("gas_tank", _UNSET)
    if tank is _UNSET or tank is None:
        return tank
    message = "Informe a capacidade de biometano como um número positivo em kg ou Nm³."
    if not isinstance(tank, dict) or tank.get("unit") not in ("kg", "nm3") or isinstance(tank.get("capacity"), bool):
        raise ValueError(message)
    try:
        capacity = float(str(tank.get("capacity", "")).replace(",", "."))
    except (TypeError, ValueError) as exc:
        raise ValueError(message) from exc
    if not math.isfinite(capacity) or capacity <= 0:
        raise ValueError(message)
    return (capacity, tank["unit"])


def _clean_equipment(payload: Any, *, partial: bool = False) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Equipamento inválido.")
    kind = payload.get("kind")
    if kind not in EQUIPMENT_KINDS:
        raise ValueError("Escolha trator ou CV.")
    # Código do status do cadastro (aba Status); conferido com o banco ao gravar. Vazio = livre.
    status = str(payload.get("status") or "").strip()[:80]
    fuel = payload.get("fuel")
    if fuel is not None and fuel not in FUELS:
        raise ValueError("Combustível inválido.")
    capacity = None
    if partial and "capacity_m3" not in payload:
        capacity = _UNSET
    elif kind == "truck" and payload.get("capacity_m3") not in (None, ""):
        capacity = clean_params({"capacity_m3": payload.get("capacity_m3")})["capacity_m3"]
    return {
        "unit": fert_unit(payload.get("unit_code")), "kind": kind, "status": status, "fuel": fuel, "capacity": capacity,
        "prefix": _UNSET if partial and "prefix" not in payload else _clean_text(payload.get("prefix"), "o prefixo", 20, required=True),
        "notes": _UNSET if partial and "notes" not in payload else _clean_text(payload.get("notes"), "a observação", 120),
        "gas": _gas_level(payload),
        "gas_tank": _gas_tank(payload) if kind == "truck" else None,
        "work_date": _normalize_work_date(payload.get("work_date") or today()),
    }


def _create(conn: sqlite3.Connection, data: dict[str, Any], user_id: int, now: int) -> int:
    unit = data["unit"]
    if conn.execute("SELECT COUNT(*) FROM production_fert_equipment WHERE unit_code=?", (unit,)).fetchone()[0] >= MAX_EQUIPMENT:
        raise ValueError("Limite de equipamentos da unidade atingido.")
    fuel = data["fuel"] or "diesel"
    gas = data["gas"] if fuel == "gas" and data["gas"] is not _UNSET else None
    tank = data["gas_tank"] if data["gas_tank"] is not _UNSET else None
    catalog = StatusCatalog(conn)
    data["status"] = catalog.resolve(data["status"]) if data["status"] else catalog.free_status()
    equipment_id = int(conn.execute(
        """INSERT INTO production_fert_equipment(unit_code,kind,prefix,capacity_m3,status,notes,fuel,gas_level_pct,
               gas_tank_capacity,gas_tank_unit,
               gas_updated_by,gas_updated_at,status_changed_by,status_changed_at,created_by,updated_by,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (unit, data["kind"], data["prefix"], data["capacity"], data["status"], data["notes"], fuel, gas,
         *(tank or (None, None)),
         user_id if gas is not None else None, now if gas is not None else None,
         user_id, now, user_id, user_id, now, now),
    ).lastrowid)
    log_event(conn, unit, data["work_date"], user_id, {"id": equipment_id, "prefix": data["prefix"], "kind": data["kind"]},
              "create", f"Cadastrado ({catalog.info(data['status'])['name'].lower()})")
    return equipment_id


def _release_from_plans(conn: sqlite3.Connection, unit: str, work_date: str, item: dict[str, Any], reason: str,
                        user_id: int) -> int | None:
    """CV fora de operação (grupo Solo úmido ou Parado) ou equipamento excluído sai da frente do dia."""
    names = front_names(conn)
    previous_front = None
    for front, plan in read_plans(conn, unit, work_date).items():
        if item["id"] in plan_equipment(plan):
            write_plan(conn, unit, work_date, front, without_equipment(plan, {item["id"]}), user_id)
            set_stage(conn, item["id"], "")
            log_event(conn, unit, work_date, user_id, item, "release",
                      f"Saiu da {names.get(front, front)} ({reason.lower()})")
            previous_front = front
    return previous_front


def _update(conn: sqlite3.Connection, data: dict[str, Any], equipment_id: int, user_id: int, now: int) -> None:
    unit = data["unit"]
    catalog = StatusCatalog(conn)
    before = conn.execute("SELECT * FROM production_fert_equipment WHERE id=? AND unit_code=?",
                          (equipment_id, unit)).fetchone()
    if not before:
        raise ValueError("Equipamento não encontrado nesta unidade.")
    if before["kind"] != data["kind"]:
        raise ValueError("O tipo (trator ou CV) não muda depois do cadastro: exclua e cadastre de novo.")
    for field, column in (("prefix", "prefix"), ("capacity", "capacity_m3"), ("notes", "notes")):
        if data[field] is _UNSET:
            data[field] = before[column]
    status = catalog.resolve(data["status"]) if data["status"] else before["status"]
    changed = catalog.info(before["status"])["code"].casefold() != status.casefold()
    # Sem combustível/gás no envio, mantém o que já estava gravado.
    fuel = data["fuel"] or before["fuel"] or "diesel"
    gas = before["gas_level_pct"] if data["gas"] is _UNSET else data["gas"]
    tank = data["gas_tank"]
    tank_fields = (before["gas_tank_capacity"], before["gas_tank_unit"]) if tank is _UNSET else tank or (None, None)
    if fuel != "gas":
        gas = None
    gas_changed = gas != before["gas_level_pct"]
    conn.execute(
        """UPDATE production_fert_equipment SET kind=?,prefix=?,capacity_m3=?,status=?,notes=?,fuel=?,gas_level_pct=?,
               gas_tank_capacity=?,gas_tank_unit=?,
               updated_by=?,updated_at=?,
               gas_updated_by=CASE WHEN ? THEN ? ELSE gas_updated_by END,
               gas_updated_at=CASE WHEN ? THEN ? ELSE gas_updated_at END,
               status_changed_by=CASE WHEN ? THEN ? ELSE status_changed_by END,
               status_changed_at=CASE WHEN ? THEN ? ELSE status_changed_at END
           WHERE id=? AND unit_code=?""",
        (data["kind"], data["prefix"], data["capacity"], status, data["notes"], fuel, gas, *tank_fields, user_id, now,
         gas_changed, user_id, gas_changed, now, changed, user_id, changed, now, equipment_id, unit),
    )
    item = {"id": equipment_id, "prefix": data["prefix"], "kind": data["kind"]}
    if gas_changed and gas is not None:
        previous = before["gas_level_pct"]
        log_event(conn, unit, data["work_date"], user_id, item, "gas",
                  f"Gás {'' if previous is None else f'{previous:g}% → '}{gas:g}%")
    if changed:
        detail = f"{catalog.info(before['status'])['name']} → {catalog.info(status)['name']}"
        log_event(conn, unit, data["work_date"], user_id, item, "status", f"{detail} · {data['notes']}" if data["notes"] else detail)
        # Fora de operação: o trator fica na frente (sem contar); o CV volta para a alocação.
        if data["kind"] == "truck":
            if catalog.working(status):
                conn.execute("UPDATE production_fert_equipment SET parked_front_id=NULL WHERE id=?", (equipment_id,))
            else:
                previous_front = _release_from_plans(conn, unit, data["work_date"], item, catalog.info(status)["name"], user_id)
                if previous_front is not None:
                    conn.execute("UPDATE production_fert_equipment SET parked_front_id=? WHERE id=?", (previous_front, equipment_id))


def save_fert_equipment(user_id: int, payload: Any, *, equipment_id: int | None = None, partial: bool = False) -> dict[str, Any]:
    """Cadastro e situação do equipamento (com o histórico de quem mudou e quando)."""
    data = _clean_equipment(payload, partial=partial and equipment_id is not None)
    now = int(time.time())
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, data["unit"], edit=True)
        validate_actor(conn, user_id)
        try:
            if equipment_id is None:
                equipment_id = _create(conn, data, user_id, now)
            else:
                _update(conn, data, equipment_id, user_id, now)
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"O {EQUIPMENT_KINDS[data['kind']]} {data['prefix']} já está cadastrado nesta unidade.") from exc
        return one_equipment(conn, equipment_id)


def delete_fert_equipment(user_id: int, unit_code: Any, equipment_id: int) -> None:
    unit = fert_unit(unit_code)
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, unit, edit=True)
        validate_actor(conn, user_id)
        row = conn.execute("SELECT * FROM production_fert_equipment WHERE id=? AND unit_code=?",
                           (equipment_id, unit)).fetchone()
        if not row:
            raise ValueError("Equipamento não encontrado nesta unidade.")
        item = {"id": equipment_id, "prefix": row["prefix"], "kind": row["kind"]}
        # Sai das frentes onde estava (senão a frente guarda um equipamento que não existe mais).
        _release_from_plans(conn, unit, today(), item, "excluído da frota", user_id)
        conn.execute("DELETE FROM production_fert_equipment WHERE id=?", (equipment_id,))
        log_event(conn, unit, today(), user_id, item, "delete", "Excluído da frota")
