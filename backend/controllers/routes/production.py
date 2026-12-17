"""Produção Agrícola: acesso, status, catálogo, opções de setor e apontamentos diários."""
from datetime import datetime
from http import HTTPStatus

from ...models.constants import ALLOWED_UNIT_CODES
from ...models.module_access import production_area_allowed, production_pages, user_can
from ...models.service_orders import (
    require_service_order_import,
    delete_operation,
    delete_sql_query,
    list_sql_queries,
    save_sql_query,
    import_service_orders,
    list_operations,
    list_service_orders,
    save_operation,
)
from ...services.service_order_import import MAX_SERVICE_ORDER_UPLOAD_BYTES, parse_service_order_file
from ...services.operational_shifts import FIELD_TIMEZONE
from ...models.production.fert import (
    allocate_fert_equipment,
    save_fert_stage,
    delete_fert_equipment,
    fert_cycle_revision,
    fert_overview,
    save_fert_cycle_operation,
    save_fert_equipment,
    save_fert_front_lock,
    save_fert_plan,
    save_fert_settings,
    save_fert_week,
)
from ..http import _multipart_file
from ...models.production import (
    ProductionItemConflict,
    delete_group as delete_production_group,
    delete_responsibility_rule,
    delete_service_front as delete_production_service_front,
    delete_status as delete_production_status,
    get_daily_summary as get_production_daily_summary,
    get_responsibility_catalog,
    get_rain_overview as get_production_rain_overview,
    list_catalog as list_production_catalog,
    list_my_items as list_production_my_items,
    list_sector_base_entries as list_production_sector_base,
    list_sector_options as list_production_sector_options,
    list_statuses as list_production_statuses,
    remove_my_item as remove_production_my_item,
    save_daily_summary as save_production_daily_summary,
    save_group as save_production_group,
    save_my_item as save_production_my_item,
    save_my_item_note,
    save_items_sheet as save_production_items_sheet,
    save_my_items as save_production_my_items,
    save_responsibility_rule,
    save_responsibility_rules,
    update_responsibility_rules,
    save_responsibility_role,
    save_service_front as save_production_service_front,
    save_status as save_production_status,
    save_status_group as save_production_status_group,
)


def _last_id(path):
    value = int(path.rsplit("/", 1)[-1])
    if not 0 < value < 2 ** 62:
        raise ValueError("Identificador inválido.")
    return value


def _guard_item_write(req, action):
    def write():
        try:
            return action()
        except ProductionItemConflict as exc:
            return req.error(HTTPStatus.CONFLICT, exc)

    return req.guarded(write)


def _can_view_area(user, area):
    return production_area_allowed(user["module_access"], user["production_access"], area)


def _permitted_area(req) -> bool:
    resource = req.path.removeprefix("/api/production/").split("/", 1)[0]
    areas = {
        "fert": ("fert",), "service-orders": ("production_orders",), "queries": ("production_queries",),
        "catalog": ("production_catalog",), "statuses": ("production_catalog",), "operations": ("production_catalog",),
        "status-groups": ("production_catalog",),
        "my-items": ("production_fronts",), "daily-summary": ("production_fronts",), "rain-overview": ("production_fronts",),
        "sector-base": ("production_fronts",), "sector-options": ("production_fronts",),
    }.get(resource, ())
    if req.method == "GET":
        if req.path in {"/api/production/catalog", "/api/production/statuses"}:
            areas += ("production_fronts",)
        if req.path == "/api/production/service-orders" and req.param("summary") == "1" and req.param("sector", "").strip():
            areas += ("production_fronts",)
    user = req.user
    if resource == "fert" and req.method != "GET" and not user_can(user, "fert", "edit"):
        return False
    return any(_can_view_area(user, area) for area in areas)


def _production_emission(user: dict) -> dict:
    access = user["production_access"]
    units = access["units"] if access["enabled"] else []
    if not units:
        raise PermissionError("Nenhuma unidade está liberada para a emissão da Produção Agrícola.")
    work_date = datetime.now(FIELD_TIMEZONE).date().isoformat()
    entry_fields = ("id", "work_date", "sector", "section", "status", "observation", "changes", "updated_at")
    item_fields = ("service_front_id", "service_name", "display_style", "group_name", "is_current_day")
    reports, status_codes = [], set()
    for unit in ALLOWED_UNIT_CODES:
        if unit not in units:
            continue
        data = list_production_my_items(user["id"], unit, work_date, scope="all", with_orders=False)
        items = []
        for item in data["items"]:
            if not item["is_current_day"]:
                continue
            entry = {field: item["entry"][field] for field in entry_fields}
            items.append({**{field: item[field] for field in item_fields}, "entry": entry})
            status_codes.add(entry["status"])
        summary = get_production_daily_summary(user["id"], unit, work_date)
        reports.append({"code": unit, "items": items, "summary": {"changes": summary["changes"]}})
    catalog = list_production_statuses(user["id"], include_inactive=True)
    statuses = [{field: status[field] for field in ("code", "name", "style_key")}
                for status in [*catalog["statuses"], *catalog["archived_statuses"]] if status["code"] in status_codes]
    return {"work_date": work_date, "reports": reports, "statuses": statuses}


def handle(req):
    path, method, user = req.path, req.method, req.user
    if not path.startswith("/api/production/"):
        return None
    if not user:
        return req.unauthorized()
    if path == "/api/production/emission" and method == "GET":
        if not user_can(user, "emission_production"):
            return req.error(HTTPStatus.FORBIDDEN, "Você não possui permissão para esta emissão.")
        return req.guarded(lambda: req.json(HTTPStatus.OK, _production_emission(user)))
    if path != "/api/production/access" and not _permitted_area(req):
        return req.error(HTTPStatus.FORBIDDEN, "Você não possui permissão para esta área da Produção Agrícola.")

    # Fertirrigação (Polo SP): painel, plano da frente, frota e raio setor × base.
    if path == "/api/production/fert" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, fert_overview(user["id"], req.param("unit", ""), req.param("date", ""))),
                           bad_request=ValueError)

    if path == "/api/production/fert/cycle-revision" and method == "GET":
        return req.guarded(lambda: req.json(HTTPStatus.OK, fert_cycle_revision(user["id"], req.param("unit", ""), req.param("date", ""))))

    if path == "/api/production/fert/plan" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_fert_plan(user["id"], req.body())))

    if path == "/api/production/fert/front-lock" and method == "PUT":
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_fert_front_lock(user["id"], req.body())))

    if path == "/api/production/fert/stage" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_fert_stage(user["id"], req.body())))

    if path == "/api/production/fert/cycle-operations" and method == "POST":
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {"stage": save_fert_cycle_operation(user["id"], req.body())}))

    if path == "/api/production/fert/allocate" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, allocate_fert_equipment(user["id"], req.body())))

    if path == "/api/production/fert/week" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_fert_week(user["id"], req.body())))

    if path == "/api/production/fert/settings" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_fert_settings(user["id"], req.body())))

    if path == "/api/production/fert/equipment" and method == "POST":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {"ok": True, "equipment": save_fert_equipment(user["id"], req.body())}))

    if path.startswith("/api/production/fert/equipment/") and method in {"PUT", "PATCH", "DELETE"}:
        if not user:
            return req.unauthorized()

        def fert_equipment():
            equipment_id = _last_id(path)
            if method != "DELETE":
                equipment = save_fert_equipment(user["id"], req.body(), equipment_id=equipment_id, partial=method == "PATCH")
                return req.json(HTTPStatus.OK, {"ok": True, "equipment": equipment})
            delete_fert_equipment(user["id"], req.param("unit", ""), equipment_id)
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(fert_equipment)

    if path == "/api/production/service-orders" and method == "GET":
        if not user:
            return req.unauthorized()
        def orders():
            page = req.param("page")
            data = list_service_orders(user["id"], req.param("unit", ""), req.param("search"),
                                       summary=req.param("summary") == "1", sector=req.param("sector"),
                                       section=req.param("section"), all_sections=req.param("all_sections") == "1",
                                       page=int(page) if page is not None else None,
                                       page_size=int(req.param("page_size", "12")) if page is not None else 12)
            if not _can_view_area(user, "production_orders"):
                data = {"unit": data["unit"], "orders": data["orders"]}
            return req.json(HTTPStatus.OK, data)

        return req.guarded(orders, bad_request=ValueError)

    if path == "/api/production/service-orders/import" and method == "POST":
        if not user:
            return req.unauthorized()

        def import_orders():
            # Permissão conferida antes de ler e processar o arquivo enviado.
            require_service_order_import(user["id"], req.param("unit", ""))
            filename, file_bytes = _multipart_file(req.environ, max_file_bytes=MAX_SERVICE_ORDER_UPLOAD_BYTES)
            parsed = parse_service_order_file(file_bytes, filename)
            result = import_service_orders(user["id"], req.param("unit", ""), parsed["records"], filename=filename)
            return req.json(HTTPStatus.OK, {"ok": True, **result, "sheet": parsed["sheet"]})

        return req.guarded(import_orders, bad_request=ValueError)

    if path == "/api/production/queries":
        if not user:
            return req.unauthorized()
        if method == "GET":
            return req.guarded(lambda: req.json(HTTPStatus.OK, list_sql_queries(user["id"], page=req.page_request(6))))
        if method == "POST":
            return req.guarded(lambda: req.json(HTTPStatus.CREATED, {"ok": True, "query": save_sql_query(user["id"], req.body())}))

    if path.startswith("/api/production/queries/") and method in {"PUT", "DELETE"}:
        if not user:
            return req.unauthorized()

        def query():
            query_id = _last_id(path)
            if method == "PUT":
                return req.json(HTTPStatus.OK, {"ok": True, "query": save_sql_query(user["id"], req.body(), query_id=query_id)})
            delete_sql_query(user["id"], query_id)
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(query, bad_request=(ValueError, TypeError, OverflowError))

    if path == "/api/production/operations":
        if not user:
            return req.unauthorized()
        if method == "GET":
            return req.guarded(lambda: req.json(HTTPStatus.OK, list_operations(
                user["id"], include_inactive=req.param("include_inactive", "0") == "1",
                usage=req.param("usage", "1") != "0", page=req.page_request(12), search=req.param("search", ""))))
        if method == "POST":
            return req.guarded(lambda: req.json(HTTPStatus.CREATED, {
                "ok": True, "operation": save_operation(user["id"], req.body()),
            }))

    if path.startswith("/api/production/operations/") and method in {"PUT", "DELETE"}:
        if not user:
            return req.unauthorized()

        def operation():
            operation_id = _last_id(path)
            if method == "PUT":
                return req.json(HTTPStatus.OK, {"ok": True, "operation": save_operation(user["id"], req.body(), operation_id=operation_id)})
            delete_operation(user["id"], operation_id)
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(operation, bad_request=(ValueError, TypeError, OverflowError))

    if path == "/api/production/access" and method == "GET":
        access = user["production_access"]
        areas = [entry[0] for entry in production_pages(user["module_access"], access)]
        return req.json(HTTPStatus.OK, {"access": {**access, "areas": areas}})

    if path == "/api/production/status-groups" and method == "POST":
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {
            "group": save_production_status_group(user["id"], req.body()),
        }))

    if path.startswith("/api/production/status-groups/") and method == "PUT":
        return req.guarded(lambda: req.json(HTTPStatus.OK, {
            "group": save_production_status_group(user["id"], req.body(), group_id=_last_id(path)),
        }))

    if path == "/api/production/statuses":
        if not user:
            return req.unauthorized()

        def statuses():
            if method == "GET":
                can_view_catalog = _can_view_area(user, "production_catalog")
                include_inactive = can_view_catalog and req.param("include_inactive", "0") == "1"
                data = list_production_statuses(user["id"], include_inactive=include_inactive, include_groups=can_view_catalog)
                return req.json(HTTPStatus.OK, {**data, "can_configure": can_view_catalog and data["can_configure"]})
            if method == "POST":
                status = save_production_status(user["id"], req.body())
                return req.json(HTTPStatus.CREATED, {"ok": True, "status": status})
            return None

        response = req.guarded(statuses)
        if response is not None:
            return response

    if path.startswith("/api/production/statuses/"):
        if not user:
            return req.unauthorized()

        def status_item():
            status_id = _last_id(path)
            if method == "PUT":
                status = save_production_status(user["id"], req.body(), status_id=status_id)
                return req.json(HTTPStatus.OK, {"ok": True, "status": status})
            if method == "DELETE":
                delete_production_status(user["id"], status_id)
                return req.json(HTTPStatus.OK, {"ok": True})
            return None

        response = req.guarded(status_item)
        if response is not None:
            return response

    if path == "/api/production/catalog" and method == "GET":
        if not user:
            return req.unauthorized()

        def catalog():
            unit_code = req.param("unit")
            can_view_catalog = _can_view_area(user, "production_catalog")
            include_inactive = can_view_catalog and req.param("include_inactive", "0") == "1"
            data = list_production_catalog(user["id"], unit_code=unit_code, include_inactive=include_inactive)
            return req.json(HTTPStatus.OK, {**data, "can_configure": can_view_catalog and data["can_configure"]})

        return req.guarded(catalog, bad_request=ValueError)

    if path == "/api/production/catalog/responsibilities" and method in {"GET", "POST", "PUT"}:
        if not user:
            return req.unauthorized()
        if method == "GET":
            return req.guarded(lambda: req.json(HTTPStatus.OK, get_responsibility_catalog(
                user["id"], req.param("unit", ""), page=req.page_request(12), search=req.param("search", ""))))
        if method == "PUT":
            return req.guarded(lambda: req.json(HTTPStatus.OK, {"ids": update_responsibility_rules(user["id"], req.body())}))
        def create_responsibility():
            payload = req.body()
            if isinstance(payload, dict) and "service_front_ids" in payload:
                return req.json(HTTPStatus.CREATED, {"ids": save_responsibility_rules(user["id"], payload)})
            return req.json(HTTPStatus.CREATED, {"id": save_responsibility_rule(user["id"], payload)})

        return req.guarded(create_responsibility)

    if path.startswith("/api/production/catalog/responsibilities/") and method in {"PUT", "DELETE"}:
        if not user:
            return req.unauthorized()

        def responsibility_item():
            rule_id = _last_id(path)
            if method == "PUT":
                return req.json(HTTPStatus.OK, {"id": save_responsibility_rule(user["id"], req.body(), rule_id=rule_id)})
            delete_responsibility_rule(user["id"], req.param("unit", ""), rule_id)
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(responsibility_item)

    if path == "/api/production/catalog/responsibility-roles" and method == "POST":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {
            "id": save_responsibility_role(user["id"], req.body()),
        }))

    if path.startswith("/api/production/catalog/responsibility-roles/") and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, {
            "id": save_responsibility_role(user["id"], req.body(), role_id=_last_id(path)),
        }))

    if path == "/api/production/catalog/groups" and method == "POST":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {
            "ok": True, "group": save_production_group(user["id"], req.body()),
        }))

    if path.startswith("/api/production/catalog/groups/") and method == "PUT":
        if not user:
            return req.unauthorized()

        def update_group():
            group_id = _last_id(path)
            group = save_production_group(user["id"], req.body(), group_id=group_id)
            return req.json(HTTPStatus.OK, {"ok": True, "group": group})

        return req.guarded(update_group)

    if path.startswith("/api/production/catalog/groups/") and method == "DELETE":
        if not user:
            return req.unauthorized()

        def remove_group():
            delete_production_group(user["id"], _last_id(path))
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(remove_group)

    if path == "/api/production/catalog/fronts" and method == "POST":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {
            "ok": True, "front": save_production_service_front(user["id"], req.body()),
        }))

    if path.startswith("/api/production/catalog/fronts/") and method == "PUT":
        if not user:
            return req.unauthorized()

        def update_front():
            front_id = _last_id(path)
            front = save_production_service_front(user["id"], req.body(), front_id=front_id)
            return req.json(HTTPStatus.OK, {"ok": True, "front": front})

        return req.guarded(update_front)

    if path.startswith("/api/production/catalog/fronts/") and method == "DELETE":
        if not user:
            return req.unauthorized()

        def remove_front():
            delete_production_service_front(user["id"], _last_id(path))
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(remove_front)

    if path == "/api/production/sector-base" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, {
            "items": list_production_sector_base(user["id"], req.param("unit", "")),
        }), bad_request=ValueError)

    if path == "/api/production/sector-options" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, {
            "items": list_production_sector_options(user["id"], req.param("unit", ""), req.param("sector", "")),
        }), bad_request=ValueError)

    if path == "/api/production/rain-overview" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, {
            "rain": get_production_rain_overview(user["id"], req.param("date", "")),
        }), bad_request=ValueError)

    if path == "/api/production/daily-summary":
        if not user:
            return req.unauthorized()

        def daily_summary():
            if method == "GET":
                summary = get_production_daily_summary(user["id"], req.param("unit", ""), req.param("date", ""))
                return req.json(HTTPStatus.OK, {"summary": summary})
            if method == "PUT":
                summary = save_production_daily_summary(user["id"], req.body())
                return req.json(HTTPStatus.OK, {"ok": True, "summary": summary})
            return None

        response = req.guarded(daily_summary)
        if response is not None:
            return response

    if path == "/api/production/my-items":
        if not user:
            return req.unauthorized()

        def my_items():
            if method == "GET":
                return req.json(
                    HTTPStatus.OK,
                    list_production_my_items(user["id"], req.param("unit", ""), req.param("date", ""),
                                             scope=req.param("scope", "mine")),
                )
            return None

        response = req.guarded(my_items)
        if response is not None:
            return response

    if path == "/api/production/my-items/sheet" and method == "POST":
        if not user:
            return req.unauthorized()
        return _guard_item_write(req, lambda: req.json(HTTPStatus.OK, {
            "ok": True, **save_production_items_sheet(user["id"], req.body()),
        }))

    if path == "/api/production/my-items/batch" and method == "POST":
        if not user:
            return req.unauthorized()
        return _guard_item_write(req, lambda: req.json(HTTPStatus.CREATED, {
            "ok": True, "items": save_production_my_items(user["id"], req.body()),
        }))

    if path.startswith("/api/production/my-items/"):
        if not user:
            return req.unauthorized()

        def my_item():
            item_id = _last_id(path)
            if method == "PATCH":
                if not save_my_item_note(user["id"], item_id, req.body()):
                    return req.error(HTTPStatus.CONFLICT, "Outro analista alterou esta anotação. Reabra o campo para ver a versão atual.")
                return req.json(HTTPStatus.OK, {"ok": True})
            if method == "PUT":
                payload = req.body()
                if isinstance(payload, dict) and "sectors" in payload:
                    items = save_production_my_items(user["id"], payload, item_id=item_id)
                    return req.json(HTTPStatus.OK, {"ok": True, "item": items[0], "items": items})
                item = save_production_my_item(user["id"], payload, item_id=item_id)
                return req.json(HTTPStatus.OK, {"ok": True, "item": item})
            if method == "DELETE":
                payload = req.body()
                remove_production_my_item(user["id"], item_id, entire_front=req.param("scope", "") == "front",
                                          expected_ids=payload.get("item_ids"), expected_revisions=payload.get("expected_revisions"))
                return req.json(HTTPStatus.OK, {"ok": True})
            return None

        response = _guard_item_write(req, my_item)
        if response is not None:
            return response

    return None
