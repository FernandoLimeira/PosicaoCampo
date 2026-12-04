"""Fertirrigação: painel do dia (frentes dimensionadas, frota, recomendações e movimentações)."""
from __future__ import annotations

import sqlite3
from statistics import median
from typing import Any

from ....services.fert_dimensioning import (
    DEFAULTS, calculate, gas_pct_per_trip, gas_trips, totals,
)
from ....services.front_identifiers import natural_key
from ...storage import connection
from ..common import _normalize_work_date
from .common import (
    CYCLE_COLORS, EQUIPMENT_KINDS, StatusCatalog, all_equipment_stopped, base_key, cycle_stages, dispatch_locked_fronts,
    fert_access, fert_unit, plan_params, unit_equipment,
)
from .sources import OrderBook, SectorPlaces, fert_items, front_operations, read_plans
from .week import week_plan


def _source(planned: Any, value: Any, fallback: str) -> str:
    return "plano" if planned is not None else (fallback if value is not None else "")


def _front(places: SectorPlaces, front_id: int, entry: dict[str, Any],
           plan: dict[str, Any], orders: dict[str, Any], by_id: dict[int, dict[str, Any]]) -> dict[str, Any]:
    bases = places.base_options(entry["sector"])
    with_radius = [option for option in bases if option["radius_km"] is not None]
    base = plan.get("base") or (with_radius[0]["base"] if len(with_radius) == 1 else "")
    table_radius = next((option["radius_km"] for option in bases if base_key(option["base"]) == base_key(base)), None)
    flow = plan["flow_m3_ha"] if plan.get("flow_m3_ha") is not None else orders["flow_m3_ha"]
    radius = table_radius  # raio do setor + base (digitado na configuração da frente)
    params = plan_params(plan)
    typed = {key: plan.get(key) for key in DEFAULTS}  # como o analista gravou (o popup mostra estes)
    tractors = [by_id[i] for i in plan.get("tractors", []) if i in by_id and by_id[i]["kind"] == "tractor"]
    trucks = [by_id[i] for i in plan.get("trucks", []) if i in by_id and by_id[i]["kind"] == "truck"]
    working = lambda items: sum(1 for item in items if item["working"])  # noqa: E731
    calc = calculate(tractors=working(tractors), trucks=working(trucks), flow_m3_ha=flow, radius_km=radius,
                     tratos=orders["tratos"], **params)
    return {
        "service_front_id": front_id, "name": entry["front_name"],
        "sector": entry["sector"], "section": entry.get("section") or "",
        # Fazenda: a do lançamento; sem ela, a do raio do setor ou a da base de setores.
        "farm": entry.get("farm") or (places.place(entry["sector"], base)["farm"] if entry["sector"] else ""),
        "status": entry.get("status") or "", "operation": entry.get("operation") or "",
        "orders": orders, "base_options": bases, "base": base,
        "flow_m3_ha": flow, "flow_source": _source(plan.get("flow_m3_ha"), flow, "O.S."),
        "radius_km": radius,
        "params": {**typed, "gas_pct_per_trip": plan.get("gas_pct_per_trip")},
        "gas_pct_per_trip": gas_pct_per_trip(radius, plan.get("gas_pct_per_trip")),
        "tractors": [item["id"] for item in tractors], "trucks": [item["id"] for item in trucks],
        "plan_date": plan.get("work_date"), "plan_carried": bool(plan.get("carried")),
        "plan_updated_by": plan.get("updated_by", ""), "plan_updated_at": plan.get("updated_at", 0),
        "plan_version": plan.get("version", ""),
        "calc": calc,
    }


def _locate(equipment: list[dict[str, Any]], fronts: list[dict[str, Any]]) -> None:
    """Onde está cada equipamento hoje e, no CV a gás, quantas viagens ainda faz no raio da frente."""
    location = {}
    for front in fronts:
        for item_id in front["tractors"] + front["trucks"]:
            location[item_id] = {"front_id": front["service_front_id"], "front": front["name"],
                                 "recommendation": front["orders"]["recommendation"],
                                 "gas_pct_per_trip": front["gas_pct_per_trip"]}
    for item in equipment:
        item["front"] = location.get(item["id"])
        item["gas_trips"] = (gas_trips(item["gas_level_pct"], item["front"]["gas_pct_per_trip"])
                             if item["fuel"] == "gas" and item["front"] else None)


def _send_times(conn: sqlite3.Connection, unit: str, work_date: str, fronts: list[dict[str, Any]]) -> None:
    """Controle de envio de CVs: último CV que saiu carregado (alocado, trocado ou "indo carregado") para cada frente no dia e a hora
    prevista do próximo = último envio + intervalo de saída da frente ("saída a cada")."""
    last = dict(conn.execute(
        """SELECT service_front_id, MAX(created_at) FROM production_fert_events
           WHERE unit_code=? AND work_date=? AND kind='truck' AND action IN ('allocate','move','dispatch')
             AND service_front_id IS NOT NULL GROUP BY service_front_id""", (unit, work_date)).fetchall())
    for front in fronts:
        sent = last.get(front["service_front_id"])
        interval = front["calc"]["interval_min"]
        front["last_sent_at"] = int(sent) if sent else None
        front["next_send_at"] = int(sent + interval * 60) if sent and interval else None


def _cycle_revision(conn: sqlite3.Connection, unit: str, work_date: str) -> int:
    row = conn.execute("SELECT MAX(id) FROM production_fert_events WHERE unit_code=? AND work_date=?", (unit, work_date)).fetchone()
    return int(row[0] or 0)


def fert_cycle_revision(user_id: int, unit_code: Any, work_date: Any) -> dict[str, int]:
    unit = fert_unit(unit_code)
    selected_date = _normalize_work_date(work_date)
    with connection() as conn:
        fert_access(conn, user_id, unit)
        return {"revision": _cycle_revision(conn, unit, selected_date)}


def _cycle_estimates(conn: sqlite3.Connection, unit: str, fronts: list[dict[str, Any]]) -> None:
    samples: dict[tuple[int, str], list[int]] = {}
    for row in conn.execute(
        """SELECT service_front_id, completed_phase, cycle_work_seconds FROM (
               SELECT service_front_id, completed_phase, cycle_work_seconds,
                      ROW_NUMBER() OVER (PARTITION BY service_front_id, completed_phase ORDER BY id DESC) AS recent
               FROM production_fert_events WHERE unit_code=? AND cycle_work_seconds IS NOT NULL
           ) WHERE recent<=5""", (unit,),
    ):
        samples.setdefault((row[0], row[1]), []).append(row[2])
    for front in fronts:
        front_id, tractors = front["service_front_id"], front["calc"]["tractors"]
        params = front["params"]
        loading = samples.get((front_id, "loading"))
        unloading = samples.get((front_id, "unloading"))
        load_h = params["load_h"] if params["load_h"] is not None else DEFAULTS["load_h"]
        aux_h = params["aux_h"] if params["aux_h"] is not None else DEFAULTS["aux_h"]
        # A mediana da carga é em segundos. Na descarga, cada amostra foi normalizada pelos tratores.
        front["cycle_estimates"] = {
            "loading": median(loading) if loading else load_h * 3600,
            "unloading": (median(unloading) if unloading else aux_h * 3600) / tractors if tractors else None,
        }


def fert_overview(user_id: int, unit_code: Any, work_date: Any) -> dict[str, Any]:
    """Painel da fertirrigação: frentes, dimensionamento, frota, recomendações e movimentações."""
    unit = fert_unit(unit_code)
    selected_date = _normalize_work_date(work_date)
    with connection() as conn:
        access = fert_access(conn, user_id, unit)
        cycle_revision = _cycle_revision(conn, unit, selected_date)
        catalog = StatusCatalog(conn)
        equipment = unit_equipment(conn, unit, catalog)
        by_id = {item["id"]: item for item in equipment}
        plans = read_plans(conn, unit, selected_date)
        book = OrderBook(conn)
        places = SectorPlaces(conn)
        entries = fert_items(conn, unit, selected_date)
        sectors = [entry["sector"] for entry in entries.values()]
        book.prefetch(sectors)
        places.prefetch(sectors)
        locked_fronts = dispatch_locked_fronts(conn, unit)
        fronts = []
        for front_id, entry in sorted(entries.items(),
                                      key=lambda pair: natural_key(pair[1]["front_name"])):
            operations = front_operations(entry)
            orders = book.details(entry["sector"], entry.get("section") or "", operations,
                                  plans.get(front_id, {}).get("order_number", ""))
            front = _front(places, front_id, entry, plans.get(front_id, {}), orders, by_id)
            front["fert_operations"] = operations
            front["dispatch_locked"] = front_id in locked_fronts
            front["dispatch_stopped"] = all_equipment_stopped(front["tractors"] + front["trucks"], by_id)
            fronts.append(front)
        _locate(equipment, fronts)
        _send_times(conn, unit, selected_date, fronts)
        _cycle_estimates(conn, unit, fronts)
        # Frota por tipo: livres (contam e estão sem frente), fora de operação e quantos em cada status.
        fleet = {}
        for kind in EQUIPMENT_KINDS:
            items = [item for item in equipment if item["kind"] == kind]
            by_status: dict[str, int] = {}
            for item in items:
                by_status[item["status"]] = by_status.get(item["status"], 0) + 1
            fleet[kind] = {"total": len(items), "free": sum(1 for item in items if item["working"] and not item["front"]),
                           "out": sum(1 for item in items if not item["working"]), "by_status": by_status}
        events = [dict(row) for row in conn.execute(
            """SELECT ev.prefix,ev.kind,ev.action,ev.detail,ev.created_at,COALESCE(u.name,'') AS user
               FROM production_fert_events ev LEFT JOIN auth.users u ON u.id=ev.created_by
               WHERE ev.unit_code=? AND ev.work_date=? ORDER BY ev.id DESC LIMIT 60""",
            (unit, selected_date),
        )]
        week = week_plan(conn, unit, selected_date, fronts, plans, book, places)
        stages = list(cycle_stages(conn).values())
    return {
        "unit": unit, "work_date": selected_date, "fronts": fronts, "totals": totals(fronts),
        "equipment": equipment, "fleet": fleet, "statuses": catalog.options(), "events": events, "defaults": DEFAULTS, "week": week,
        "cycle_stages": stages, "cycle_colors": CYCLE_COLORS,
        "cycle_revision": cycle_revision,
        "permissions": {"edit": access["edit"], "configure_cycle": access["configure_cycle"]},
    }
