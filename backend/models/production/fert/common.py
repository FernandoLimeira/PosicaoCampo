"""Fertirrigação: constantes, unidade, frota e histórico de movimentações."""
from __future__ import annotations

import sqlite3
import time
from datetime import datetime
from typing import Any, Iterable

from ....services.fert_dimensioning import DEFAULTS
from ....services.front_identifiers import natural_key, normalize_label
from ....services.operational_shifts import FIELD_TIMEZONE
from ..access import _require_access
from ..common import _normalize_unit

FERT_UNITS = ("PPT", "NRD")
FERT_OPERATIONS = frozenset({"509", "524"})
EQUIPMENT_KINDS = {"tractor": "Trator", "truck": "CV"}
FUELS = {"diesel": "Diesel", "gas": "Gás"}
# Situação do trator/CV = status cadastrado na aba Status da Produção Agrícola (o mesmo da frente). O
# grupo do status decide a conta: "Em atividade" e "Aguardando atividade" contam e podem ser alocados;
# "Solo úmido" e "Parado" ficam fora — o trator continua na frente sem contar (como "Tratores na
# oficina" da planilha) e o CV sai da frente. Um status novo segue o grupo dele.
ALLOCATABLE_GROUPS = frozenset({"active", "waiting"})
# Etapa do CV no ciclo, informada pelo analista (a alocação já põe o CV "indo carregado").
CYCLE_STAGES = {"loading": "Carregando na base", "loaded": "Indo carregado",
                "waiting_unload": "Aguardando descarregamento",
                "unloading": "Descarregando na frente", "empty": "Voltando vazio", "refueling": "Abastecimento no posto"}
WAITING_UNLOAD_NAMES = frozenset({"aguardando descarregamento", "aguardando descarregamento na frente"})
CYCLE_COLORS = {"amber": "Âmbar", "green": "Verde", "sky": "Azul médio", "blue": "Azul escuro",
                "violet": "Roxo", "rose": "Rosa", "teal": "Verde-azulado", "slate": "Cinza"}
# Situações da versão anterior (lista fixa), ainda gravadas em frotas antigas: valem pelo grupo.
LEGACY_STATUS_GROUPS = {"active": "active", "available": "waiting", "workshop": "stopped",
                        "no_driver": "stopped", "support": "stopped", "inactive": "stopped"}
# Bases de carregamento de cada unidade (aba BASE GERAL da planilha).
FERT_BASES = {"PPT": ("USINA", "RAPOSO"), "NRD": ("SANTA CRUZ", "BIÉ", "CASA BRANCA")}
MAX_EQUIPMENT = 300

_EQUIPMENT_SELECT = """SELECT e.*, u.name AS changed_by_name, g.name AS gas_by_name FROM production_fert_equipment e
    LEFT JOIN auth.users u ON u.id=e.status_changed_by
    LEFT JOIN auth.users g ON g.id=e.gas_updated_by"""


def fert_unit(unit_code: Any) -> str:
    unit = _normalize_unit(unit_code)
    if unit not in FERT_UNITS:
        raise ValueError("A fertirrigação está disponível para o Polo SP (PPT e NRD).")
    return unit


def fert_access(conn: sqlite3.Connection, user_id: int, unit: str, *, edit: bool = False) -> dict[str, bool]:
    """Acesso à Fertirrigação: a unidade liberada na Produção Agrícola e o módulo Fertirrigação
    (Consultar / Editar) na tela de Usuários. Administrador tem tudo."""
    access = _require_access(conn, user_id, unit=unit)
    if access["role"] == "admin":
        return {"view": True, "edit": True, "configure_cycle": True}
    row = conn.execute("SELECT can_view,can_fill FROM auth.user_module_permissions WHERE user_id=? AND module_key='fert'",
                       (user_id,)).fetchone()
    view = bool(row and row["can_view"])
    can_edit = view and bool(row["can_fill"])
    if not view:
        raise PermissionError("Você não possui acesso à Fertirrigação.")
    if edit and not can_edit:
        raise PermissionError("Você possui acesso somente para consulta na Fertirrigação.")
    return {"view": True, "edit": can_edit, "configure_cycle": can_edit and set(FERT_UNITS).issubset(access["units"])}


def cycle_stages(conn: sqlite3.Connection) -> dict[str, dict[str, str]]:
    stages = {key: {"key": key, "name": name, "phase": key} for key, name in CYCLE_STAGES.items()}
    for row in conn.execute("SELECT id,name,phase,color_key FROM production_fert_cycle_operations ORDER BY id"):
        key = f"operation-{row['id']}"
        waiting = normalize_label(row["name"]) in WAITING_UNLOAD_NAMES
        stages[key] = {"key": key, "name": row["name"], "phase": "waiting_unload" if waiting else row["phase"]}
        if not waiting and row["color_key"] in CYCLE_COLORS:
            stages[key]["color"] = row["color_key"]
    return stages


def today() -> str:
    return datetime.now(FIELD_TIMEZONE).date().isoformat()


def base_key(name: Any) -> str:
    """Mesma base escrita de jeitos diferentes: "BASE STA CRUZ", "Santa Cruz", "BIE"/"BIÉ"."""
    text = normalize_label(name).upper()
    if text.startswith("BASE "):
        text = text[len("BASE "):]
    return text.replace("STA ", "SANTA ").replace("STO ", "SANTO ").strip()


def parse_front_id(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Frente inválida.") from exc
    if isinstance(value, bool) or not 0 < number < 2 ** 63:
        raise ValueError("Frente inválida.")
    return number


def require_unit_front(conn: sqlite3.Connection, front: int, unit: str) -> None:
    if not conn.execute("SELECT 1 FROM production_service_front_units WHERE service_front_id=? AND unit_code=?",
                        (front, unit)).fetchone():
        raise ValueError("Frente não encontrada nesta unidade.")


def dispatch_locked_fronts(conn: sqlite3.Connection, unit: str) -> set[int]:
    return {row[0] for row in conn.execute(
        "SELECT service_front_id FROM production_fert_front_locks WHERE unit_code=?", (unit,))}


def all_equipment_stopped(ids: Iterable[int], equipment: dict[int, dict[str, Any]]) -> bool:
    assigned = [equipment[item_id] for item_id in ids if item_id in equipment]
    return bool(assigned) and not any(item["working"] for item in assigned)


def front_names(conn: sqlite3.Connection) -> dict[int, str]:
    return dict(conn.execute("SELECT id,name FROM production_service_fronts").fetchall())


def log_event(conn: sqlite3.Connection, unit: str, work_date: str, user_id: int, equipment: dict[str, Any] | None,
              action: str, detail: str, *, front_id: int | None = None,
              completed_phase: str | None = None, cycle_work_seconds: int | None = None) -> None:
    """Histórico do dia. ``front_id``: frente de destino quando o equipamento entra numa frente."""
    conn.execute(
        """INSERT INTO production_fert_events(unit_code,work_date,equipment_id,prefix,kind,action,detail,service_front_id,
               created_by,created_at,completed_phase,cycle_work_seconds) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (unit, work_date, equipment["id"] if equipment else None, equipment["prefix"] if equipment else "",
         equipment["kind"] if equipment else "", action, detail[:300], front_id, user_id, int(time.time()),
         completed_phase, cycle_work_seconds),
    )


class StatusCatalog:
    """Status cadastrados (aba Status): nome e grupo pelo código, e o status padrão de cada grupo
    (o primeiro pela ordem do cadastro). Status apagado do cadastro continua com nome e grupo."""

    def __init__(self, conn: sqlite3.Connection):
        self.items: dict[str, dict[str, Any]] = {}
        rows = conn.execute(
            """SELECT code,name,style_key,position,1 AS active FROM production_statuses WHERE is_active=1
               UNION ALL SELECT code,name,style_key,position,0 FROM production_status_history
               ORDER BY active DESC, position, name COLLATE NOCASE""").fetchall()
        for row in rows:
            self.items.setdefault(row["code"].casefold(), {
                "code": row["code"], "name": row["name"], "group": row["style_key"], "active": bool(row["active"])})

    def options(self) -> list[dict[str, Any]]:
        return [{"code": item["code"], "name": item["name"], "group": item["group"]}
                for item in self.items.values() if item["active"]]

    def default(self, group: str) -> dict[str, Any] | None:
        return next((item for item in self.items.values() if item["active"] and item["group"] == group), None)

    def info(self, code: Any) -> dict[str, Any]:
        key = str(code or "").casefold()
        if key in LEGACY_STATUS_GROUPS:
            group = LEGACY_STATUS_GROUPS[key]
            found = self.default(group)
            return {"code": found["code"] if found else key, "name": found["name"] if found else key, "group": group}
        item = self.items.get(key)
        return item or {"code": str(code or ""), "name": str(code or "—"), "group": "waiting"}

    def working(self, code: Any) -> bool:
        return self.info(code)["group"] in ALLOCATABLE_GROUPS

    def resolve(self, code: Any) -> str:
        """Código de um status ativo do cadastro (o que a tela envia)."""
        item = self.items.get(str(code or "").strip().casefold())
        if not item or not item["active"]:
            raise ValueError("Situação inválida: escolha um status do cadastro (aba Status).")
        return item["code"]

    def free_status(self) -> str:
        """Situação de quem fica livre (cadastro novo e quem sai da frente): o primeiro "Aguardando"."""
        found = self.default("waiting") or self.default("active")
        if not found:
            raise ValueError("Cadastre um status do grupo Aguardando atividade na aba Status.")
        return found["code"]


def equipment_payload(row: sqlite3.Row, catalog: StatusCatalog) -> dict[str, Any]:
    tank = row["gas_tank_capacity"]
    status = catalog.info(row["status"])
    group = status["group"]
    raw_status = row["status"].casefold()
    in_maintenance = row["kind"] == "tractor" and group == "stopped" and (
        raw_status == "workshop" if raw_status in LEGACY_STATUS_GROUPS
        else not {"manutencao", "oficina"}.isdisjoint(normalize_label(status["name"]).split())
    )
    return {
        "id": int(row["id"]), "kind": row["kind"], "prefix": row["prefix"],
        "capacity_m3": row["capacity_m3"], "notes": row["notes"] or "",
        "status": status["code"], "status_name": status["name"], "status_group": group,
        "working": group in ALLOCATABLE_GROUPS, "in_maintenance": in_maintenance,
        "status_changed_at": int(row["status_changed_at"] or 0), "status_changed_by": row["changed_by_name"],
        "fuel": row["fuel"] or "diesel", "gas_level_pct": row["gas_level_pct"],
        "gas_tank": {"capacity": tank, "unit": row["gas_tank_unit"]} if tank is not None else None,
        "gas_updated_at": int(row["gas_updated_at"] or 0), "gas_updated_by": row["gas_by_name"],
        "cycle_stage": row["cycle_stage"] or "", "cycle_stage_at": int(row["cycle_stage_at"] or 0),
        "cycle_check_at": row["cycle_check_at"], "cycle_tractors": row["cycle_tractors"],
        "parked_front_id": row["parked_front_id"],
    }


def unit_equipment(conn: sqlite3.Connection, unit: str, catalog: StatusCatalog | None = None) -> list[dict[str, Any]]:
    """Frota da unidade com a situação pelo cadastro: código, nome, grupo e se entra na conta."""
    catalog = catalog or StatusCatalog(conn)
    items = [equipment_payload(row, catalog) for row in conn.execute(f"{_EQUIPMENT_SELECT} WHERE e.unit_code=?", (unit,))]
    items.sort(key=lambda item: (item["kind"], natural_key(item["prefix"])))
    return items


def one_equipment(conn: sqlite3.Connection, equipment_id: int) -> dict[str, Any]:
    row = conn.execute(f"{_EQUIPMENT_SELECT} WHERE e.id=?", (equipment_id,)).fetchone()
    return equipment_payload(row, StatusCatalog(conn))


def set_stage(conn: sqlite3.Connection, equipment_id: int, stage: str, *, unloading_tractors: int | None = None) -> None:
    """Etapa do CV no ciclo e a hora em que entrou nela (vazio = fora de frente)."""
    conn.execute("""UPDATE production_fert_equipment SET cycle_stage=?, cycle_stage_at=?, cycle_check_at=NULL,
                    cycle_tractors=? WHERE id=?""",
                 (stage, int(time.time()) if stage else None, unloading_tractors, equipment_id))


def set_status(conn: sqlite3.Connection, item: dict[str, Any], status: str, user_id: int) -> None:
    now = int(time.time())
    conn.execute(
        """UPDATE production_fert_equipment SET status=?,status_changed_by=?,status_changed_at=?,updated_by=?,updated_at=?
           WHERE id=?""",
        (status, user_id, now, user_id, now, item["id"]),
    )
    item["status"] = status


def plan_params(plan: dict[str, Any]) -> dict[str, Any]:
    """Parâmetros da conta gravados no plano (em branco = padrão da planilha). O ha/hora é sempre o
    digitado, como na planilha (planos antigos com "ha/hora pela velocidade" usam o digitado)."""
    return {key: plan.get(key) for key in DEFAULTS}
