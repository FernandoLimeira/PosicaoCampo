"""Posição de Campo: acompanhamentos por frente, unidades e histórico."""
import re
import time
from http import HTTPStatus

from ...models.field_statuses import create_field_status
from ...models.front_notes import (
    FrontNoteConflictError,
    append_front_note,
    front_notes_for_shift,
    front_notes_summary,
    get_front_note_text,
    list_front_notes,
    save_front_note_text,
    update_front_note,
)
from ...models.units import (
    UnitConflictError,
    initialize_units,
    list_history,
    list_history_page,
    list_unit_versions,
    list_units_payload,
    save_unit,
    unit_position_before,
)
from ...models.front_equipment import (
    delete_front_equipment,
    import_equipment_orders,
    list_front_equipment,
    paginate_equipment,
    save_equipment_status_option,
    save_front_equipment,
    set_front_equipment_status,
    transfer_front_equipment,
)
from ...models.module_access import user_can
from ...models.weighing_report import XLSX_MIME, build_weighing_report
from ...models.weighings import (
    WeighingBatchConflictError,
    delete_delivery_query,
    delete_unit_weighings,
    import_weighings,
    list_delivery_queries,
    list_delivery_queries_page,
    save_delivery_query,
    weighing_summary,
)
from ...services.operational_shifts import shift_at
from ...services.pagination import PageRequest
from ...services.front_equipment_import import MAX_EQUIPMENT_UPLOAD_BYTES, parse_equipment_file
from ...services.weighing_import import MAX_WEIGHING_UPLOAD_BYTES, parse_weighing_file
from ..http import _multipart_file, _respond
from ..auth import _is_admin


def _front_notes(req):
    path, method, user = req.path, req.method, req.user

    def run():
        if path == "/api/front-notes/text":
            if method == "GET":
                cutoff = req.param("cutoff")
                result = get_front_note_text(req.param("unit"), req.param("front"), user,
                                             before=int(cutoff) if cutoff is not None else None)
                return req.json(HTTPStatus.OK, result)
            if method == "PUT":
                try:
                    result = save_front_note_text(req.body(), user)
                except FrontNoteConflictError as exc:
                    return req.error(HTTPStatus.CONFLICT, str(exc))
                return req.json(HTTPStatus.OK, result)
        if path == "/api/front-notes/shift" and method == "GET":
            result = front_notes_for_shift(req.param("unit", ""), user,
                                           req.param("date"), req.param("shift"),
                                           after_id=int(req.param("after_id", "0")))
            return req.json(HTTPStatus.OK, result)
        if path == "/api/front-notes":
            if method == "GET":
                unit = req.param("unit", "")
                front = req.param("front", "")
                before = req.param("before_id")
                cutoff = req.param("cutoff")
                open_only = req.param("open_only", "0")
                if open_only not in {"0", "1"}:
                    raise ValueError("Filtro de acontecimentos inválido.")
                result = list_front_notes(unit, front, user, before_id=int(before) if before is not None else None,
                                          open_only=open_only == "1", before=int(cutoff) if cutoff is not None else None) if front else {
                    "summaries": front_notes_summary(unit, user), "period": shift_at(int(time.time()))
                }
                return req.json(HTTPStatus.OK, result)
            if method == "POST":
                item = append_front_note(req.body(), user)
                return req.json(HTTPStatus.CREATED, {"entry": item})
        elif method == "PUT" and re.fullmatch(r"/api/front-notes/\d+", path):
            item = update_front_note(int(path.rsplit("/", 1)[-1]), req.body(), user)
            return req.json(HTTPStatus.OK, {"entry": item})
        return req.error(HTTPStatus.METHOD_NOT_ALLOWED, "Método não permitido.")

    return req.guarded(run)


def _conflict(req, exc):
    return req.json(HTTPStatus.CONFLICT, {"error": str(exc), "conflict": True, "current": exc.current})


def handle(req):
    path, method, user = req.path, req.method, req.user

    if path == "/api/field-harvest-statuses" and method == "POST":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.CREATED, {"status": create_field_status(user["id"], req.body())}))

    if path == "/api/front-notes" or path.startswith("/api/front-notes/"):
        if not user:
            return req.unauthorized()
        return _front_notes(req)

    # Equipamentos das frentes do CTT: Excel do SELECT (substitui as unidades do arquivo),
    # lista por unidade e troca da situação com um clique.
    if path.startswith("/api/front-equipment"):
        if not user:
            return req.unauthorized()

        def equipment_response(load, status=HTTPStatus.OK):
            def run():
                page = req.page_request(15)
                loose_page = PageRequest(int(req.param("loose_page", "1")), 15) if page else None
                data = load()
                if page:
                    data = paginate_equipment(
                        data, page, loose_page, front="" if req.param("reserve") == "1" else req.param("front"), search=req.param("search", ""),
                        kind=req.param("kind", ""), down=req.param("down") == "1",
                    )
                return req.json(status, data)
            return req.guarded(run)

        if path == "/api/front-equipment" and method == "GET":
            return equipment_response(lambda: list_front_equipment(req.param("unit")))
        if path == "/api/front-equipment" and method in {"POST", "PUT"}:
            return equipment_response(lambda: {"ok": True, **save_front_equipment(user, req.body())},
                                      HTTPStatus.CREATED if method == "POST" else HTTPStatus.OK)
        if path == "/api/front-equipment" and method == "DELETE":
            return equipment_response(lambda: {"ok": True, **delete_front_equipment(user, req.param("unit"), req.param("fleet"))})
        if path == "/api/front-equipment/status" and method == "PUT":
            return equipment_response(lambda: {"ok": True, **set_front_equipment_status(user, req.body())})
        if path == "/api/front-equipment/statuses" and method in {"POST", "PUT"}:
            return equipment_response(lambda: {"ok": True, **save_equipment_status_option(user, req.body())})
        if path == "/api/front-equipment/transfer" and method == "PUT":
            return equipment_response(lambda: {"ok": True, **transfer_front_equipment(user, req.body())})
        if path == "/api/front-equipment/import" and method == "POST":
            def import_equipment():
                filename, file_bytes = _multipart_file(req.environ, max_file_bytes=MAX_EQUIPMENT_UPLOAD_BYTES)
                parsed = parse_equipment_file(file_bytes, filename)
                result = import_equipment_orders(user, parsed["records"], filename=filename)
                return req.json(HTTPStatus.OK, {"ok": True, **result, "sheet": parsed["sheet"],
                                                "ignored_instances": parsed["ignored_instances"],
                                                "columns": parsed["columns"]})
            return req.guarded(import_equipment)
        return req.error(HTTPStatus.METHOD_NOT_ALLOWED, "Método não permitido.")

    # Pesagem de cana (balança) do CTT: importação do Excel e resumo calculado.
    if path == "/api/weighings/import" and method == "DELETE":
        if not user:
            return req.unauthorized()
        try:
            payload = req.body()
            if "batch_id" not in payload:
                raise ValueError("Informe a importação que deseja apagar.")
            removed = delete_unit_weighings(user["id"], payload.get("unit"), payload["batch_id"])
        except ValueError as exc:
            return req.error(HTTPStatus.BAD_REQUEST, exc)
        except WeighingBatchConflictError as exc:
            return req.error(HTTPStatus.CONFLICT, exc)
        return req.json(HTTPStatus.OK, {"ok": True, "removed": removed})

    if path == "/api/weighings/import" and method == "POST":
        if not user:
            return req.unauthorized()

        def import_file():
            filename, file_bytes = _multipart_file(req.environ, max_file_bytes=MAX_WEIGHING_UPLOAD_BYTES)
            parsed = parse_weighing_file(file_bytes, filename)
            result = import_weighings(user["id"], parsed["records"], filename=filename)
            return req.json(HTTPStatus.OK, {
                "ok": True, **result, "sheet": parsed["sheet"],
                "ignored_units": parsed["ignored_units"], "invalid_rows": parsed["invalid_rows"],
                "ignored_instances": parsed["ignored_instances"],
                "guarita_issues": parsed.get("guarita_issues") or {},
            })

        return req.guarded(import_file, bad_request=ValueError)

    # Relatório gerencial em Excel (mesmos números da tela e da imagem).
    if path == "/api/weighings/report.xlsx" and method == "GET":
        if not user:
            return req.unauthorized()
        historical_position = req.param("position") == "1"
        if historical_position and not user_can(user, "dashboard", "view"):
            return req.error(HTTPStatus.FORBIDDEN, "Sem permissão para consultar a posição de campo.")

        def report():
            content, filename = build_weighing_report(req.param("date"), at_time=req.param("hora"),
                                                     historical_position=historical_position)
            return _respond(req.start_response, HTTPStatus.OK, content, [
                ("Content-Type", XLSX_MIME), ("Cache-Control", "no-store"),
                ("Content-Disposition", f'attachment; filename="{filename}"'),
            ])

        return req.guarded(report, bad_request=ValueError)

    if path == "/api/weighings/summary" and method == "GET":
        if not user:
            return req.unauthorized()
        position_requested = req.param("position") == "1"
        if position_requested and not user_can(user, "dashboard", "view"):
            return req.error(HTTPStatus.FORBIDDEN, "Sem permissão para consultar a posição de campo.")

        def summary():
            unit = req.param("unit")
            if position_requested and not unit:
                raise ValueError("Selecione uma unidade para consultar o fechamento.")
            result = weighing_summary(req.param("date"), at_time=req.param("hora"), unit_code=unit,
                                      historical_position=position_requested)
            if position_requested:
                weighing = result["units"][0]
                code, cutoff = weighing["code"], weighing["position_until"]
                result["period"] = shift_at(cutoff - 1)
                # Dia sem pesagem no arquivo importado: a tela fica vazia, sem puxar a
                # posição do Preencher (nem observações) de outro dia.
                has_weighing = bool(weighing["imported_loads"] and weighing["closed_until"] is not None)
                result["position"] = unit_position_before(code, cutoff, include_statuses=True) if has_weighing else None
                result["note_summaries"] = front_notes_summary(code, user, before=cutoff) if has_weighing else {}
            return req.json(HTTPStatus.OK, result)

        return req.guarded(summary)

    # Consultas SQL salvas da Entrega CTT (só guardadas, não executadas).
    if path == "/api/delivery/queries":
        if not user:
            return req.unauthorized()
        if method == "GET":
            def queries():
                page = req.page_request(6)
                data = list_delivery_queries_page(page) if page else {"queries": list_delivery_queries()}
                return req.json(HTTPStatus.OK, {**data, "can_configure": user_can(user, "dashboard", "edit")})

            return req.guarded(queries, bad_request=ValueError)
        if method == "POST":
            return req.guarded(lambda: req.json(HTTPStatus.CREATED,
                                                {"ok": True, "query": save_delivery_query(user["id"], req.body())}))

    if re.fullmatch(r"/api/delivery/queries/\d+", path) and method in {"PUT", "DELETE"}:
        if not user:
            return req.unauthorized()

        def change_query():
            query_id = int(path.rsplit("/", 1)[-1])
            if method == "PUT":
                return req.json(HTTPStatus.OK, {"ok": True, "query": save_delivery_query(user["id"], req.body(), query_id=query_id)})
            delete_delivery_query(query_id)
            return req.json(HTTPStatus.OK, {"ok": True})

        return req.guarded(change_query)

    if path == "/api/units/meta" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.json(HTTPStatus.OK, list_unit_versions())

    if path == "/api/units" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, list_units_payload(req.param("unit"))), bad_request=ValueError)

    if path == "/api/units/sync" and method == "POST":
        if not user:
            return req.unauthorized()
        if not _is_admin(user):
            return req.error(HTTPStatus.FORBIDDEN, "A inicialização das unidades é exclusiva do Administrador.")

        def sync():
            units = req.body().get("units")
            if not isinstance(units, list):
                raise ValueError("Lista de unidades inválida.")
            result = initialize_units(units, user["id"])
            return req.json(HTTPStatus.OK, {"ok": True, **result})

        return req.guarded(sync, bad_request=ValueError, forbidden=False)

    if path.startswith("/api/units/") and method == "PUT":
        if not user:
            return req.unauthorized()
        code = path.rsplit("/", 1)[-1].strip().upper()
        try:
            payload = req.body()
            unit = payload.get("unit")
            position = int(payload.get("position", 0))
            expected_version_raw = payload.get("expected_version")
            if isinstance(expected_version_raw, bool) or not isinstance(expected_version_raw, int):
                raise ValueError("Versão da unidade ausente. Recarregue a página antes de salvar.")
            if not isinstance(unit, dict) or str(unit.get("code", "")).upper() != code:
                raise ValueError("Unidade inválida.")
            result = save_unit(unit, position, user["id"], expected_version_raw, atr_batch_id=payload.get("atr_batch_id"))
            return req.json(HTTPStatus.OK, {"ok": True, **result})
        except UnitConflictError as exc:
            return _conflict(req, exc)
        except WeighingBatchConflictError as exc:
            return req.error(HTTPStatus.CONFLICT, exc)
        except (ValueError, TypeError) as exc:
            return req.error(HTTPStatus.BAD_REQUEST, exc)

    if path == "/api/history" and method == "GET":
        if not user:
            return req.unauthorized()
        try:
            limit = int(req.param("limit", 100))
        except ValueError:
            limit = 100
        def history():
            unit = req.param("unit")
            page = req.page_request(6)
            data = list_history_page(limit, unit, page) if page else {"history": list_history(limit, unit)}
            return req.json(HTTPStatus.OK, data)

        return req.guarded(history, bad_request=ValueError)

    return None
