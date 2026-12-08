"""Fertirrigação: gravação do plano do dia da frente (base, parâmetros, tratores e CVs).

Equipamento que está em outra frente muda de frente aqui mesmo (o analista não precisa tirar de
lá antes). O CV só muda se a recomendação de produtos das duas frentes for a mesma; trator muda
livre. Frente que não está mais com 509/524 no dia não segura equipamento: ele sai do plano
antigo dela sem conferência (a tela mostra esse equipamento como disponível).
"""
from __future__ import annotations

import sqlite3
import time
from typing import Any

from ....services.fert_dimensioning import clean_params
from ....services.front_identifiers import normalize_label
from ...storage import connection, validate_actor
from ..common import _clean_text, _normalize_work_date
from .common import (
    EQUIPMENT_KINDS, MAX_EQUIPMENT, StatusCatalog, all_equipment_stopped, base_key, fert_access, fert_unit,
    CYCLE_COLORS, WAITING_UNLOAD_NAMES, cycle_stages, dispatch_locked_fronts, front_names, log_event, parse_front_id, require_unit_front,
    set_stage, set_status, unit_equipment,
)
from .sources import (
    OrderBook, SectorPlaces, fert_items, front_operations, plan_equipment, read_plans, save_sector_radius,
    without_equipment, write_plan,
)

CYCLE_CHECK_TARGETS = {"loading": ("loaded",), "loaded": ("waiting_unload", "unloading"), "unloading": ("empty",)}
CYCLE_RECHECK_SECONDS = 10 * 60


def _ids(value: Any, field: str) -> list[int]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_EQUIPMENT:
        raise ValueError(f"Lista de {field} inválida.")
    ids = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int) or item <= 0:
            raise ValueError(f"Lista de {field} inválida.")
        if item not in ids:
            ids.append(item)
    return ids


def _clean_plan(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Plano inválido.")
    raw = payload.get("params") or {}
    if not isinstance(raw, dict):
        raise ValueError("Parâmetros inválidos.")
    stored = {key: value for key, value in clean_params(raw).items() if value is not None}
    # O raio não fica no plano: é do setor + base (vale para os próximos dias e para a semana).
    radius = stored.pop("radius_km", None)
    stored.update({"base": _clean_text(raw.get("base"), "a base", 60),
                   "order_number": _clean_text(raw.get("order_number"), "a O.S.", 20),
                   "tractors": _ids(payload.get("tractors"), "tratores"), "trucks": _ids(payload.get("trucks"), "CVs")})
    version = payload.get("version")
    if version is not None and not isinstance(version, str):
        raise ValueError("Versão do plano inválida.")
    return {"unit": fert_unit(payload.get("unit_code")), "work_date": _normalize_work_date(payload.get("work_date")),
            "front": parse_front_id(payload.get("service_front_id")), "plan": stored, "radius": radius,
            "version": version}


class _Move:
    """Conferência da troca de frente de um CV (mesma recomendação de produtos)."""

    def __init__(self, conn: sqlite3.Connection, unit: str, work_date: str, names: dict[int, str],
                 orders: dict[int, str]):
        self.items = fert_items(conn, unit, work_date)
        self.book = OrderBook(conn)
        self.names = names
        self.orders = orders  # O.S. escolhida de cada frente (a do plano que está sendo gravado vale)

    def recommendation(self, front: int) -> dict[str, Any] | None:
        entry = self.items.get(front)
        if not entry:
            return None
        return self.book.details(entry["sector"], entry.get("section") or "", front_operations(entry),
                                 self.orders.get(front, ""))

    def check_truck(self, item: dict[str, Any], owner: int, target: int) -> None:
        mine, theirs = self.recommendation(target), self.recommendation(owner)
        key_mine = (mine or {}).get("recommendation_key", "")
        key_theirs = (theirs or {}).get("recommendation_key", "")
        if not key_mine or not key_theirs:
            raise ValueError(f"CV {item['prefix']} está na {self.names.get(owner, owner)}: sem a recomendação de "
                             "produtos na O.S. das duas frentes não dá para conferir a troca.")
        if key_mine != key_theirs:
            raise ValueError(f"CV {item['prefix']} não pode ir da {self.names.get(owner, owner)} para a "
                             f"{self.names.get(target, target)}: a recomendação é diferente "
                             f"({' + '.join(theirs['recommendation'])} × {' + '.join(mine['recommendation'])}).")


def _apply_plan(conn: sqlite3.Connection, unit: str, work_date: str, front: int, stored: dict[str, Any],
                user_id: int, *, reactivate_id: int | None = None) -> tuple[set[int], _Move]:
    """Grava o plano da frente: confere a frota, faz as trocas de frente (CV só com a mesma
    recomendação), atualiza a situação dos equipamentos e registra o histórico."""
    names = front_names(conn)
    catalog = StatusCatalog(conn)
    equipment = {item["id"]: item for item in unit_equipment(conn, unit, catalog)}
    plans = read_plans(conn, unit, work_date)
    orders = {front_id: plan.get("order_number", "") for front_id, plan in plans.items()}
    orders[front] = stored.get("order_number", "")
    move = _Move(conn, unit, work_date, names, orders)
    previous = set(plan_equipment(plans.get(front, {})))
    # CV só entra em frente com ao menos 1 trator na conta (Em atividade ou Aguardando): sem trator a
    # frente não aplica e a necessidade de CVs é zero.
    new_trucks = set(stored["trucks"]) - previous
    if reactivate_id is not None:
        new_trucks.add(reactivate_id)
    if new_trucks and front in dispatch_locked_fronts(conn, unit):
        raise ValueError(f"A {names.get(front, front)} está bloqueada para novos envios.")
    if new_trucks and all_equipment_stopped(previous, equipment):
        raise ValueError(f"A {names.get(front, front)} está bloqueada: todos os equipamentos estão fora de operação.")
    if new_trucks and not any(equipment.get(item_id, {}).get("working") and equipment[item_id]["kind"] == "tractor"
                              for item_id in stored["tractors"]):
        raise ValueError(f"A {names.get(front, front)} não tem trator em atividade: configure ao menos 1 trator "
                         "na frente antes de enviar CV.")
    if reactivate_id is not None:
        active = catalog.default("active")
        if not active:
            raise ValueError("Cadastre uma situação do grupo Em atividade para reativar o CV.")
        item = equipment[reactivate_id]
        log_event(conn, unit, work_date, user_id, item, "status", f"{item['status_name']} → {active['name']}")
        set_status(conn, item, active["code"], user_id)
        item.update(working=True, status_group="active")
        conn.execute("UPDATE production_fert_equipment SET parked_front_id=NULL WHERE id=?", (reactivate_id,))
    taken_from: dict[int, set[int]] = {}
    moved: set[int] = set()
    for ids, kind in ((stored["tractors"], "tractor"), (stored["trucks"], "truck")):
        for item_id in ids:
            item = equipment.get(item_id)
            if not item or item["kind"] != kind:
                raise ValueError("Equipamento não encontrado na frota da unidade.")
            if item_id not in previous and not item["working"]:
                raise ValueError(f"{EQUIPMENT_KINDS[kind]} {item['prefix']} está em "
                                 f"{item['status_name'].lower()}: mude a situação antes.")
            for owner, plan in plans.items():
                if owner == front or item_id not in plan_equipment(plan):
                    continue
                if owner in move.items:  # frente com fertirrigação no dia: troca de frente conferida
                    if kind == "truck":
                        move.check_truck(item, owner, front)
                    moved.add(item_id)
                taken_from.setdefault(owner, set()).add(item_id)
    # Tira da frente de origem (no plano do dia) o que veio para esta.
    for owner, ids in taken_from.items():
        write_plan(conn, unit, work_date, owner, without_equipment(plans[owner], ids), user_id)
        for item_id in ids & moved:
            log_event(conn, unit, work_date, user_id, equipment[item_id], "move",
                      f"{names.get(owner, owner)} → {names.get(front, front)}", front_id=front)
    selected = set(stored["tractors"]) | set(stored["trucks"])
    for item_id in selected - previous - moved:
        log_event(conn, unit, work_date, user_id, equipment[item_id], "allocate", f"Alocado na {names.get(front, front)}",
                  front_id=front)
    for item_id in new_trucks:
        set_stage(conn, item_id, "loaded")  # alocado = saiu da base carregado para esta frente
    if reactivate_id in previous:
        log_event(conn, unit, work_date, user_id, equipment[reactivate_id], "dispatch",
                  f"Saiu carregado para a {names.get(front, front)}", front_id=front)
    for item_id in previous - selected:
        if item_id in equipment:
            set_stage(conn, item_id, "")
            log_event(conn, unit, work_date, user_id, equipment[item_id], "release", f"Saiu da {names.get(front, front)}")
            # Saiu da frente em atividade: fica "aguardando" (livre para outra frente).
            if equipment[item_id]["status_group"] == "active":
                set_status(conn, equipment[item_id], catalog.free_status(), user_id)
    for item_id in selected:
        # Entrou na frente aguardando: passa para o primeiro status "Em atividade" do cadastro.
        busy = catalog.default("active")
        if equipment[item_id]["status_group"] == "waiting" and busy:
            set_status(conn, equipment[item_id], busy["code"], user_id)
    write_plan(conn, unit, work_date, front, stored, user_id)
    return moved, move


def save_fert_plan(user_id: int, payload: Any) -> dict[str, Any]:
    """Grava o plano do dia da frente (popup), com as trocas de frente e o histórico."""
    clean = _clean_plan(payload)
    unit, work_date, front, stored = clean["unit"], clean["work_date"], clean["front"], clean["plan"]
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, unit, edit=True)
        validate_actor(conn, user_id)
        require_unit_front(conn, front, unit)
        # Edição simultânea: o popup foi aberto com uma versão do plano; se outra pessoa gravou a
        # frente depois (plano ou troca de CV), não sobrescreve sem ver o que mudou.
        current = read_plans(conn, unit, work_date).get(front)
        if clean["version"] is not None and clean["version"] != (current or {}).get("version", ""):
            who = (current or {}).get("updated_by") or "outra pessoa"
            raise ValueError(f"A frente foi alterada por {who} enquanto o popup estava aberto. "
                             "Feche e abra a frente de novo para ver a versão atual.")
        moved, move = _apply_plan(conn, unit, work_date, front, stored, user_id)
        if clean["radius"] is not None:
            entry = move.items.get(front) or {}
            if not entry.get("sector") or not stored["base"]:
                raise ValueError("Para gravar o raio, a frente precisa do setor lançado e da base de carregamento.")
            # Só grava (e registra quem digitou) quando o raio mudou.
            place = SectorPlaces(conn).place(entry["sector"], stored["base"])
            if place["radius_km"] != clean["radius"] or base_key(place["base"]) != base_key(stored["base"]):
                save_sector_radius(conn, entry["sector"], stored["base"], clean["radius"], user_id,
                                   farm=entry.get("farm") or "")
    return {"ok": True, "moved": len(moved)}


def _raw_plan(plan: dict[str, Any], fleet: set[int]) -> dict[str, Any]:
    """Plano gravado (ou copiado do último dia) sem os campos de leitura, pronto para regravar.
    Equipamento que não está mais na frota (excluído) sai da lista."""
    stored = {key: value for key, value in plan.items()
              if key not in {"work_date", "carried", "updated_at", "updated_by", "version"}}
    stored.setdefault("base", "")
    stored["tractors"] = [item for item in stored.get("tractors", []) if item in fleet]
    stored["trucks"] = [item for item in stored.get("trucks", []) if item in fleet]
    return stored


def allocate_fert_equipment(user_id: int, payload: Any) -> dict[str, Any]:
    """Quadro de alocação: leva um CV/trator para uma frente (``service_front_id``) ou o libera
    (sem frente). Muda só a equipe; base e parâmetros do plano de cada frente ficam como estão."""
    if not isinstance(payload, dict):
        raise ValueError("Alocação inválida.")
    unit = fert_unit(payload.get("unit_code"))
    work_date = _normalize_work_date(payload.get("work_date"))
    equipment_id = _ids([payload.get("equipment_id")], "equipamentos")[0]
    target = payload.get("service_front_id")
    target = None if target in (None, "") else parse_front_id(target)
    reactivate = payload.get("reactivate", False)
    if type(reactivate) is not bool or (reactivate and target is None):
        raise ValueError("Confirmação de volta à atividade inválida.")
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, unit, edit=True)
        validate_actor(conn, user_id)
        fleet = unit_equipment(conn, unit)
        item = next((entry for entry in fleet if entry["id"] == equipment_id), None)
        fleet_ids = {entry["id"] for entry in fleet}
        if not item:
            raise ValueError("Equipamento não encontrado na frota da unidade.")
        if reactivate and (item["kind"] != "truck" or item["status_group"] != "stopped"):
            raise ValueError("A situação do equipamento mudou. Reabra a alocação e confira a situação atual.")
        key = "trucks" if item["kind"] == "truck" else "tractors"
        plans = read_plans(conn, unit, work_date)
        fronts = fert_items(conn, unit, work_date)
        if target is None:
            owner = next((front for front, plan in plans.items()
                          if front in fronts and equipment_id in plan_equipment(plan)), None)
            if owner is None:
                raise ValueError(f"{EQUIPMENT_KINDS[item['kind']]} {item['prefix']} já está disponível.")
            _apply_plan(conn, unit, work_date, owner, without_equipment(_raw_plan(plans[owner], fleet_ids), {equipment_id}),
                        user_id)
            return {"ok": True, "moved": 0, "released": True}
        require_unit_front(conn, target, unit)
        if target not in fronts:
            raise ValueError("A frente não está com fertirrigação no dia.")
        stored = _raw_plan(plans.get(target, {}), fleet_ids)
        if equipment_id in stored[key] and not reactivate:
            return {"ok": True, "moved": 0}
        if equipment_id not in stored[key]:
            stored[key].append(equipment_id)
        moved, _ = _apply_plan(conn, unit, work_date, target, stored, user_id, reactivate_id=equipment_id if reactivate else None)
    return {"ok": True, "moved": len(moved)}


def save_fert_front_lock(user_id: int, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict) or not isinstance(payload.get("locked"), bool):
        raise ValueError("Bloqueio da frente inválido.")
    unit = fert_unit(payload.get("unit_code"))
    work_date = _normalize_work_date(payload.get("work_date"))
    front = parse_front_id(payload.get("service_front_id"))
    locked = payload["locked"]
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, unit, edit=True)
        validate_actor(conn, user_id)
        require_unit_front(conn, front, unit)
        if locked:
            result = conn.execute("INSERT OR IGNORE INTO production_fert_front_locks VALUES (?,?)", (unit, front))
        else:
            result = conn.execute("DELETE FROM production_fert_front_locks WHERE unit_code=? AND service_front_id=?", (unit, front))
        if result.rowcount:
            name = front_names(conn).get(front, front)
            detail = f"Envios {'bloqueados' if locked else 'liberados'} · {name}"
            log_event(conn, unit, work_date, user_id, None, "lock" if locked else "unlock", detail, front_id=front)
    return {"locked": locked}


def save_fert_cycle_operation(user_id: int, payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Operação do ciclo inválida.")
    unit = fert_unit(payload.get("unit_code"))
    name = _clean_text(payload.get("name"), "o nome da operação", 60, required=True)
    name_key = normalize_label(name)
    phase = payload.get("phase")
    if not isinstance(phase, str) or phase not in {"loading", "loaded", "unloading", "empty"}:
        raise ValueError("Escolha uma fase do ciclo.")
    color = payload.get("color")
    if color is not None and (not isinstance(color, str) or color not in CYCLE_COLORS):
        raise ValueError("Escolha uma cor da paleta.")
    if not name_key:
        raise ValueError("Informe um nome válido para a operação.")
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not fert_access(conn, user_id, unit, edit=True)["configure_cycle"]:
            raise PermissionError("A configuração das etapas exige acesso à Fertirrigação em PPT e NRD.")
        validate_actor(conn, user_id)
        if name_key in WAITING_UNLOAD_NAMES or any(normalize_label(stage["name"]) == name_key for stage in cycle_stages(conn).values()):
            raise ValueError("Já existe uma etapa com esse nome.")
        result = conn.execute(
            "INSERT INTO production_fert_cycle_operations(name,name_key,phase,color_key,created_by,created_at) VALUES (?,?,?,?,?,?)",
            (name, name_key, phase, color, user_id, int(time.time())),
        )
        return {"key": f"operation-{result.lastrowid}", "name": name, "phase": phase, **({"color": color} if color else {})}


def save_fert_stage(user_id: int, payload: Any) -> dict[str, Any]:
    """Etapa do CV no ciclo da frente (ficha do CV): carregando na base, indo carregado, descarregando
    na frente ou voltando vazio, com a hora. "Indo carregado" é uma saída da base: conta para o
    controle de envio da frente (último envio e próximo previsto)."""
    if not isinstance(payload, dict):
        raise ValueError("Etapa inválida.")
    unit = fert_unit(payload.get("unit_code"))
    work_date = _normalize_work_date(payload.get("work_date"))
    equipment_id = _ids([payload.get("equipment_id")], "equipamentos")[0]
    stage = payload.get("stage")
    if not isinstance(stage, str):
        raise ValueError("Etapa inválida.")
    arrival = payload.get("arrival")
    check = payload.get("cycle_check")
    if arrival is not None and (stage != "unloading" or not isinstance(arrival, dict)
                                or type(arrival.get("front_id")) is not int
                                or type(arrival.get("departed_at")) is not int):
        raise ValueError("Confirmação de chegada inválida.")
    if check is not None and (arrival is not None or not isinstance(check, dict) or not isinstance(check.get("phase"), str)
                               or stage not in CYCLE_CHECK_TARGETS.get(check["phase"], ())
                               or type(check.get("front_id")) is not int or type(check.get("since")) is not int
                               or type(check.get("postpone")) is not bool
                               or (check.get("retry_at") is not None and type(check["retry_at"]) is not int)):
        raise ValueError("Confirmação da etapa inválida.")
    with connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        fert_access(conn, user_id, unit, edit=True)
        validate_actor(conn, user_id)
        stages = cycle_stages(conn)
        selected = stages.get(stage)
        if not selected:
            raise ValueError("Etapa inválida.")
        equipment = {entry["id"]: entry for entry in unit_equipment(conn, unit)}
        item = equipment.get(equipment_id)
        if not item or item["kind"] != "truck":
            raise ValueError("CV não encontrado na frota da unidade.")
        if not item["working"]:
            raise ValueError(f"CV {item['prefix']} está em {item['status_name'].lower()}: mude a situação antes.")
        fronts = fert_items(conn, unit, work_date)
        plans = read_plans(conn, unit, work_date)
        owner = next((front for front, plan in plans.items()
                      if front in fronts and equipment_id in plan.get("trucks", [])), None)
        if owner is None:
            raise ValueError(f"CV {item['prefix']} não está em nenhuma frente: aloque antes.")
        previous_phase = stages.get(item["cycle_stage"], {}).get("phase")
        if arrival is not None and (owner != arrival["front_id"] or previous_phase != "loaded"
                                    or item["cycle_stage_at"] != arrival["departed_at"]):
            raise ValueError(f"A viagem do CV {item['prefix']} mudou. Confira a etapa atual no painel.")
        if check is not None:
            if (owner != check["front_id"] or previous_phase != check["phase"]
                    or not item["cycle_stage_at"] or item["cycle_stage_at"] != check["since"]):
                raise ValueError(f"A etapa do CV {item['prefix']} mudou. Confira o painel.")
            if check["postpone"]:
                now = int(time.time())
                current_retry = item["cycle_check_at"]
                if current_retry != check.get("retry_at") or (current_retry is not None and current_retry > now):
                    return {"ok": True, "changed": False, "retry_at": current_retry}
                retry_at = now + CYCLE_RECHECK_SECONDS
                conn.execute("UPDATE production_fert_equipment SET cycle_check_at=? WHERE id=?", (retry_at, equipment_id))
                log_event(conn, unit, work_date, user_id, item, "cycle_postponed", "Previsão revista em 10 min", front_id=owner)
                return {"ok": True, "changed": True, "retry_at": retry_at}
        if item["cycle_stage"] == stage:
            return {"ok": True, "changed": False}
        phase = selected["phase"]
        same_phase = previous_phase == phase and bool(item["cycle_stage_at"])
        if phase == "loaded" and not same_phase and owner in dispatch_locked_fronts(conn, unit):
            raise ValueError("A frente está bloqueada para novos envios.")
        completed_phase = None
        work_seconds = None
        if (previous_phase, phase) in {("loading", "loaded"), ("unloading", "empty")} and item["cycle_stage_at"]:
            elapsed = int(time.time()) - item["cycle_stage_at"]
            workers = 1 if previous_phase == "loading" else item["cycle_tractors"]
            if elapsed > 0 and workers:
                completed_phase, work_seconds = previous_phase, elapsed * workers
        if same_phase:
            conn.execute("UPDATE production_fert_equipment SET cycle_stage=? WHERE id=?", (stage, equipment_id))
        else:
            workers = (sum(bool(equipment.get(tractor_id, {}).get("working")) for tractor_id in plans[owner].get("tractors", []))
                       if phase == "unloading" else None)
            set_stage(conn, equipment_id, stage, unloading_tractors=workers)
        name = front_names(conn).get(owner, owner)
        if phase == "loaded" and not same_phase:
            detail = f"Saiu carregado para a {name}"
            if stage != "loaded":
                detail += f" · {selected['name']}"
            log_event(conn, unit, work_date, user_id, item, "dispatch", detail, front_id=owner,
                      completed_phase=completed_phase, cycle_work_seconds=work_seconds)
        else:
            log_event(conn, unit, work_date, user_id, item, "stage", f"{selected['name']} · {name}", front_id=owner,
                      completed_phase=completed_phase, cycle_work_seconds=work_seconds)
    return {"ok": True, "changed": True}
