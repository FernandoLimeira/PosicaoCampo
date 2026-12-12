"""Catálogo único e verificações de acesso dos módulos operacionais.

Ausência de registro só é aceita para módulos anteriores à personalização, a fim
de manter acessos existentes. Todo novo cadastro feito pela interface grava um
registro explícito de cada módulo; negações nunca são representadas por DELETE.
"""
import time
from typing import Any

from .production import _access_from_conn, normalize_user_access, write_user_access
from .storage import auth_connection

# As chaves existentes são mantidas para preservar as permissões já gravadas.
# A apresentação em sete áreas é independente das chaves persistidas na API.
MODULES = (
    {"key": "reports", "name": "Produtividade", "description": "Análise de produtividade por frota e operador.", "edit": False, "group": "Relatório"},
    {"key": "returns", "name": "Mudanças de área", "description": "Analisar retornos, importar dados e editar layouts.", "edit": True, "group": "Relatório"},
    {"key": "dashboard", "name": "Posição de Campo", "description": "Consultar posições e editar apontamentos de campo.", "edit": True, "group": "CTT"},
    {"key": "equipment", "name": "Equipamentos", "description": "Acesso próprio às frotas, situações e transferências do CTT. A consulta também está disponível pela Posição de Campo.", "edit": True, "group": "CTT"},
    {"key": "equipment_delete", "name": "Excluir equipamentos", "description": "Remover frotas do cadastro do CTT.", "edit": False, "group": "CTT"},
    {"key": "sacarose", "name": "Sacarose", "description": "Consultar e atualizar indicadores de sacarose.", "edit": True, "group": "CTT"},
    {"key": "field_rain", "name": "Chuva CTT", "description": "Consultar a chuva dos últimos 3 dias e lançar o volume por turno.", "edit": True, "group": "CTT"},
    {"key": "production_fronts", "name": "Frentes e serviços", "description": "Consultar os lançamentos. O preenchimento e o resumo são definidos por unidade.", "edit": False, "group": "Produção Agrícola"},
    {"key": "production_rain", "name": "Chuva", "description": "Consultar a chuva por setor das frentes e lançar o volume por turno. Vale para as unidades liberadas na Produção Agrícola.", "edit": True, "group": "Produção Agrícola"},
    {"key": "production_orders", "name": "Ordem de serviço", "description": "Consultar o painel de O.S. A importação exige configuração global.", "edit": False, "group": "Produção Agrícola"},
    {"key": "fert", "name": "Fertirrigação", "description": "Painel, quadro de alocação dos CVs e configuração das frentes do Polo SP. Vale para PPT e NRD liberadas na Produção Agrícola.", "edit": True, "group": "Produção Agrícola"},
    {"key": "production_queries", "name": "Consultas SQL", "description": "Consultar os comandos cadastrados. A edição exige configuração global.", "edit": False, "group": "Produção Agrícola"},
    {"key": "production_catalog", "name": "Cadastros", "description": "Consultar grupos, frentes, responsáveis, operações e status. A edição exige configuração global.", "edit": False, "group": "Produção Agrícola"},
    {"key": "emission", "name": "Emissão Global", "description": "Acessar a tela de emissão dos relatórios selecionados.", "edit": False, "group": "Emissão Global"},
    {"key": "emission_position", "name": "Posição de Campo", "description": "Emitir a posição consolidada do CTT.", "edit": False, "group": "Emissão Global"},
    {"key": "emission_sacarose", "name": "Sacarose", "description": "Emitir a posição de colheita por polo.", "edit": False, "group": "Emissão Global"},
    {"key": "emission_production", "name": "Produção Agrícola", "description": "Emitir frentes e serviços das unidades vinculadas.", "edit": False, "group": "Emissão Global"},
    {"key": "emission_field_rain", "name": "Chuva CTT", "description": "Emitir o informativo consolidado do CTT.", "edit": False, "group": "Emissão Global"},
    {"key": "emission_production_rain", "name": "Chuva Produção", "description": "Emitir a chuva das unidades vinculadas à Produção Agrícola.", "edit": False, "group": "Emissão Global"},
    {"key": "sectors", "name": "Cadastro de Setores", "description": "Consultar, cadastrar, importar e excluir setores.", "edit": True, "group": "Cadastro de Setores"},
    {"key": "sectors_purge", "name": "Apagar base de setores", "description": "Apagar toda a base ou substituí-la ao importar o Excel. Requer a edição do cadastro.", "edit": False, "group": "Cadastro de Setores"},
    {"key": "history", "name": "Histórico", "description": "Consultar o registro de alterações.", "edit": False, "group": "Histórico"},
    {"key": "users", "name": "Usuários", "description": "Consultar contas ou administrar cadastros e acessos.", "edit": True, "group": "Usuários"},
)
MODULE_BY_KEY = {module["key"]: module for module in MODULES}
EMISSION_SOURCES = {
    "emission_position": None, "emission_sacarose": "sacarose", "emission_production": "production_fronts",
    "emission_field_rain": None, "emission_production_rain": "production_rain",
}
PRODUCTION_PAGES = (
    ("production_fronts", "production", "/producao", "Frentes e serviços", "production"),
    ("production_rain", "production_rain", "/producao/chuva", "Chuva", "rain"),
    ("production_orders", "service_orders", "/producao/ordens-servico", "Ordem de serviço", "service-orders"),
    ("fert", "production_fert", "/producao/fertirrigacao", "Fertirrigação", "fert"),
    ("production_queries", "production_queries", "/producao/consultas", "Consultas SQL", "sql"),
    ("production_catalog", "production_catalog", "/producao/cadastros", "Cadastros", "catalog"),
)
PRODUCTION_AREA_KEYS = {module for module, *_ in PRODUCTION_PAGES}
# Áreas novas (Fertirrigação, Chuva) não entram no acesso legado: começam negadas.
PRODUCTION_SCOPE_KEYS = PRODUCTION_AREA_KEYS - {"fert", "production_rain"}
# Módulos que podem faltar no payload (integrações antigas); ausentes valem como negados.
OPTIONAL_MODULE_KEYS = ({"users", "sectors_purge", "fert", "equipment", "equipment_delete", "field_rain", "production_rain"}
                        | PRODUCTION_SCOPE_KEYS | EMISSION_SOURCES.keys())
MODULE_EDIT_DEPENDENCIES = {"sectors_purge": "sectors", "equipment_delete": "equipment"}
# Módulos que existiam antes da personalização de acessos. Somente para eles
# vale o acesso legado (ver e editar, exceto Usuários); é gravado de forma
# explícita por materialize_legacy_module_access. Qualquer módulo novo começa
# negado até ser liberado na tela de Usuários.
LEGACY_MODULE_KEYS = ("reports", "returns", "dashboard", "sacarose", "emission", "sectors", "history", "users")


def legacy_module_access() -> dict[str, dict[str, bool]]:
    return {
        key: {"view": key != "users", "edit": MODULE_BY_KEY[key]["edit"] and key != "users"}
        for key in LEGACY_MODULE_KEYS
    }


def materialize_legacy_module_access(conn) -> None:
    """Grava o acesso legado só onde não há registro (idempotente).

    Registros existentes nunca são alterados: negações são sempre explícitas.
    """
    now = int(time.time())
    for key, flags in legacy_module_access().items():
        conn.execute(
            """INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at)
               SELECT id,?,?,?,? FROM users WHERE role <> 'admin'
               ON CONFLICT(user_id,module_key) DO NOTHING""",
            (key, int(flags["view"]), int(flags["edit"]), now),
        )
MODULE_ROUTES = (
    ("dashboard", "/"), ("equipment", "/ctt/equipamentos"), ("sacarose", "/sacarose"),
    ("field_rain", "/ctt/chuva"),
    ("reports", "/relatorios"), ("returns", "/retornos"),
    ("sectors", "/setores"), ("history", "/historico"),
    ("users", "/usuarios"), ("emission", "/emitir-posicao-global"),
)


def production_area_allowed(modules: dict, production: dict, area: str) -> bool:
    units = production.get("units") or ()
    return (bool(production.get("enabled") and units and modules.get(area, {}).get("view"))
            and (area != "fert" or bool({"PPT", "NRD"}.intersection(units))))


def production_pages(modules: dict, production: dict) -> list[tuple[str, str, str, str, str]]:
    return [entry for entry in PRODUCTION_PAGES if production_area_allowed(modules, production, entry[0])]


def landing_page(modules: dict, production: dict) -> str:
    # Módulos operacionais atribuídos têm prioridade sobre a emissão.
    areas = production_pages(modules, production)
    fallback = "/emitir-posicao-global" if modules.get("emission", {}).get("view") else "/sem-acesso"
    return next((route for key, route in MODULE_ROUTES if key != "emission" and modules[key]["view"]),
                areas[0][2] if areas else fallback)


def legacy_production_scope(modules: dict, *, enabled: bool) -> dict:
    general = enabled and not modules.get("fert", {}).get("view", False)
    return {key: {"view": general, "edit": False} for key in PRODUCTION_SCOPE_KEYS}


def legacy_emission_scope(modules: dict) -> dict[str, dict[str, bool]]:
    """Mantém os relatórios disponíveis antes das permissões individuais de emissão."""
    enabled = modules.get("emission", {}).get("view", False)
    return {key: {"view": enabled and (source is None or modules.get(source, {}).get("view", False)), "edit": False}
            for key, source in EMISSION_SOURCES.items()}


def normalize_module_access(payload: Any) -> dict[str, dict[str, bool]] | None:
    if payload is None:
        return None  # Compatibilidade com integrações antigas.
    if not isinstance(payload, dict) or not set(payload).issubset(MODULE_BY_KEY) or set(payload) - OPTIONAL_MODULE_KEYS != set(MODULE_BY_KEY) - OPTIONAL_MODULE_KEYS:
        raise ValueError("Envie as permissões de todos os módulos.")
    result = {}
    scoped = bool(PRODUCTION_SCOPE_KEYS.intersection(payload))
    for key, spec in MODULE_BY_KEY.items():
        if (key in PRODUCTION_SCOPE_KEYS and not scoped) or (key in EMISSION_SOURCES and key not in payload):
            continue  # Um cliente legado não apaga as áreas já configuradas.
        entry = payload.get(key, {"view": False, "edit": False})
        if not isinstance(entry, dict) or not isinstance(entry.get("view"), bool) or not isinstance(entry.get("edit"), bool):
            raise ValueError(f"Permissões inválidas: {spec['name']}.")
        if entry["edit"] and (not entry["view"] or not spec["edit"]):
            raise ValueError(f"Edição incompatível com o acesso: {spec['name']}.")
        result[key] = {"view": entry["view"], "edit": entry["edit"]}
    for key, parent in MODULE_EDIT_DEPENDENCIES.items():
        if not result[parent]["edit"]:
            result[key]["view"] = False
    return result


def write_module_access(conn, user_id: int, permissions: dict, *, now: int | None = None):
    if permissions is None:
        return
    timestamp = int(now if now is not None else time.time())
    conn.executemany(
        """INSERT INTO user_module_permissions(user_id,module_key,can_view,can_fill,updated_at)
           VALUES (?,?,?,?,?) ON CONFLICT(user_id,module_key) DO UPDATE SET
           can_view=excluded.can_view,can_fill=excluded.can_fill,updated_at=excluded.updated_at""",
        [(user_id, key, int(value["view"]), int(value["edit"]), timestamp) for key, value in permissions.items()],
    )


def module_access_from_conn(conn, user_id: int, *, role: str, schema: str = "") -> dict[str, dict[str, bool]]:
    if role == "admin":
        return {key: {"view": True, "edit": spec["edit"]} for key, spec in MODULE_BY_KEY.items()}
    rows = {row["module_key"]: row for row in conn.execute(
        f"SELECT module_key,can_view,can_fill FROM {schema}user_module_permissions WHERE user_id=?", (user_id,)
    )}
    result = {}
    for key, spec in MODULE_BY_KEY.items():
        row = rows.get(key)
        # Sem registro explícito, o acesso é negado (os legados foram gravados na inicialização).
        view = bool(row["can_view"]) if row is not None else False
        edit = bool(row["can_fill"]) if row is not None else False
        result[key] = {"view": view, "edit": view and edit and spec["edit"]}
    for key, parent in MODULE_EDIT_DEPENDENCIES.items():
        result[key]["view"] = result[key]["view"] and result[parent]["edit"]
    if not PRODUCTION_SCOPE_KEYS.intersection(rows):
        # Contas da Fertirrigação usavam a Produção apenas para vincular unidades.
        # Os demais usuários legados mantêm as áreas gerais até a primeira configuração individual.
        result.update(legacy_production_scope(result, enabled=bool("production" in rows and rows["production"]["can_view"])))
    result.update({key: flags for key, flags in legacy_emission_scope(result).items() if key not in rows})
    return result


def get_module_access(user_id: int) -> dict[str, dict[str, bool]]:
    with auth_connection() as conn:
        row = conn.execute("SELECT role FROM users WHERE id=?", (user_id,)).fetchone()
        if not row:
            raise ValueError("Usuário não encontrado.")
        return module_access_from_conn(conn, user_id, role=row["role"])


def get_full_user_access(user_id: int, *, actor_id: int) -> dict:
    with auth_connection() as conn:
        _validate_manager(conn, user_id, actor_id, action="view")
        row = conn.execute("SELECT role FROM users WHERE id=?", (user_id,)).fetchone()
        return {
            "modules": module_access_from_conn(conn, user_id, role=row["role"]),
            "production": _access_from_conn(conn, user_id, role=row["role"]),
        }


def _validate_manager(conn, user_id, actor_id, *, action="edit"):
    actor = conn.execute("SELECT role,is_active FROM users WHERE id=?", (actor_id,)).fetchone()
    if not actor or not actor["is_active"] or (actor["role"] != "admin" and not module_access_from_conn(conn, actor_id, role=actor["role"])["users"][action]):
        raise PermissionError("Sem permissão para gerenciar usuários.")
    target = conn.execute("SELECT role FROM users WHERE id=?", (user_id,)).fetchone()
    if not target or target["role"] == "admin":
        raise ValueError("Usuário não encontrado.")
    if action == "edit" and user_id == actor_id:
        raise PermissionError("Você não pode alterar seus próprios acessos.")
    if action == "edit":
        validate_delegated_target(conn, actor_id, user_id)
    return actor


def validate_delegated_grants(conn, actor_id: int, modules: dict, production: dict) -> None:
    """Um gestor delegado nunca pode conceder módulos ou unidades que não possui."""
    actor = conn.execute("SELECT role,is_active FROM users WHERE id=?", (actor_id,)).fetchone()
    if not actor or not actor["is_active"]:
        raise PermissionError("Conta sem autorização.")
    if actor["role"] == "admin":
        return
    own = module_access_from_conn(conn, actor_id, role=actor["role"])
    if not own["users"]["edit"]:
        raise PermissionError("Sem permissão para administrar usuários.")
    for key, flags in modules.items():
        if (flags["view"] and not own[key]["view"]) or (flags["edit"] and not own[key]["edit"]):
            raise PermissionError("Não é possível conceder módulos acima de seus próprios acessos.")
    own_production = _access_from_conn(conn, actor_id, role=actor["role"])
    if production["enabled"]:
        if not own_production["enabled"]:
            raise PermissionError("Produção Agrícola não autorizada para este gestor.")
        if production["permissions"].get("configure") and not own_production["permissions"].get("configure"):
            raise PermissionError("Configuração global não autorizada.")
        for unit, flags in production["unit_permissions"].items():
            own_flags = own_production["unit_permissions"].get(unit, {})
            if any(flags.get(action) and not own_flags.get(action) for action in ("view", "fill", "summary")):
                raise PermissionError("Não é possível conceder operações de unidades sem acesso.")


def validate_delegated_target(conn, actor_id: int, target_id: int) -> None:
    """Impedir que um gestor delegado modifique contas acima de seu escopo."""
    actor = conn.execute("SELECT role FROM users WHERE id=?", (actor_id,)).fetchone()
    target = conn.execute("SELECT role FROM users WHERE id=?", (target_id,)).fetchone()
    if not actor or not target or target["role"] == "admin":
        raise ValueError("Usuário não encontrado.")
    if actor["role"] == "admin":
        return
    own = module_access_from_conn(conn, actor_id, role=actor["role"])
    theirs = module_access_from_conn(conn, target_id, role=target["role"])
    for key, flags in theirs.items():
        if any(flags[action] and not own[key][action] for action in ("view", "edit")):
            raise PermissionError("Esta conta possui acessos acima da sua autorização.")
    own_production = _access_from_conn(conn, actor_id, role=actor["role"])
    target_production = _access_from_conn(conn, target_id, role=target["role"])
    if target_production["permissions"]["configure"] and not own_production["permissions"]["configure"]:
        raise PermissionError("Esta conta possui configuração global não autorizada.")
    for unit, flags in target_production["unit_permissions"].items():
        own_flags = own_production["unit_permissions"].get(unit, {})
        if any(flags[action] and not own_flags.get(action) for action in ("view", "fill", "summary")):
            raise PermissionError("Esta conta possui operações acima da sua autorização.")


def save_full_user_access(user_id: int, payload: Any, *, actor_id: int) -> dict:
    if not isinstance(payload, dict) or set(payload) != {"modules", "production"}:
        raise ValueError("Configuração dos acessos inválida.")
    modules = normalize_module_access(payload["modules"])
    if modules is None:
        raise ValueError("Informe os módulos do usuário.")
    production = normalize_user_access(payload["production"])
    with auth_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _validate_manager(conn, user_id, actor_id)
        role = conn.execute("SELECT role FROM users WHERE id=?", (user_id,)).fetchone()["role"]
        missing = set(EMISSION_SOURCES) - modules.keys()
        if not PRODUCTION_SCOPE_KEYS.intersection(modules):
            missing.update(PRODUCTION_SCOPE_KEYS)
        if missing:
            current = module_access_from_conn(conn, user_id, role=role)
            modules.update({key: current[key] for key in missing})
        validate_delegated_grants(conn, actor_id, modules, production)
        write_module_access(conn, user_id, modules)
        write_user_access(conn, user_id, production)
        return {
            "modules": module_access_from_conn(conn, user_id, role=role),
            "production": _access_from_conn(conn, user_id, role=role),
        }


def required_permission(path: str, method: str):
    """Resolve autorização API sem depender de condições duplicadas em cada handler.

    Retorna (módulos aceitos, ação). Os handlers continuam validando método,
    payload e demais regras próprias após a barreira de acesso.
    """
    if path == "/api/front-notes/shift" and method == "GET":
        return (("dashboard",), "view")
    if path == "/api/front-notes" and method in {"GET", "POST"}:
        return (("dashboard",), "view" if method == "GET" else "edit")
    if path.startswith("/api/front-notes/") and method == "PUT":
        return (("dashboard",), "edit")
    if path == "/api/units" and method == "GET":
        return (("dashboard", "emission_position"), "view")
    if path == "/api/field-harvest-statuses" and method == "POST":
        return (("dashboard",), "edit")
    if path == "/api/weighings/import" and method in {"POST", "DELETE"}:
        return (("dashboard",), "edit")
    if path == "/api/weighings/summary" and method == "GET":
        return (("dashboard", "emission_position"), "view")
    if path == "/api/delivery/queries" and method in {"GET", "POST"}:
        return (("dashboard",), "view" if method == "GET" else "edit")
    if path.startswith("/api/delivery/queries/") and method in {"PUT", "DELETE"}:
        return (("dashboard",), "edit")
    # Equipamentos das frentes do CTT (Excel do SELECT; situação editável com um clique).
    if path == "/api/front-equipment" and method == "DELETE":
        return (("equipment_delete",), "view")
    if path == "/api/front-equipment" and method in {"GET", "POST", "PUT"}:
        return (("equipment", "dashboard"), "view") if method == "GET" else (("equipment",), "edit")
    if path in {"/api/front-equipment/status", "/api/front-equipment/statuses", "/api/front-equipment/transfer", "/api/front-equipment/import"} and method in {"POST", "PUT"}:
        return (("equipment",), "edit")
    if path == "/api/units/meta" and method == "GET":
        return (("sacarose",), "view")
    if path == "/api/units/sync" and method == "POST":
        return (("dashboard",), "edit")
    if path.startswith("/api/units/") and method == "PUT":
        return (("dashboard",), "edit")
    if path == "/api/sacarose" and method in {"GET", "POST"}:
        return (("sacarose", "emission_sacarose"), "view") if method == "GET" else (("sacarose",), "edit")
    # O informativo também é emitido pela tela de Chuva CTT.
    if path == "/api/field-rain/report" and method == "GET":
        return (("field_rain", "emission_field_rain"), "view")
    if path in {"/api/field-rain", "/api/field-rain/shift"} and method == "GET":
        return (("field_rain",), "view")
    if path == "/api/field-rain/shift" and method == "PUT":
        return (("field_rain",), "edit")
    # Chuva da Produção Agrícola: mesma estrutura; as unidades são conferidas no handler.
    if path == "/api/production-rain/report" and method == "GET":
        return (("production_rain", "emission_production_rain"), "view")
    if path in {"/api/production-rain", "/api/production-rain/shift", "/api/production-rain/points"} and method == "GET":
        return (("production_rain",), "view")
    if path in {"/api/production-rain/shift", "/api/production-rain/points"} and method == "PUT":
        return (("production_rain",), "edit")
    if path == "/api/sector-base" and method in {"GET", "POST"}:
        return (("sectors", "sacarose", "emission_sacarose"), "view") if method == "GET" else (("sectors",), "edit")
    if path == "/api/sector-base/import" and method == "POST":
        return (("sectors",), "edit")
    if path == "/api/sector-base" and method == "DELETE":
        return (("sectors_purge",), "view")
    if path.startswith("/api/sector-base/") and method == "DELETE":
        return (("sectors",), "edit")
    if path.startswith("/api/return-analysis/"):
        if path == "/api/return-analysis/layouts" and method == "GET":
            return (("returns",), "view")
        if path.startswith("/api/return-analysis/layouts/") and method == "PUT":
            return (("returns",), "edit")
        if path == "/api/return-analysis/soil-wet" and method == "GET":
            return (("returns",), "view")
        if path == "/api/return-analysis/soil-wet/import" and method == "POST":
            return (("returns",), "edit")
        if path in {"/api/return-analysis/analyze", "/api/return-analysis/presentation"} and method == "POST":
            return (("returns",), "view")
    if path == "/api/reports/excel/analyze" and method == "POST":
        return (("reports",), "view")
    if path == "/api/history" and method == "GET":
        return (("history",), "view")
    return None


def user_can(user: dict, module: str, permission: str = "view") -> bool:
    if user["role"] == "admin":
        return True
    modules = user.get("module_access", {})
    if module in EMISSION_SOURCES and not modules.get("emission", {}).get("view"):
        return False
    return bool(modules.get(module, {}).get(permission))
